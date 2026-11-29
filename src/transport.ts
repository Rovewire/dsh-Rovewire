/**
 * Replaceable transport abstraction and the R0 stdio NDJSON adapter.
 *
 * A transport is the only component that knows how bytes reach a peer. It
 * exposes the six operations the connection layer needs — `negotiate`,
 * `submit`, `lookupReceipt`, `resumeEvents`, `fetchArtifact`, `cancel` — as
 * frames, and nothing above it needs to know whether the peer lives behind a
 * child process, a relay socket, or an in-process fixture. R1 can therefore
 * swap in the formal client without touching plugin callers.
 *
 * ## Wire format
 *
 * One JSON object per line, UTF-8, `\n`-terminated. The host writes to the
 * peer's stdin, reads responses and events from its stdout, and treats stderr
 * as diagnostics only — a peer that logs freely must never be able to inject
 * a frame.
 *
 * ```text
 * host  -> peer  {"type":"request","id":"f1","op":"negotiate","body":{...}}
 * peer  -> host  {"type":"response","id":"f1","ok":true,"body":{...}}
 * peer  -> host  {"type":"response","id":"f1","ok":false,"error":{"code":"...","message":"..."}}
 * peer  -> host  {"type":"event","id":"f2","seq":1,"cursor":"c1","name":"progress","data":{...}}
 * peer  -> host  {"type":"stream_end","id":"f2","reason":"complete","cursor":"c5"}
 * ```
 *
 * The stream is long-lived: one child process serves every request until the
 * transport is closed or the peer dies. Frames are correlated by `id`, an
 * event stream is the sequence of `event` frames carrying a resume request's
 * `id` terminated by exactly one `stream_end` frame.
 *
 * @module
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { isInteger, isRecord, isStringArray, type JsonValue } from './json.js';

/** Default maximum encoded frame size, in characters. */
export const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
/** Default per-request timeout, in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
/** Default grace period before a peer is force-killed, in milliseconds. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000;

/** Protocol identity negotiated by the R0 connection layer. */
export const R0_PROTOCOL = 'rovewire.r0';
/** Protocol versions this build understands. */
export const R0_PROTOCOL_VERSIONS: readonly number[] = [1];

/** Failure classes for framing and channel lifecycle. */
export type TransportErrorCode =
  | 'transport_closed'
  | 'transport_spawn_failed'
  | 'transport_disconnected'
  | 'transport_timeout'
  | 'transport_write_failed'
  | 'transport_aborted'
  | 'peer_error'
  | 'protocol_error';

/** Raised for channel lifecycle failures and rejected peer requests. */
export class TransportError extends Error {
  readonly code: TransportErrorCode;
  /** Machine-readable peer error code, when the failure came from the peer. */
  readonly peerCode: string | undefined;

  constructor(code: TransportErrorCode, message: string, peerCode?: string) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.peerCode = peerCode;
  }
}

/** Failure classes for malformed frames. */
export type FrameErrorCode = 'frame_malformed' | 'frame_too_large';

/** Raised when a line is not a valid frame; carries the frame id when recoverable. */
export class FrameError extends Error {
  readonly code: FrameErrorCode;
  /** Frame id the malformed line claimed, when it had one. */
  readonly frameId: string | undefined;

  constructor(code: FrameErrorCode, message: string, frameId?: string) {
    super(message);
    this.name = 'FrameError';
    this.code = code;
    this.frameId = frameId;
  }
}

/** Machine-readable peer failure carried inside a frame. */
export interface WireError {
  readonly code: string;
  readonly message: string;
}

/** Host to peer operation request. */
export interface RequestFrame {
  readonly type: 'request';
  readonly id: string;
  readonly op: string;
  readonly body?: JsonValue;
}

/** Peer reply to exactly one request. */
export interface ResponseFrame {
  readonly type: 'response';
  readonly id: string;
  readonly ok: boolean;
  readonly body?: JsonValue;
  readonly error?: WireError;
}

/** One event on an open stream. */
export interface EventFrame {
  readonly type: 'event';
  readonly id: string;
  readonly seq: number;
  readonly cursor: string;
  readonly name: string;
  readonly data?: JsonValue;
}

/** Terminal frame of an open stream. */
export interface StreamEndFrame {
  readonly type: 'stream_end';
  readonly id: string;
  readonly reason: 'complete' | 'cancelled' | 'error';
  readonly cursor?: string;
  readonly error?: WireError;
}

/** Any frame the wire can carry. */
export type Frame = RequestFrame | ResponseFrame | EventFrame | StreamEndFrame;

/**
 * Encode one frame as a single NDJSON line.
 *
 * @param frame — the frame to encode.
 * @returns the line, including its trailing newline.
 * @throws {FrameError} `frame_too_large` when the encoded frame exceeds the limit.
 */
export function encodeFrame(frame: Frame, maxLineBytes = DEFAULT_MAX_LINE_BYTES): string {
  const line = JSON.stringify(frame);
  if (line.length > maxLineBytes) {
    throw new FrameError('frame_too_large', `Frame exceeds ${maxLineBytes} characters`, frame.id);
  }
  return `${line}\n`;
}

function malformed(message: string, frameId?: string): never {
  throw new FrameError('frame_malformed', message, frameId);
}

function decodeWireError(value: unknown, frameId: string): WireError {
  if (!isRecord(value)) malformed('response.error must be an object', frameId);
  const code = value.code;
  const message = value.message;
  if (typeof code !== 'string' || code.length === 0) malformed('response.error.code must be a non-empty string', frameId);
  if (typeof message !== 'string') malformed('response.error.message must be a string', frameId);
  return { code, message };
}

/**
 * Decode one NDJSON line into a frame.
 *
 * Unknown fields are ignored so a newer peer can add information without
 * breaking an older host; missing or mistyped required fields are rejected.
 *
 * @param line — one line, without its trailing newline.
 * @returns the decoded frame.
 * @throws {FrameError} `frame_malformed`, carrying the claimed `id` when present.
 */
export function decodeFrame(line: string): Frame {
  if (line.length === 0) malformed('Frame line is empty');
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    malformed(`Frame is not valid JSON: ${String(error)}`);
  }
  if (!isRecord(parsed)) malformed('Frame must be a JSON object');
  const claimedId = typeof parsed.id === 'string' ? parsed.id : undefined;
  const type = parsed.type;
  if (typeof type !== 'string') malformed('Frame type must be a string', claimedId);
  if (claimedId === undefined || claimedId.length === 0) malformed('Frame id must be a non-empty string');
  switch (type) {
    case 'request': {
      const op = parsed.op;
      if (typeof op !== 'string' || op.length === 0) malformed('request.op must be a non-empty string', claimedId);
      const body = parsed.body;
      return {
        type: 'request',
        id: claimedId,
        op,
        ...(body === undefined ? {} : { body: body as JsonValue }),
      };
    }
    case 'response': {
      const ok = parsed.ok;
      if (typeof ok !== 'boolean') malformed('response.ok must be a boolean', claimedId);
      if (ok) {
        const body = parsed.body;
        return {
          type: 'response',
          id: claimedId,
          ok: true,
          ...(body === undefined ? {} : { body: body as JsonValue }),
        };
      }
      if (parsed.error === undefined) malformed('Rejected response must carry error', claimedId);
      return { type: 'response', id: claimedId, ok: false, error: decodeWireError(parsed.error, claimedId) };
    }
    case 'event': {
      const seq = parsed.seq;
      if (!isInteger(seq, 0)) malformed('event.seq must be a non-negative integer', claimedId);
      const cursor = parsed.cursor;
      if (typeof cursor !== 'string' || cursor.length === 0) {
        malformed('event.cursor must be a non-empty string', claimedId);
      }
      const name = parsed.name;
      if (typeof name !== 'string' || name.length === 0) malformed('event.name must be a non-empty string', claimedId);
      const data = parsed.data;
      return {
        type: 'event',
        id: claimedId,
        seq,
        cursor,
        name,
        ...(data === undefined ? {} : { data: data as JsonValue }),
      };
    }
    case 'stream_end': {
      const reason = parsed.reason;
      if (reason !== 'complete' && reason !== 'cancelled' && reason !== 'error') {
        malformed('stream_end.reason must be complete, cancelled, or error', claimedId);
      }
      const cursor = parsed.cursor;
      if (cursor !== undefined && typeof cursor !== 'string') malformed('stream_end.cursor must be a string', claimedId);
      const error = parsed.error;
      return {
        type: 'stream_end',
        id: claimedId,
        reason,
        ...(cursor === undefined ? {} : { cursor }),
        ...(error === undefined ? {} : { error: decodeWireError(error, claimedId) }),
      };
    }
    default:
      return malformed(`Unknown frame type '${type}'`, claimedId);
  }
}

/** Incremental line splitter for arbitrary stdout chunking. */
export interface LineDecoder {
  /** Feed one chunk; returns every complete line it completed. */
  push(chunk: string): string[];
  /** Return any unterminated trailing line. */
  flush(): string[];
}

/**
 * Create a decoder that tolerates partial chunks and multi-frame bursts.
 *
 * Blank lines are skipped: peers legitimately terminate their output with a
 * newline, and that must not be read as a malformed frame. A line longer than
 * the limit is fatal rather than truncated, because truncation would silently
 * desynchronize every following frame.
 *
 * @param maxLineBytes — maximum characters buffered for one line.
 */
export function createLineDecoder(maxLineBytes = DEFAULT_MAX_LINE_BYTES): LineDecoder {
  let buffer = '';
  return {
    push(chunk: string): string[] {
      buffer += chunk;
      const lines: string[] = [];
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        let line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.length > maxLineBytes) {
          throw new FrameError('frame_too_large', `Frame line exceeds ${maxLineBytes} characters`);
        }
        if (line.trim().length > 0) lines.push(line);
        index = buffer.indexOf('\n');
      }
      if (buffer.length > maxLineBytes) {
        throw new FrameError('frame_too_large', `Unterminated frame exceeds ${maxLineBytes} characters`);
      }
      return lines;
    },
    flush(): string[] {
      const rest = buffer;
      buffer = '';
      const line = rest.endsWith('\r') ? rest.slice(0, -1) : rest;
      return line.trim().length === 0 ? [] : [line];
    },
  };
}

/** Per-call cancellation and timeout controls. */
export interface CallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** `negotiate` request. */
export interface NegotiateInput {
  readonly protocol: string;
  readonly versions: readonly number[];
  readonly capabilities: readonly string[];
}

/** `negotiate` reply. */
export interface NegotiateAck {
  readonly protocol: string;
  readonly version: number;
  readonly capabilities: readonly string[];
  /** This host's identity as the peer sees it; receipts are addressed to it. */
  readonly requesterId: string;
}

/** `submit` request. */
export interface SubmitInput {
  readonly requestId: string;
  readonly workerId: string;
  readonly inputDigest: string;
  readonly capability: string;
  readonly payload?: JsonValue;
}

/** `submit` reply. */
export interface SubmitAck {
  readonly requestId: string;
  readonly taskId: string;
  readonly cursor: string;
}

/** `lookup_receipt` request. */
export interface LookupInput {
  readonly requestId: string;
  readonly workerId: string;
}

/** `lookup_receipt` reply carrying the canonical two-line lookup text. */
export interface LookupAck {
  readonly receipt: string;
}

/** `resume_events` request. */
export interface ResumeInput {
  readonly requestId: string;
  readonly cursor?: string;
}

/** One decoded event. */
export interface PeerEvent {
  readonly cursor: string;
  readonly name: string;
  readonly data: JsonValue | undefined;
}

/** `fetch_artifact` request. */
export interface FetchArtifactInput {
  readonly requestId: string;
  readonly artifactId: string;
  readonly offset: number;
  /** Expected SHA-256 of the complete artifact, 64 lowercase hex. */
  readonly digest: string;
}

/** One artifact chunk with verification metadata. */
export interface ArtifactChunk {
  readonly offset: number;
  readonly length: number;
  readonly totalBytes: number;
  /** SHA-256 of the complete artifact, as declared by the peer. */
  readonly sha256: string;
  /** SHA-256 of this chunk, so each chunk is verified before it is used. */
  readonly chunkDigest: string;
  /** Chunk bytes, base64 encoded so the frame stays line-safe. */
  readonly chunkBase64: string;
}

/** `cancel` request. */
export interface CancelInput {
  readonly requestId: string;
  readonly reason?: string;
}

/** `cancel` reply. */
export interface CancelAck {
  readonly requestId: string;
  readonly accepted: boolean;
  readonly state: string;
}

/** Cursor-based incremental event stream. */
export interface EventStream extends AsyncIterable<PeerEvent> {
  /** Frame id the stream is correlated by. */
  readonly frameId: string;
  /** Stop consuming; later frames for this id are dropped. */
  close(): Promise<void>;
}

/**
 * Byte-level peer channel.
 *
 * Implementations must be safe to call concurrently, must fail every pending
 * call when the channel dies, and must release every resource on `close()`.
 */
export interface ConnectionTransport {
  negotiate(input: NegotiateInput, options?: CallOptions): Promise<NegotiateAck>;
  submit(input: SubmitInput, options?: CallOptions): Promise<SubmitAck>;
  lookupReceipt(input: LookupInput, options?: CallOptions): Promise<LookupAck>;
  resumeEvents(input: ResumeInput, options?: CallOptions): Promise<EventStream>;
  fetchArtifact(input: FetchArtifactInput, options?: CallOptions): Promise<ArtifactChunk>;
  cancel(input: CancelInput, options?: CallOptions): Promise<CancelAck>;
  /** Low-level escape hatch used by framing diagnostics and tests. */
  request(op: string, body: Record<string, JsonValue>, options?: CallOptions): Promise<JsonValue>;
  /** Buffered stderr lines, newest last, capped by the implementation. */
  diagnostics(): readonly string[];
  /** True while the peer process is alive and the transport is open. */
  readonly running: boolean;
  /** Terminate the peer and fail every pending call. Idempotent. */
  close(): Promise<void>;
}

interface PendingCall {
  readonly resolve: (body: JsonValue) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: (() => void) | undefined;
  readonly onFailure: ((error: Error) => void) | undefined;
}

interface EventWaiter {
  readonly resolve: (result: IteratorResult<PeerEvent>) => void;
  readonly reject: (error: Error) => void;
}

/**
 * Single-consumer event stream fed by event frames.
 *
 * A stream created before its ack response buffers events, so a peer that
 * answers and emits in the same write cannot lose its first event.
 */
class NdjsonEventStream implements EventStream {
  readonly frameId: string;
  #queue: PeerEvent[] = [];
  #waiters: EventWaiter[] = [];
  #failure: Error | undefined;
  #done = false;
  #onClose: () => void;

  constructor(frameId: string, onClose: () => void) {
    this.frameId = frameId;
    this.#onClose = onClose;
  }

  get closed(): boolean {
    return this.#done;
  }

  push(event: PeerEvent): void {
    if (this.#done) return;
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) waiter.resolve({ value: event, done: false });
    else this.#queue.push(event);
  }

  end(): void {
    if (this.#done) return;
    this.#done = true;
    this.#onClose();
    for (const waiter of this.#waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
  }

  fail(error: Error): void {
    if (this.#done) return;
    this.#failure = error;
    this.#done = true;
    this.#onClose();
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  async close(): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    this.#onClose();
    for (const waiter of this.#waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<PeerEvent> {
    return this;
  }

  next(): Promise<IteratorResult<PeerEvent>> {
    const queued = this.#queue.shift();
    if (queued !== undefined) return Promise.resolve({ value: queued, done: false });
    if (this.#done) {
      return this.#failure === undefined
        ? Promise.resolve({ value: undefined, done: true })
        : Promise.reject(this.#failure);
    }
    return new Promise<IteratorResult<PeerEvent>>((resolve, reject) => {
      this.#waiters.push({ resolve, reject });
    });
  }

  async return(): Promise<IteratorResult<PeerEvent>> {
    await this.close();
    return { value: undefined, done: true };
  }
}

/** Options for {@link StdioNdjsonTransport}. */
export interface StdioTransportOptions {
  /** Executable to spawn. */
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** Extra environment entries merged over `process.env`. */
  readonly env?: Readonly<Record<string, string>>;
  readonly requestTimeoutMs?: number;
  readonly maxLineBytes?: number;
  readonly shutdownTimeoutMs?: number;
  /** Receives each stderr line as it arrives. */
  readonly onDiagnostic?: (line: string) => void;
  /** Receives framing failures that could not be attributed to a call. */
  readonly onProtocolError?: (error: FrameError) => void;
}

/**
 * R0 native-probe adapter over long-lived stdio NDJSON frames.
 *
 * stdin carries request frames, stdout carries responses and events, and
 * stderr is captured for diagnostics only. One child process serves the whole
 * session; when it exits, every pending call fails with
 * `transport_disconnected` and the transport refuses further work until it is
 * replaced, so a caller can never silently talk into a dead pipe.
 */
export class StdioNdjsonTransport implements ConnectionTransport {
  #options: StdioTransportOptions;
  #child: ChildProcessWithoutNullStreams | undefined;
  #decoder = createLineDecoder();
  #pending = new Map<string, PendingCall>();
  #streams = new Map<string, NdjsonEventStream>();
  #diagnostics: string[] = [];
  #sequence = 0;
  #closed = false;
  #dead = false;
  #requestTimeoutMs: number;
  #maxLineBytes: number;
  #shutdownTimeoutMs: number;

  constructor(options: StdioTransportOptions) {
    if (options.command.trim().length === 0) {
      throw new TransportError('transport_spawn_failed', 'Peer command must be a non-empty string');
    }
    this.#options = options;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.#decoder = createLineDecoder(this.#maxLineBytes);
  }

  /** Operating system process id of the peer, once spawned. */
  get pid(): number | undefined {
    return this.#child?.pid;
  }

  get running(): boolean {
    const child = this.#child;
    return !this.#closed && child !== undefined && child.exitCode === null && child.signalCode === null;
  }

  diagnostics(): readonly string[] {
    return [...this.#diagnostics];
  }

  async request(op: string, body: Record<string, JsonValue>, options?: CallOptions): Promise<JsonValue> {
    const id = this.#nextId();
    return await this.#send(id, op, body, options, undefined);
  }

  async negotiate(input: NegotiateInput, options?: CallOptions): Promise<NegotiateAck> {
    const body: Record<string, JsonValue> = {
      protocol: input.protocol,
      versions: [...input.versions],
      capabilities: [...input.capabilities],
    };
    const reply = this.#expectObject('negotiate', await this.request('negotiate', body, options));
    return {
      protocol: this.#expectString('negotiate', reply, 'protocol'),
      version: this.#expectInteger('negotiate', reply, 'version'),
      capabilities: this.#expectStringArray('negotiate', reply, 'capabilities'),
      requesterId: this.#expectString('negotiate', reply, 'requesterId'),
    };
  }

  async submit(input: SubmitInput, options?: CallOptions): Promise<SubmitAck> {
    const body: Record<string, JsonValue> = {
      requestId: input.requestId,
      workerId: input.workerId,
      inputDigest: input.inputDigest,
      capability: input.capability,
    };
    if (input.payload !== undefined) body.payload = input.payload;
    const reply = this.#expectObject('submit', await this.request('submit', body, options));
    return {
      requestId: this.#expectString('submit', reply, 'requestId'),
      taskId: this.#expectString('submit', reply, 'taskId'),
      cursor: this.#expectString('submit', reply, 'cursor'),
    };
  }

  async lookupReceipt(input: LookupInput, options?: CallOptions): Promise<LookupAck> {
    const body: Record<string, JsonValue> = { requestId: input.requestId, workerId: input.workerId };
    const reply = this.#expectObject('lookup_receipt', await this.request('lookup_receipt', body, options));
    return { receipt: this.#expectString('lookup_receipt', reply, 'receipt') };
  }

  async resumeEvents(input: ResumeInput, options?: CallOptions): Promise<EventStream> {
    const body: Record<string, JsonValue> = { requestId: input.requestId };
    if (input.cursor !== undefined) body.cursor = input.cursor;
    const { stream, ack } = await this.#openStream('resume_events', body, options);
    const reply = this.#expectObject('resume_events', ack);
    const accepted = reply.accepted;
    if (accepted !== true) {
      await stream.close();
      throw new TransportError('peer_error', 'Peer refused to resume events');
    }
    return stream;
  }

  async fetchArtifact(input: FetchArtifactInput, options?: CallOptions): Promise<ArtifactChunk> {
    const body: Record<string, JsonValue> = {
      requestId: input.requestId,
      artifactId: input.artifactId,
      offset: input.offset,
      digest: input.digest,
    };
    const reply = this.#expectObject('fetch_artifact', await this.request('fetch_artifact', body, options));
    return {
      offset: this.#expectInteger('fetch_artifact', reply, 'offset'),
      length: this.#expectInteger('fetch_artifact', reply, 'length'),
      totalBytes: this.#expectInteger('fetch_artifact', reply, 'totalBytes'),
      sha256: this.#expectString('fetch_artifact', reply, 'sha256'),
      chunkDigest: this.#expectString('fetch_artifact', reply, 'chunkDigest'),
      chunkBase64: this.#expectString('fetch_artifact', reply, 'chunkBase64'),
    };
  }

  async cancel(input: CancelInput, options?: CallOptions): Promise<CancelAck> {
    const body: Record<string, JsonValue> = { requestId: input.requestId };
    if (input.reason !== undefined) body.reason = input.reason;
    const reply = this.#expectObject('cancel', await this.request('cancel', body, options));
    const accepted = reply.accepted;
    if (typeof accepted !== 'boolean') {
      throw new TransportError('protocol_error', "Peer 'cancel' reply must carry accepted boolean");
    }
    return {
      requestId: this.#expectString('cancel', reply, 'requestId'),
      accepted,
      state: this.#expectString('cancel', reply, 'state'),
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(new TransportError('transport_closed', 'Transport is closed'));
    const child = this.#child;
    this.#child = undefined;
    if (child === undefined) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });
    try {
      child.stdin.end();
    } catch {
      // The peer may already have closed its end.
    }
    try {
      child.kill();
    } catch {
      // Already reaped.
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already reaped.
      }
    }, this.#shutdownTimeoutMs);
    timer.unref();
    await exited;
    clearTimeout(timer);
    this.#diagnose(`peer exited after close (code=${child.exitCode ?? 'null'})`);
  }

  #nextId(): string {
    this.#sequence += 1;
    return `f${this.#sequence}`;
  }

  #ensureChild(): ChildProcessWithoutNullStreams {
    if (this.#closed) throw new TransportError('transport_closed', 'Transport is closed');
    if (this.#dead) throw new TransportError('transport_disconnected', 'Peer process has already exited');
    const existing = this.#child;
    if (existing !== undefined) return existing;
    const options = this.#options;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(options.command, [...(options.args ?? [])], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }),
      });
    } catch (error) {
      this.#dead = true;
      throw new TransportError('transport_spawn_failed', `Cannot spawn peer: ${String(error)}`);
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.#onStdout(chunk));
    child.stderr.on('data', (chunk: string) => this.#onStderr(chunk));
    child.on('error', (error: Error) => {
      this.#diagnose(`peer error: ${error.message}`);
      this.#dead = true;
      this.#child = undefined;
      this.#failAll(new TransportError('transport_spawn_failed', `Peer process failed: ${error.message}`));
    });
    child.on('exit', (code, signal) => this.#onExit(code, signal));
    child.stdin.on('error', (error: Error) => {
      this.#diagnose(`stdin error: ${error.message}`);
    });
    this.#child = child;
    this.#diagnose(`peer started (pid=${child.pid ?? 'unknown'})`);
    return child;
  }

  #onStdout(chunk: string): void {
    let lines: string[];
    try {
      lines = this.#decoder.push(chunk);
    } catch (error) {
      const failure = error instanceof FrameError ? error : new FrameError('frame_too_large', String(error));
      this.#reportProtocolError(failure);
      this.#dead = true;
      this.#failAll(failure);
      void this.close();
      return;
    }
    for (const line of lines) this.#dispatch(line);
  }

  #onStderr(chunk: string): void {
    for (const line of chunk.split(/\r?\n/)) {
      const trimmed = line.trimEnd();
      if (trimmed.length > 0) this.#diagnose(trimmed);
    }
  }

  #onExit(code: number | null, signal: NodeJS.Signals | null): void {
    const wasClosing = this.#closed;
    this.#child = undefined;
    this.#dead = true;
    this.#diagnose(`peer exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}, closing=${wasClosing})`);
    this.#failAll(
      new TransportError(
        'transport_disconnected',
        `Peer process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      ),
    );
  }

  #dispatch(line: string): void {
    let frame: Frame;
    try {
      frame = decodeFrame(line);
    } catch (error) {
      const failure =
        error instanceof FrameError ? error : new FrameError('frame_malformed', `${String(error)}`);
      this.#reportProtocolError(failure);
      this.#diagnose(`discarded malformed frame: ${failure.message}`);
      if (failure.frameId !== undefined) {
        this.#rejectPending(failure.frameId, failure);
        const stream = this.#streams.get(failure.frameId);
        if (stream !== undefined) stream.fail(failure);
      }
      return;
    }
    switch (frame.type) {
      case 'response': {
        const pending = this.#clearPending(frame.id);
        if (pending === undefined) {
          this.#diagnose(`discarded response for unknown id ${frame.id}`);
          return;
        }
        if (frame.ok) pending.resolve(frame.body ?? null);
        else pending.reject(this.#peerError(frame.id, frame.error));
        return;
      }
      case 'event': {
        const stream = this.#streams.get(frame.id);
        if (stream === undefined) {
          this.#diagnose(`discarded event for unknown id ${frame.id}`);
          return;
        }
        stream.push({ cursor: frame.cursor, name: frame.name, data: frame.data });
        return;
      }
      case 'stream_end': {
        const stream = this.#streams.get(frame.id);
        if (stream === undefined) return;
        if (frame.reason === 'error') {
          stream.fail(
            frame.error === undefined
              ? new TransportError('peer_error', 'Peer reported a stream failure')
              : new TransportError('peer_error', frame.error.message, frame.error.code),
          );
        } else {
          stream.end();
        }
        return;
      }
      case 'request':
      default:
        this.#diagnose(`discarded unsolicited ${frame.type} frame ${frame.id}`);
    }
  }

  #send(
    id: string,
    op: string,
    body: Record<string, JsonValue>,
    options: CallOptions | undefined,
    onFailure: ((error: Error) => void) | undefined,
  ): Promise<JsonValue> {
    return new Promise<JsonValue>((resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted === true) {
        reject(new TransportError('transport_aborted', `Request '${op}' was aborted before it was sent`));
        return;
      }
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.#ensureChild();
      } catch (error) {
        reject(error);
        return;
      }
      const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#rejectPending(
                id,
                new TransportError('transport_timeout', `Request '${op}' timed out after ${timeoutMs}ms`),
              );
            }, timeoutMs)
          : undefined;
      const onAbort =
        signal === undefined
          ? undefined
          : () => {
              this.#rejectPending(id, new TransportError('transport_aborted', `Request '${op}' was aborted`));
            };
      if (signal !== undefined && onAbort !== undefined) signal.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, { resolve, reject, timer, signal, onAbort, onFailure });
      try {
        const line = encodeFrame({ type: 'request', id, op, body }, this.#maxLineBytes);
        child.stdin.write(line, 'utf8', (error) => {
          if (error === null || error === undefined) return;
          this.#rejectPending(
            id,
            new TransportError('transport_write_failed', `Cannot write request '${op}': ${error.message}`),
          );
        });
      } catch (error) {
        this.#rejectPending(
          id,
          new TransportError('transport_write_failed', `Cannot write request '${op}': ${String(error)}`),
        );
      }
    });
  }

  async #openStream(
    op: string,
    body: Record<string, JsonValue>,
    options: CallOptions | undefined,
  ): Promise<{ stream: EventStream; ack: JsonValue }> {
    const id = this.#nextId();
    const stream = new NdjsonEventStream(id, () => {
      this.#streams.delete(id);
    });
    this.#streams.set(id, stream);
    try {
      const ack = await this.#send(id, op, body, options, (error) => stream.fail(error));
      return { stream, ack };
    } catch (error) {
      stream.fail(error instanceof Error ? error : new Error(String(error)));
      this.#streams.delete(id);
      throw error;
    }
  }

  #clearPending(id: string): PendingCall | undefined {
    const pending = this.#pending.get(id);
    if (pending === undefined) return undefined;
    this.#pending.delete(id);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }
    return pending;
  }

  #rejectPending(id: string, error: Error): void {
    const pending = this.#clearPending(id);
    if (pending === undefined) return;
    pending.onFailure?.(error);
    pending.reject(error);
  }

  #failAll(error: Error): void {
    for (const [id, pending] of [...this.#pending]) {
      this.#pending.delete(id);
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      if (pending.signal !== undefined && pending.onAbort !== undefined) {
        pending.signal.removeEventListener('abort', pending.onAbort);
      }
      pending.onFailure?.(error);
      pending.reject(error);
    }
    for (const stream of [...this.#streams.values()]) stream.fail(error);
    this.#streams.clear();
  }

  #peerError(id: string, error: WireError | undefined): TransportError {
    const code = error?.code ?? 'peer_error';
    const message = error?.message ?? `Peer rejected request ${id}`;
    return new TransportError('peer_error', message, code);
  }

  #reportProtocolError(error: FrameError): void {
    this.#diagnose(`protocol error: ${error.message}`);
    this.#options.onProtocolError?.(error);
  }

  #diagnose(line: string): void {
    this.#diagnostics.push(line);
    if (this.#diagnostics.length > 200) this.#diagnostics.shift();
    this.#options.onDiagnostic?.(line);
  }

  #expectObject(op: string, value: JsonValue): Record<string, unknown> {
    if (!isRecord(value)) throw new TransportError('protocol_error', `Peer '${op}' reply must be a JSON object`);
    return value;
  }

  #expectString(op: string, source: Record<string, unknown>, key: string): string {
    const value = source[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new TransportError('protocol_error', `Peer '${op}' reply field '${key}' must be a non-empty string`);
    }
    return value;
  }

  #expectInteger(op: string, source: Record<string, unknown>, key: string): number {
    const value = source[key];
    if (!isInteger(value, 0)) {
      throw new TransportError('protocol_error', `Peer '${op}' reply field '${key}' must be a non-negative integer`);
    }
    return value;
  }

  #expectStringArray(op: string, source: Record<string, unknown>, key: string): readonly string[] {
    const value = source[key];
    if (!isStringArray(value)) {
      throw new TransportError('protocol_error', `Peer '${op}' reply field '${key}' must be an array of strings`);
    }
    return value;
  }
}

/**
 * Create the R0 stdio transport.
 *
 * @param options — executable, arguments, timeouts, and diagnostic hooks.
 */
export function createStdioTransport(options: StdioTransportOptions): ConnectionTransport {
  return new StdioNdjsonTransport(options);
}
