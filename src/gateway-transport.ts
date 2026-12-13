/**
 * R1 Gateway transport: the seven Native API operations plus link lifecycle.
 *
 * The transport is the only component that knows how a request reaches Core.
 * It implements the plugin's ConnectionTransport contract, so it can be
 * injected wherever the R0 stdio probe is used, and it exposes the seven P2B
 * Native API methods as first-class calls for the session replica.
 *
 * ## What is faithful, and what is not
 *
 * The Gateway wire is session-scoped: create_session, submit_turn,
 * events_after, ack_cursor, get_session_snapshot, get_detail and lookup.
 * R0's six operations are task-scoped, so the two do not line up one to one:
 *
 * - negotiate: faithful. The Hello decides the capability set, and the
 *   requester identity is the authenticated endpoint identity the Gateway
 *   never repeats inside a frame.
 * - submit: submit_turn, with session_id and prompt taken from the payload.
 *   R0 has no session concept, so the adapter refuses to invent one.
 * - lookupReceipt: lookup, projected onto the canonical receipt grammar.
 * - resumeEvents: unsupported. Gateway events are session-scoped pulls, and
 *   acks require a durable replica, so callers use eventsAfter.
 * - fetchArtifact: unsupported. get_detail returns whole verified content.
 * - cancel: unsupported. Core does not expose cancellation over the Gateway.
 *
 * Unsupported operations fail with a typed unsupported_capability naming the
 * replacement. Nothing is invented on the wire, and local cancellation intent
 * is still recorded by the client before the call, so a disconnect is never
 * read as a cancellation.
 *
 * ## Lifecycle
 *
 * An owned Gateway is a child process this transport spawned: connect waits
 * for its length-prefixed readiness object, and dispose closes stdin, waits
 * for exit and falls back to a bounded kill.
 *
 * An attached Gateway belongs to someone else: open() supplies one stream per
 * RPC and dispose detaches the link without stopping the external process.
 *
 * @module
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { isInteger, isNonEmptyString, isRecord, type JsonValue } from './json.js';
import {
  FrameDecoder,
  FrameReader,
  GATEWAY_CAPABILITIES,
  GATEWAY_CAPABILITY_HOST_SESSION,
  parseHostInputCandidates,
  type HostInputKind,
  GATEWAY_CAPABILITY_NATIVE_API,
  GATEWAY_CAPABILITY_SESSION_PULL,
  GATEWAY_PROTOCOL,
  GATEWAY_PROTOCOL_VERSIONS,
  GatewayError,
  HELLO_FRAME_LIMIT,
  MAX_BATCH_ENTRIES,
  MAX_OUTSTANDING_PULLS,
  MAX_RPC_IN_FLIGHT,
  MIN_BATCH_ENTRIES,
  REPLY_FRAME_LIMIT,
  REQUEST_FRAME_LIMIT,
  asGatewayError,
  decodeHelloAck,
  decodeReply,
  encodeGatewayFrame,
  encodeHello,
  encodeRequest,
  isDetailRef,
  isGatewayError,
  isSessionId,
  parseCoreSession,
  parseEventBatch,
  parseHostBind,
  parseHostCancel,
  parseHostCatalog,
  parseHostCreatedSession,
  parseHostDescribe,
  parseHostLive,
  parseLookup,
  parseSnapshotPage,
  parseTurnOutcome,
  type CoreSession,
  type EventBatch,
  type HostBindResult,
  type HostCancelResult,
  type HostCatalogResult,
  type HostCreatedSession,
  type HostDescribeResult,
  type HostLiveResult,
  type LookupResult,
  type SnapshotPage,
  type TurnOutcome,
} from './gateway-wire.js';

const HOST_NATIVE_SESSION = 'host_native_session_v1';
import { formatLookupOutput, type Receipt } from './receipts.js';
import type {
  CallOptions,
  CancelAck,
  ConnectionTransport,
  EventStream,
  FetchArtifactInput,
  LookupAck,
  LookupInput as R0LookupInput,
  NegotiateAck,
  NegotiateInput,
  ResumeInput,
  SubmitAck,
  SubmitInput,
} from './transport.js';

/** Default per-call timeout, in milliseconds. */
export const DEFAULT_GATEWAY_TIMEOUT_MS = 15_000;
/** Default time allowed for spawn plus Hello, in milliseconds. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
/** Default grace period before an owned Gateway is force-killed. */
export const DEFAULT_GATEWAY_SHUTDOWN_MS = 7_500;
/**
 * Grace period used when a connect attempt never reached readiness. Nothing is
 * owed a graceful shutdown at that point, so the failed child is killed
 * promptly instead of consuming the full shutdown budget.
 */
export const FAILED_CONNECT_SHUTDOWN_MS = 500;

/** One bidirectional stream pair supplied by an attached Gateway. */
export interface GatewayStreams {
  /** Bytes arriving from the Gateway. */
  readonly readable: Readable;
  /** Bytes sent to the Gateway. */
  readonly writable: Writable;
}

/** Attachment hook for a Gateway somebody else owns. */
export interface GatewayAttach {
  /** Authenticated requester endpoint ID, when known. */
  readonly identity?: string;
  /** Authenticated Gateway endpoint ID for scoped submission recovery. */
  readonly address?: string;
  /** Open one bidirectional stream for one RPC. */
  open(): Promise<GatewayStreams>;
  /** Detach this link without stopping the external Gateway. */
  dispose?(): Promise<void>;
}

/** How to reach a Gateway: an owned process or an attached endpoint. */
export interface GatewayTransportOptions {
  readonly remoteDshSessions?: boolean;
  /**
   * Offer the optional host_session_v1 capability. It is never required: when
   * the peer omits it the link still succeeds and host sessions are reported
   * as unavailable rather than as an empty catalog.
   */
  readonly hostSessions?: boolean;
  /** Explicit opt-in for qualified peers. No retry on legacy routes. */
  readonly hostSessionR2?: boolean;
  /** Executable that bridges to a Gateway over length-prefixed stdio frames. */
  readonly gatewayCommand?: string;
  readonly gatewayArgs?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Attached endpoint; mutually exclusive with gatewayCommand. */
  readonly attach?: GatewayAttach;
  /** Authenticated endpoint identity; receipts are addressed to it. */
  readonly identity?: string;
  /** Capabilities to require during the Hello. */
  readonly capabilities?: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  /** Simultaneous RPCs one link may carry. */
  readonly maxPendingCalls?: number;
  /** Bounded write queue in front of an owned Gateway. */
  readonly maxWriteQueue?: number;
  /** Nonempty outstanding pull slots one link may hold. */
  readonly maxOutstandingPulls?: number;
  readonly onDiagnostic?: (line: string) => void;
}

/** Per-call controls understood by every Gateway operation. */
export interface GatewayCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly submissionScope?: string;
  /** Bind a read to an existing Hello. A lost link must not trigger a launch. */
  readonly linkedSession?: GatewaySessionInfo;
}

/** Stable Iroh endpoints reported by the authenticated Gateway attachment. */
export function dshSubmissionScope(session: { readonly identity?: string | undefined; readonly address?: string | undefined }): string | undefined {
  const endpointId = /^[a-f0-9]{64}$/;
  if (!session.identity || !session.address || !endpointId.test(session.identity) || !endpointId.test(session.address)) {
    return undefined;
  }
  return session.identity + '/' + session.address;
}

/** Negotiated link facts. */
export interface GatewaySessionInfo {
  readonly revision: string;
  readonly capabilities: readonly string[];
  readonly identity: string | undefined;
  /** Peer address supplied by the authenticated attachment or announced during owned readiness. */
  readonly address: string | undefined;
}

/** create_session input. */
export interface CreateSessionInput {
  /** Core idempotency key; replaying a request must reuse it verbatim. */
  readonly requestId: string;
  readonly workspaceId: string;
  /** Profile JSON text, forwarded unchanged so a replay stays idempotent. */
  readonly profileJson: string;
}

/** submit_turn input. */
export interface HostAttachmentRef {
  readonly sha256: string;
  readonly bytes: number;
  readonly media_type: string;
  readonly name: string;
}

const HOST_ATTACHMENTS = 'host_attachments_v1';

export interface SubmitTurnInput {
  readonly requestId: string;
  readonly sessionId: string;
  readonly prompt: string;
  readonly attachments?: readonly HostAttachmentRef[];
}

/** events_after input. */
export interface EventsAfterInput {
  readonly sessionId: string;
  readonly savedCursor: number;
  readonly maxEntries?: number;
}

/** ack_cursor input. */
export interface AckCursorInput {
  readonly sessionId: string;
  readonly cursor: number;
}

/** get_session_snapshot input: one bounded, resumable page. */
export interface SessionSnapshotInput {
  readonly sessionId: string;
  /** Resume position; 0 starts a fresh bootstrap. */
  readonly afterCursor?: number;
  /** Page size hint, clamped to 1-256. */
  readonly maxEntries?: number;
}

/** get_detail input. */
export interface DetailInput {
  readonly sessionId: string;
  readonly detailRef: string;
}

/** Verified content returned by get_detail. */
export interface DetailPayload {
  readonly content: string;
}

/** lookup input. */
export interface GatewayLookupInput {
  readonly requestId: string;
}

/** host_catalog input. */
export interface HostCatalogInput {
  readonly hostRefs?: readonly string[];
  readonly workspaceIds?: readonly string[];
}

/** host_bind input. */
export interface HostBindInput {
  readonly requestId: string;
  readonly hostRef: string;
  readonly nativeSessionId: string;
  readonly mode: 'read' | 'continue';
  /** Opaque adapter resume token; omitted on the first page. */
  readonly importAfter?: string;
  readonly maxEntries?: number;
}

/** host_create_session input. */
export interface HostCreateSessionInput {
  readonly requestId: string;
  readonly hostRef: string;
  readonly workspaceId: string;
  /** Profile JSON text, forwarded unchanged so a replay stays idempotent. */
  readonly profileJson: string;
}

/** host_live input. */
export interface HostLiveInput {
  readonly sessionId: string;
  readonly afterLiveCheckpoint?: string;
  readonly maxFrames?: number;
}

/** host_cancel input. */
export interface HostCancelInput {
  readonly sessionId: string;
  readonly attemptId: string;
  readonly requestId: string;
}

/** Link state machine. */
export type GatewayTransportState = 'idle' | 'connecting' | 'ready' | 'disconnected' | 'closed';

/** One frame exchange with an endpoint. */
interface GatewayEndpoint {
  readonly owned: boolean;
  readonly identity: string | undefined;
  readonly address: string | undefined;
  exchange(text: string, limit: number, options: { timeoutMs: number; signal?: AbortSignal }): Promise<string>;
  dispose(): Promise<void>;
  readonly closed: boolean;
}

/** Request identity: printable and space-free, as Core keys it. */
const REQUEST_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Workspace identity shape. */
const WORKSPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function assertRequestKey(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !REQUEST_KEY_PATTERN.test(value)) {
    throw new GatewayError('ingress_rejected', "'" + field + "' must be a printable request key");
  }
}

function assertWorkspace(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !WORKSPACE_PATTERN.test(value)) {
    throw new GatewayError('ingress_rejected', "'workspaceId' must be a printable workspace identity");
  }
}

function abortError(signal: AbortSignal | undefined, label: string): GatewayError | undefined {
  if (signal?.aborted !== true) return undefined;
  return new GatewayError('aborted', label + ' was aborted');
}

/** Read the optional endpoint facts announced by the owned Gateway. */
function readReadiness(frame: string): Partial<Pick<GatewaySessionInfo, 'address' | 'identity'>> {
  try {
    const parsed: unknown = JSON.parse(frame);
    if (!isRecord(parsed)) return {};
    const address = parsed.address ?? parsed.endpoint ?? parsed.endpoint_address;
    const identity = parsed.identity;
    return {
      address: typeof address === 'string' && address.length > 0 ? address : undefined,
      identity: typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity) ? identity : undefined,
    };
  } catch {
    return {};
  }
}

/** Write one frame, close the request direction, and read exactly one reply. */
async function readStreamFrame(
  streams: GatewayStreams,
  text: string,
  limit: number,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  const bytes = encodeGatewayFrame(text, REQUEST_FRAME_LIMIT);
  const reader = new FrameReader(limit);
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      streams.readable.removeListener('data', onData);
      streams.readable.removeListener('end', onEnd);
      streams.readable.removeListener('error', onError);
      streams.writable.removeListener('error', onWriteError);
      if (timer !== undefined) clearTimeout(timer);
      if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort);
    };
    const succeed = (frame: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(frame);
    };
    const fail = (error: GatewayError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    function onData(chunk: Buffer | string): void {
      try {
        const frame = reader.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        if (frame !== undefined) succeed(frame);
      } catch (error) {
        fail(asGatewayError(error));
        streams.readable.destroy();
      }
    }
    function onEnd(): void {
      try {
        reader.finish();
      } catch (error) {
        fail(asGatewayError(error));
        return;
      }
      fail(new GatewayError('invalid_request', 'Gateway stream ended without a frame'));
    }
    function onError(error: Error): void {
      fail(new GatewayError('disconnected', 'Gateway stream failed: ' + error.message, { cause: error }));
    }
    function onWriteError(error: Error): void {
      fail(new GatewayError('disconnected', 'Cannot write Gateway frame: ' + error.message, { cause: error }));
    }
    function onAbort(): void {
      fail(new GatewayError('aborted', 'Gateway call was aborted'));
      streams.readable.destroy();
    }
    const timer =
      options.timeoutMs > 0
        ? setTimeout(() => {
            fail(new GatewayError('timeout', 'Gateway call timed out after ' + options.timeoutMs + 'ms'));
            streams.readable.destroy();
          }, options.timeoutMs)
        : undefined;
    timer?.unref();
    if (options.signal !== undefined) options.signal.addEventListener('abort', onAbort, { once: true });
    streams.readable.on('data', onData);
    streams.readable.on('end', onEnd);
    streams.readable.on('error', onError);
    streams.writable.on('error', onWriteError);
    streams.writable.end(Buffer.from(bytes), (error?: Error | null) => {
      if (error !== null && error !== undefined) {
        fail(new GatewayError('disconnected', 'Cannot write Gateway frame: ' + error.message, { cause: error }));
      }
    });
  });
}

/**
 * Attached endpoint: one fresh stream per RPC, as the wire prescribes.
 *
 * Nothing about the external Gateway is owned here, so dispose only detaches.
 */
class AttachedExchange implements GatewayEndpoint {
  readonly #attach: GatewayAttach;
  readonly #onLost: (error: GatewayError) => void;
  #closed = false;

  constructor(attach: GatewayAttach, onLost: (error: GatewayError) => void) {
    this.#attach = attach;
    this.#onLost = onLost;
  }

  get owned(): boolean {
    return false;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get identity(): string | undefined {
    return this.#attach.identity;
  }

  get address(): string | undefined {
    return this.#attach.address;
  }

  async exchange(
    text: string,
    limit: number,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    if (this.#closed) throw new GatewayError('disconnected', 'Gateway link is closed');
    const abort = abortError(options.signal, 'Gateway call');
    if (abort !== undefined) throw abort;
    let streams: GatewayStreams;
    try {
      streams = await this.#attach.open();
    } catch (error) {
      throw asGatewayError(error);
    }
    try {
      return await readStreamFrame(streams, text, limit, options);
    } catch (error) {
      const failure = asGatewayError(error);
      if (failure.code === 'disconnected' && !this.#closed) this.#onLost(failure);
      throw failure;
    }
  }

  async dispose(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const dispose = this.#attach.dispose;
    if (dispose !== undefined) {
      try {
        await dispose();
      } catch {
        // Detaching is best effort: the external Gateway owes us nothing.
      }
    }
  }
}

interface OwnedWaiter {
  resolve: (frame: string) => void;
  reject: (error: Error) => void;
}

/**
 * Release the parent's pipe ends after an owned child is gone.
 *
 * A grandchild may still hold the inherited descriptors, so ending the pipes
 * here is purely local bookkeeping; it never waits for the other side.
 */
function destroyStdio(child: ChildProcessWithoutNullStreams): void {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      stream.destroy();
    } catch {
      // A stream that already failed has nothing left to release.
    }
  }
}

/**
 * Owned Gateway child process speaking length-prefixed frames on stdio.
 *
 * The single pipe serializes calls: requests are written in order and replies
 * arrive in order, so the endpoint keeps a FIFO of waiters and a bounded write
 * queue. Readiness is the first frame the child writes.
 */
class OwnedExchange implements GatewayEndpoint {
  readonly #options: GatewayTransportOptions;
  readonly #onLost: (error: GatewayError) => void;
  #child: ChildProcessWithoutNullStreams | undefined;
  #waiters: OwnedWaiter[] = [];
  #decoder = new FrameDecoder(REPLY_FRAME_LIMIT);
  #closed = false;
  #lost: GatewayError | undefined;
  #address: string | undefined;
  #identity: string | undefined;
  #ready: { resolve: () => void; reject: (error: Error) => void } | undefined;
  #readyDone = false;

  constructor(options: GatewayTransportOptions, onLost: (error: GatewayError) => void) {
    this.#options = options;
    this.#onLost = onLost;
  }

  get owned(): boolean {
    return true;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get identity(): string | undefined {
    return this.#identity ?? this.#options.identity;
  }

  get address(): string | undefined {
    return this.#address;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /** Spawn the child and consume its readiness frame. */
  async start(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const command = this.#options.gatewayCommand;
    if (command === undefined || command.trim().length === 0) {
      throw new GatewayError('gateway_unavailable', 'No Gateway command is configured');
    }
    const abort = abortError(signal, 'Gateway connect');
    if (abort !== undefined) throw abort;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, [...(this.#options.gatewayArgs ?? [])], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...(this.#options.cwd === undefined ? {} : { cwd: this.#options.cwd }),
        ...(this.#options.env === undefined ? {} : { env: { ...process.env, ...this.#options.env } }),
      });
    } catch (error) {
      throw new GatewayError('gateway_unavailable', 'Cannot spawn Gateway: ' + String(error), { cause: error });
    }
    this.#child = child;
    child.stdout.on('data', (chunk: Buffer) => this.#onStdout(chunk));
    let diagnosticTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const lines = (diagnosticTail + chunk).split('\n');
      diagnosticTail = (lines.pop() ?? '').slice(-8192);
      for (const line of lines) {
        const trimmed = line.trimEnd();
        if (trimmed.length > 0) this.#options.onDiagnostic?.(trimmed);
      }
    });
    child.stderr.on('end', () => {
      if (diagnosticTail.trimEnd()) this.#options.onDiagnostic?.(diagnosticTail.trimEnd());
    });
    child.on('error', (error: Error) => {
      this.#markLost('Gateway process failed: ' + error.message);
    });
    child.on('exit', (code, signal2) => {
      this.#markLost('Gateway process exited (code=' + String(code) + ', signal=' + String(signal2) + ')');
    });
    child.stdin.on('error', (error: Error) => {
      this.#options.onDiagnostic?.('Gateway stdin error: ' + error.message);
    });
    await this.#awaitReady(timeoutMs, signal);
  }

  async exchange(
    text: string,
    limit: number,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    if (this.#closed) throw new GatewayError('closed', 'Gateway transport is closed');
    const lost = this.#lost;
    if (lost !== undefined) throw lost;
    const abort = abortError(options.signal, 'Gateway call');
    if (abort !== undefined) throw abort;
    const child = this.#child;
    if (child === undefined) throw new GatewayError('disconnected', 'Gateway process is not running');
    const maxQueue = this.#options.maxWriteQueue ?? MAX_RPC_IN_FLIGHT;
    if (this.#waiters.length >= maxQueue) {
      throw new GatewayError('backpressure', 'Gateway write queue is full (' + String(maxQueue) + ' pending)');
    }
    const bytes = encodeGatewayFrame(text, REQUEST_FRAME_LIMIT);
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const entry: OwnedWaiter = {
        resolve: (frame: string): void => succeed(frame),
        reject: (error: Error): void => fail(error),
      };
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const succeed = (frame: string): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(frame);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        // Keep the FIFO slot until its reply arrives. A timeout or abort
        // cannot give the next caller this request's reply.
        reject(error);
      };
      function onAbort(): void {
        fail(new GatewayError('aborted', 'Gateway call was aborted'));
      }
      if (options.timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(new GatewayError('timeout', 'Gateway call timed out after ' + options.timeoutMs + 'ms'));
        }, options.timeoutMs);
        timer.unref();
      }
      if (options.signal !== undefined) options.signal.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(entry);
      child.stdin.write(Buffer.from(bytes), (error?: Error | null) => {
        if (error !== null && error !== undefined) {
          this.#markLost('Cannot write Gateway frame: ' + error.message);
        }
      });
    });
  }

  /**
   * Stop the owned child within a bounded time.
   *
   * Waiting for `close` is wrong: a grandchild that inherited the piped stdio
   * keeps the pipe descriptors open after the direct child is gone, so `close`
   * may never fire. The `exit` event is the process-level fact we actually
   * need; after it, the transport destroys its own pipe ends so they cannot
   * hold the host event loop. A last-resort timeout keeps the whole method
   * bounded even when the platform never reports `exit`.
   */
  async dispose(failure = new GatewayError('closed', 'Gateway transport closed'), graceOverride?: number): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(failure);
    const child = this.#child;
    this.#child = undefined;
    if (child === undefined) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      destroyStdio(child);
      return;
    }
    const grace = graceOverride ?? this.#options.shutdownTimeoutMs ?? DEFAULT_GATEWAY_SHUTDOWN_MS;
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      // Spawn failures (ENOENT and similar) emit `error` without `exit`.
      child.once('error', () => resolve());
    });
    try {
      child.stdin.end();
    } catch {
      // The child may already have closed its end.
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already reaped.
      }
    }, grace);
    timer.unref();
    const deadline = new Promise<void>((resolve) => {
      const guard = setTimeout(resolve, grace + 1_000);
      guard.unref();
    });
    await Promise.race([exited, deadline]);
    clearTimeout(timer);
    destroyStdio(child);
  }

  #awaitReady(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.#readyDone) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#ready = undefined;
              reject(new GatewayError('timeout', 'Gateway did not announce readiness within ' + String(timeoutMs) + 'ms'));
            }, timeoutMs)
          : undefined;
      timer?.unref();
      const onAbort = (): void => {
        this.#ready = undefined;
        reject(new GatewayError('aborted', 'Gateway connect was aborted'));
      };
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });
      this.#ready = {
        resolve: (): void => {
          if (timer !== undefined) clearTimeout(timer);
          if (signal !== undefined) signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (error: Error): void => {
          if (timer !== undefined) clearTimeout(timer);
          if (signal !== undefined) signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
    });
  }

  #onStdout(chunk: Buffer): void {
    let frames: string[];
    try {
      frames = this.#decoder.push(chunk);
    } catch (error) {
      this.#markLost(asGatewayError(error).message);
      return;
    }
    for (const frame of frames) this.#absorb(frame);
  }

  #absorb(frame: string): void {
    if (!this.#readyDone) {
      this.#readyDone = true;
      const { address, identity } = readReadiness(frame);
      this.#address = address;
      this.#identity = identity;
      const ready = this.#ready;
      this.#ready = undefined;
      ready?.resolve();
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve(frame);
      return;
    }
    this.#options.onDiagnostic?.('Discarded unsolicited Gateway frame');
  }

  #markLost(reason: string): GatewayError {
    if (this.#lost !== undefined) return this.#lost;
    const failure = new GatewayError('disconnected', reason);
    this.#lost = failure;
    const ready = this.#ready;
    this.#ready = undefined;
    ready?.reject(failure);
    this.#failAll(failure);
    this.#onLost(failure);
    return failure;
  }

  #failAll(error: GatewayError): void {
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
}

/**
 * R1 Gateway transport over an owned child process or an attached endpoint.
 *
 * One transport owns at most one live link. Calling connect twice returns the
 * same session; a lost link fails every pending call with disconnected and
 * leaves the transport ready for a fresh connect, which is what incremental
 * reconnect needs.
 */
export class GatewayTransport implements ConnectionTransport {
  readonly #options: GatewayTransportOptions;
  #endpoint: GatewayEndpoint | undefined;
  #retiring: Promise<void> | undefined;
  #state: GatewayTransportState = 'idle';
  #session: GatewaySessionInfo | undefined;
  #connecting: Promise<GatewaySessionInfo> | undefined;
  #diagnostics: string[] = [];
  #closed = false;
  #inFlight = 0;
  /** Session -> last cursor of the nonempty batch that holds its pull slot. */
  readonly #pullSlots = new Map<string, number>();

  constructor(options: GatewayTransportOptions) {
    if (options.attach !== undefined && options.gatewayCommand !== undefined) {
      throw new GatewayError(
        'ingress_rejected',
        'Configure either gatewayCommand (owned) or attach (attached), not both',
      );
    }
    if (options.attach === undefined && options.gatewayCommand === undefined) {
      throw new GatewayError('gateway_unavailable', 'Either gatewayCommand or attach must be configured');
    }
    this.#options = options;
  }

  /** Link state. */
  get state(): GatewayTransportState {
    return this.#state;
  }

  /** True when this transport spawned the Gateway process it talks to. */
  get owned(): boolean {
    return this.#options.attach === undefined;
  }

  /** True while the link is negotiated and usable. */
  get running(): boolean {
    return this.#state === 'ready' && !this.#closed;
  }

  /** Negotiated link facts, once connected. */
  get session(): GatewaySessionInfo | undefined {
    return this.#session;
  }

  /** Operating system process id of an owned Gateway, once spawned. */
  get pid(): number | undefined {
    const endpoint = this.#endpoint;
    return endpoint instanceof OwnedExchange ? endpoint.pid : undefined;
  }

  /** Bounded diagnostic lines, newest last. */
  diagnostics(): readonly string[] {
    return [...this.#diagnostics];
  }

  /** Sessions whose nonempty batch is still unacknowledged. */
  outstandingPulls(): readonly string[] {
    return [...this.#pullSlots.keys()];
  }

  /**
   * Open the link and negotiate the Hello.
   *
   * @throws {GatewayError} on spawn, readiness, negotiation, or Hello failures.
   */
  async connect(options?: GatewayCallOptions): Promise<GatewaySessionInfo> {
    if (this.#retiring !== undefined) await this.#retiring;
    if (this.#closed) throw new GatewayError('closed', 'Gateway transport is closed');
    const session = this.#session;
    if (session !== undefined) return session;
    const inFlight = this.#connecting;
    if (inFlight !== undefined) return await inFlight;
    const promise = this.#performConnect(options);
    this.#connecting = promise;
    try {
      return await promise;
    } finally {
      if (this.#connecting === promise) this.#connecting = undefined;
    }
  }

  /**
   * Close the current link and keep the transport reusable.
   *
   * Pending calls fail with disconnected; the next connect starts a fresh link.
   */
  async disconnect(reason = 'Gateway link was disconnected'): Promise<void> {
    const endpoint = this.#endpoint;
    this.#endpoint = undefined;
    this.#session = undefined;
    this.#pullSlots.clear();
    if (!this.#closed) this.#state = 'disconnected';
    if (endpoint !== undefined) {
      this.#diagnose(reason);
      await this.#retire(endpoint, new GatewayError('disconnected', reason));
    } else {
      await this.#retiring;
    }
  }

  /** Terminate an owned Gateway or detach an attached one. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return await this.#retiring;
    this.#closed = true;
    this.#state = 'closed';
    const endpoint = this.#endpoint;
    this.#endpoint = undefined;
    this.#session = undefined;
    this.#pullSlots.clear();
    if (endpoint !== undefined) await this.#retire(endpoint);
    else await this.#retiring;
  }

  // ---------------------------------------------------------------- native

  async hostRead(input: { hostRef: string; nativeSessionId: string; after?: number }, scope?: string) {
    assertRequestKey(input.hostRef, 'hostRef');
    assertRequestKey(input.nativeSessionId, 'nativeSessionId');
    if (input.after !== undefined && !isInteger(input.after, 0, Number.MAX_SAFE_INTEGER)) {
      throw new GatewayError('invalid_request', 'Invalid native presentation cursor');
    }
    const reply = await this.#invoke('host_read', {
      host_ref: input.hostRef, native_session_id: input.nativeSessionId,
      ...(input.after === undefined ? {} : { after: input.after }),
    }, undefined, REPLY_FRAME_LIMIT, scope);
    if (!isRecord(reply) || !Array.isArray(reply.segments)
        || typeof reply.more !== 'boolean' || typeof reply.running !== 'boolean') {
      throw new GatewayError('invalid_request', 'Invalid host presentation page');
    }
    let cursor = input.after ?? -1;
    const segments = reply.segments.map((segment) => {
      if (!isRecord(segment) || !isNonEmptyString(segment.kind)
          || !Number.isSafeInteger(segment.cursor) || segment.cursor !== ++cursor || !('payload' in segment)) {
        throw new GatewayError('stale_cursor', 'Invalid host presentation segment sequence');
      }
      return { cursor, kind: segment.kind, payload: segment.payload as JsonValue };
    });
    if (reply.cursor !== (cursor === -1 ? null : cursor) || (reply.more && segments.length === 0)) {
      throw new GatewayError('stale_cursor', 'Invalid host presentation cursor');
    }
    return { segments, cursor, more: reply.more, running: reply.running };
  }

  async hostAdmit(input: { hostRef: string; nativeSessionId: string; requestId: string; prompt: string }, scope: string) {
    assertRequestKey(input.hostRef, 'hostRef');
    assertRequestKey(input.nativeSessionId, 'nativeSessionId');
    assertRequestKey(input.requestId, 'requestId');
    if (!isNonEmptyString(input.prompt)) throw new GatewayError('invalid_request', 'Enter an instruction');
    const reply = await this.#invoke('host_admit', {
      host_ref: input.hostRef, native_session_id: input.nativeSessionId,
      request_id: input.requestId, prompt: input.prompt,
    }, undefined, REPLY_FRAME_LIMIT, scope);
    if (!isRecord(reply) || typeof reply.accepted !== 'boolean') {
      throw new GatewayError('outcome_unknown', 'Native admission did not return a verdict');
    }
    return reply.accepted;
  }

  /** create_session: idempotent on request_id. */
  async createSession(input: CreateSessionInput, options?: GatewayCallOptions): Promise<CoreSession> {
    assertRequestKey(input.requestId, 'requestId');
    assertWorkspace(input.workspaceId);
    if (typeof input.profileJson !== 'string') {
      throw new GatewayError('ingress_rejected', "'profileJson' must be JSON text");
    }
    try {
      JSON.parse(input.profileJson);
    } catch {
      throw new GatewayError('ingress_rejected', "'profileJson' must be valid JSON text");
    }
    const data = await this.#invoke(
      'create_session',
      { request_id: input.requestId, workspace_id: input.workspaceId, profile_json: input.profileJson },
      options,
    );
    return parseCoreSession(data);
  }

  async uploadAttachmentChunk(
    input: { sessionId: string; attachment: HostAttachmentRef; offset: number; data: string },
    options?: GatewayCallOptions,
  ): Promise<number> {
    const data = await this.#invoke('host_attachment_chunk', {
      session_id: input.sessionId, attachment: { ...input.attachment }, offset: input.offset, data: input.data,
    }, options);
    if (!isInteger(data, 1, input.attachment.bytes)) {
      throw new GatewayError('invalid_request', 'Invalid attachment chunk acknowledgement');
    }
    return data;
  }

  /** submit_turn: idempotent on request_id. */
  async submitTurn(input: SubmitTurnInput, options?: GatewayCallOptions & { admitOnly?: boolean }): Promise<TurnOutcome> {
    assertRequestKey(input.requestId, 'requestId');
    if (!isSessionId(input.sessionId)) {
      throw new GatewayError('ingress_rejected', "'sessionId' must be a Core session identity");
    }
    if (!isNonEmptyString(input.prompt)) {
      throw new GatewayError('ingress_rejected', "'prompt' must be a non-empty string");
    }
    const data = await this.#invoke(
      input.attachments?.length ? 'host_submit_attached'
        : options?.admitOnly ? 'host_submit' : 'submit_turn',
      {
        request_id: input.requestId, session_id: input.sessionId, prompt: input.prompt,
        ...(input.attachments?.length ? { attachments: input.attachments.map(item => ({ ...item })) } : {}),
      },
      options,
    );
    return parseTurnOutcome(data);
  }

  /**
   * events_after: one bounded pull.
   *
   * A nonempty result reserves this session's pull slot until ack_cursor
   * covers the batch's last cursor, mirroring the Gateway's subscription rule.
   */
  async eventsAfter(input: EventsAfterInput, options?: GatewayCallOptions): Promise<EventBatch> {
    if (!isSessionId(input.sessionId)) {
      throw new GatewayError('ingress_rejected', "'sessionId' must be a Core session identity");
    }
    if (!isInteger(input.savedCursor, 0, Number.MAX_SAFE_INTEGER)) {
      throw new GatewayError('ingress_rejected', "'savedCursor' must be a non-negative integer");
    }
    const held = this.#pullSlots.get(input.sessionId);
    if (held !== undefined) {
      throw new GatewayError(
        'backpressure',
        'Session ' + input.sessionId + ' still holds an unacknowledged batch at cursor ' + String(held),
      );
    }
    if (this.#pullSlots.size >= (this.#options.maxOutstandingPulls ?? MAX_OUTSTANDING_PULLS)) {
      throw new GatewayError('backpressure', 'The link holds the maximum number of outstanding pulls');
    }
    const requested = input.maxEntries ?? MAX_BATCH_ENTRIES;
    const maxEntries = Math.min(MAX_BATCH_ENTRIES, Math.max(MIN_BATCH_ENTRIES, requested));
    const data = await this.#invoke(
      'events_after',
      { session_id: input.sessionId, saved_cursor: input.savedCursor, max_entries: maxEntries },
      options,
    );
    const batch = parseEventBatch(data);
    if (batch.entries.length > maxEntries) {
      throw new GatewayError(
        'payload_too_large',
        'Gateway returned ' + String(batch.entries.length) + ' entries for a ' + String(maxEntries) + ' entry pull',
        { method: 'events_after' },
      );
    }
    const last = batch.entries.at(-1);
    if (last !== undefined) this.#pullSlots.set(input.sessionId, last.session_cursor);
    return batch;
  }

  /** ack_cursor: advisory bookkeeping that releases the pull slot. */
  async ackCursor(input: AckCursorInput, options?: GatewayCallOptions): Promise<void> {
    if (!isSessionId(input.sessionId)) {
      throw new GatewayError('ingress_rejected', "'sessionId' must be a Core session identity");
    }
    if (!isInteger(input.cursor, 0, Number.MAX_SAFE_INTEGER)) {
      throw new GatewayError('ingress_rejected', "'cursor' must be a non-negative integer");
    }
    await this.#invoke('ack_cursor', { session_id: input.sessionId, cursor: input.cursor }, options);
    const held = this.#pullSlots.get(input.sessionId);
    if (held !== undefined && input.cursor >= held) this.#pullSlots.delete(input.sessionId);
  }

  /**
   * get_session_snapshot: one bounded, resumable page of a consistent snapshot.
   *
   * The reply carries session, tasks, log, next_cursor, snapshot_cursor and
   * has_more from one read. Paging invariants are the replica's business; this
   * call only clamps the page size and rejects a malformed or oversized page.
   */
  async getSessionSnapshot(input: SessionSnapshotInput, options?: GatewayCallOptions): Promise<SnapshotPage> {
    if (!isSessionId(input.sessionId)) {
      throw new GatewayError('ingress_rejected', "'sessionId' must be a Core session identity");
    }
    const afterCursor = input.afterCursor ?? 0;
    if (!isInteger(afterCursor, 0, Number.MAX_SAFE_INTEGER)) {
      throw new GatewayError('ingress_rejected', "'afterCursor' must be a non-negative integer");
    }
    const maxEntries = Math.min(MAX_BATCH_ENTRIES, Math.max(MIN_BATCH_ENTRIES, input.maxEntries ?? MAX_BATCH_ENTRIES));
    const data = await this.#invoke(
      'get_session_snapshot',
      { session_id: input.sessionId, after_cursor: afterCursor, max_entries: maxEntries },
      options,
      REPLY_FRAME_LIMIT,
    );
    return parseSnapshotPage(data, { sessionId: input.sessionId, afterCursor, maxEntries });
  }

  /** get_detail: Core-verified content for one detail reference. */
  async getDetail(input: DetailInput, options?: GatewayCallOptions): Promise<DetailPayload> {
    if (!isSessionId(input.sessionId)) {
      throw new GatewayError('ingress_rejected', "'sessionId' must be a Core session identity");
    }
    if (!isDetailRef(input.detailRef)) {
      throw new GatewayError('ingress_rejected', "'detailRef' must be a detail reference name");
    }
    const data = await this.#invoke(
      'get_detail',
      { session_id: input.sessionId, detail_ref: input.detailRef },
      options,
      REPLY_FRAME_LIMIT,
    );
    if (typeof data !== 'string') {
      throw new GatewayError('invalid_request', "Gateway 'get_detail' data must be a string", {
        method: 'get_detail',
      });
    }
    return { content: data };
  }

  /** lookup: idempotency and recovery view of one request identity. */
  async lookup(input: GatewayLookupInput, options?: GatewayCallOptions): Promise<LookupResult> {
    assertRequestKey(input.requestId, 'requestId');
    const data = await this.#invoke('lookup', { request_id: input.requestId }, options);
    return parseLookup(data);
  }

  // ------------------------------------------------------------ host sessions
  //
  // These six methods implement the optional host_session_v1 capability. Each
  // one requires the negotiated capability (enforced in #invoke) and validates
  // its own reply shape. `create_session` is never used to reach a native host:
  // new host sessions always go through hostCreateSession with an explicit
  // host_ref, per docs/design/dsh2pi-host-session-wiring.md sections 1.8 and 5.

  /** host_describe: the host set and its per-host operation/constraint metadata. */
  async hostDescribe(options?: GatewayCallOptions): Promise<HostDescribeResult> {
    const data = await this.#invoke('host_describe', {}, options);
    return parseHostDescribe(data);
  }

  /** host_catalog: authorized workspaces and sessions, filtered by the peer. */
  async hostCatalog(input: HostCatalogInput = {}, options?: GatewayCallOptions): Promise<HostCatalogResult> {
    const fields: Record<string, JsonValue> = {};
    if (input.hostRefs !== undefined) {
      for (const ref of input.hostRefs) assertRequestKey(ref, 'hostRefs');
      fields.host_refs = [...input.hostRefs];
    }
    if (input.workspaceIds !== undefined) {
      for (const id of input.workspaceIds) assertRequestKey(id, 'workspaceIds');
      fields.workspace_ids = [...input.workspaceIds];
    }
    const data = await this.#invoke('host_catalog', fields, options);
    return parseHostCatalog(data);
  }

  /** Return the correlated data including gaps. Operation errors retain their effect. */
  async hostExchange(input: {
    request_id: string; op: string; target: Record<string, JsonValue>; body: Record<string, JsonValue>;
    requires?: string[]; if_match?: Record<string, JsonValue>; extensions?: JsonValue[]; accept_loss?: JsonValue[];
  }, options?: GatewayCallOptions): Promise<Record<string, JsonValue>> {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.request_id) ||
        !isRecord(input.body) || !isRecord(input.target) || 'method' in input || 'revision' in input) {
      throw new GatewayError('invalid_request', 'Malformed R2 request');
    }
    const value = await this.#invoke('host_exchange', { ...input, revision: 2 }, options);
    if (!isRecord(value) || value.revision !== 2 || value.request_id !== input.request_id || value.op !== input.op ||
        ('result' in value) === ('error' in value) || ('gaps' in value && !Array.isArray(value.gaps))) {
      throw new GatewayError('protocol_error', 'Mismatched R2 response');
    }
    if ('error' in value) {
      const err = value.error;
      if (!isRecord(err) || typeof err.code !== 'string' || typeof err.message !== 'string' ||
          typeof err.effect !== 'string' || typeof err.retryable !== 'boolean' || typeof err.stage !== 'string') {
        throw new GatewayError('protocol_error', 'Invalid R2 error');
      }
      throw Object.assign(new Error(err.message), err);
    }
    if (!isRecord(value.result)) throw new GatewayError('protocol_error', 'Invalid R2 result');
    return value as Record<string, JsonValue>;
  }

  /** host_bind: idempotent open/continue with one bounded import page. */
  async hostBind(input: HostBindInput, options?: GatewayCallOptions): Promise<HostBindResult> {
    assertRequestKey(input.requestId, 'requestId');
    assertRequestKey(input.hostRef, 'hostRef');
    if (!isNonEmptyString(input.nativeSessionId)) {
      throw new GatewayError('ingress_rejected', "'nativeSessionId' must be a non-empty string");
    }
    if (input.mode !== 'read' && input.mode !== 'continue') {
      throw new GatewayError('ingress_rejected', "'mode' must be 'read' or 'continue'");
    }
    const fields: Record<string, JsonValue> = {
      request_id: input.requestId,
      host_ref: input.hostRef,
      native_session_id: input.nativeSessionId,
      mode: input.mode,
    };
    if (input.importAfter !== undefined) {
      if (!isNonEmptyString(input.importAfter)) {
        throw new GatewayError('ingress_rejected', "'importAfter' must be a non-empty resume token");
      }
      fields.import_after = input.importAfter;
    }
    if (input.maxEntries !== undefined) {
      if (!isInteger(input.maxEntries, 1, Number.MAX_SAFE_INTEGER)) {
        throw new GatewayError('ingress_rejected', "'maxEntries' must be a positive integer");
      }
      fields.max_entries = input.maxEntries;
    }
    const data = await this.#invoke('host_bind', fields, options);
    return parseHostBind(data);
  }

  /** host_create_session: create one native session; never via create_session. */
  async hostCreateSession(input: HostCreateSessionInput, options?: GatewayCallOptions): Promise<HostCreatedSession> {
    assertRequestKey(input.requestId, 'requestId');
    assertRequestKey(input.hostRef, 'hostRef');
    assertWorkspace(input.workspaceId);
    if (typeof input.profileJson !== 'string') {
      throw new GatewayError('ingress_rejected', "'profileJson' must be JSON text");
    }
    try {
      JSON.parse(input.profileJson);
    } catch {
      throw new GatewayError('ingress_rejected', "'profileJson' must be valid JSON text");
    }
    const data = await this.#invoke(
      'host_create_session',
      {
        request_id: input.requestId,
        host_ref: input.hostRef,
        workspace_id: input.workspaceId,
        profile_json: input.profileJson,
      },
      options,
    );
    return parseHostCreatedSession(data);
  }

  async hostInputCandidates(
    sessionId: string, kind: HostInputKind, query: string, options?: GatewayCallOptions,
  ) {
    if (!isSessionId(sessionId)) {
      throw new GatewayError('ingress_rejected', "'sessionId' must be a Core session identity");
    }
    return parseHostInputCandidates(await this.#invoke(
      'host_input_candidates', { session_id: sessionId, kind, query }, options,
    ));
  }

  /** host_live: one ephemeral, bounded pull of transient frames. */
  async hostLive(input: HostLiveInput, options?: GatewayCallOptions): Promise<HostLiveResult> {
    if (!isSessionId(input.sessionId)) {
      throw new GatewayError('ingress_rejected', "'sessionId' must be a Core session identity");
    }
    const fields: Record<string, JsonValue> = { session_id: input.sessionId };
    if (input.afterLiveCheckpoint !== undefined) {
      if (!isNonEmptyString(input.afterLiveCheckpoint)) {
        throw new GatewayError('ingress_rejected', "'afterLiveCheckpoint' must be a non-empty string");
      }
      fields.after_live_checkpoint = input.afterLiveCheckpoint;
    }
    if (input.maxFrames !== undefined) {
      if (!isInteger(input.maxFrames, 1, Number.MAX_SAFE_INTEGER)) {
        throw new GatewayError('ingress_rejected', "'maxFrames' must be a positive integer");
      }
      fields.max_frames = input.maxFrames;
    }
    const data = await this.#invoke('host_live', fields, options);
    return parseHostLive(data);
  }

  /** host_cancel: request cancellation of one matching active Attempt. */
  async hostCancel(input: HostCancelInput, options?: GatewayCallOptions): Promise<HostCancelResult> {
    if (!isSessionId(input.sessionId)) {
      throw new GatewayError('ingress_rejected', "'sessionId' must be a Core session identity");
    }
    assertRequestKey(input.requestId, 'requestId');
    if (!isNonEmptyString(input.attemptId)) {
      throw new GatewayError('ingress_rejected', "'attemptId' must be a non-empty string");
    }
    const data = await this.#invoke(
      'host_cancel',
      { session_id: input.sessionId, attempt_id: input.attemptId, request_id: input.requestId },
      options,
    );
    const result = parseHostCancel(data);
    if (result.evidence.attemptId !== undefined && result.evidence.attemptId !== input.attemptId) {
      throw new GatewayError('outcome_unknown', 'Cancellation evidence belongs to a different attempt');
    }
    return result;
  }

  // -------------------------------------------------- ConnectionTransport

  /** Hello-based negotiation; the requester identity comes from the link. */
  async negotiate(input: NegotiateInput, options?: GatewayCallOptions): Promise<NegotiateAck> {
    void input;
    const session = await this.connect(options);
    const identity = session.identity;
    if (identity === undefined) {
      throw new GatewayError(
        'authentication',
        'Gateway receipts are addressed to the authenticated endpoint; configure identity to decode them',
      );
    }
    return {
      protocol: GATEWAY_PROTOCOL,
      version: GATEWAY_PROTOCOL_VERSIONS[0] ?? 1,
      capabilities: session.capabilities,
      requesterId: identity,
    };
  }

  /**
   * R0 submit mapped onto submit_turn.
   *
   * The payload must carry session_id and prompt: R0 has no session concept,
   * so the adapter refuses to guess one.
   */
  async submit(input: SubmitInput, options?: CallOptions): Promise<SubmitAck> {
    const payload = isRecord(input.payload) ? input.payload : {};
    const sessionId = payload.session_id;
    const prompt = payload.prompt;
    if (!isSessionId(sessionId) || !isNonEmptyString(prompt)) {
      throw new GatewayError('ingress_rejected', 'Gateway submit requires payload.session_id and payload.prompt');
    }
    const outcome = await this.submitTurn(
      { requestId: input.requestId, sessionId, prompt },
      toGatewayOptions(options),
    );
    return { requestId: input.requestId, taskId: outcome.task_id, cursor: '0' };
  }

  /** R0 lookup mapped onto the canonical receipt grammar. */
  async lookupReceipt(input: R0LookupInput, options?: CallOptions): Promise<LookupAck> {
    const identity = this.#options.identity;
    if (identity === undefined) {
      throw new GatewayError(
        'authentication',
        'Gateway receipts are addressed to the authenticated endpoint; configure identity to decode them',
      );
    }
    const result = await this.lookup({ requestId: input.requestId }, toGatewayOptions(options));
    return { receipt: formatLookupOutput(identity, receiptForLookup(result)) };
  }

  /** R0 streams have no Gateway equivalent; pulls are session-scoped. */
  async resumeEvents(input: ResumeInput, options?: CallOptions): Promise<EventStream> {
    void input;
    void options;
    throw new GatewayError(
      'unsupported_capability',
      'Gateway events are session-scoped; use eventsAfter with a session identity',
    );
  }

  /** R0 artifacts have no Gateway equivalent; get_detail returns whole content. */
  async fetchArtifact(input: FetchArtifactInput, options?: CallOptions): Promise<never> {
    void input;
    void options;
    throw new GatewayError(
      'unsupported_capability',
      'The Gateway wire has no chunked artifact API; use getDetail for verified content',
    );
  }

  /** Core does not expose cancellation over the Gateway; intent stays local. */
  async cancel(input: { requestId: string; reason?: string }, options?: CallOptions): Promise<CancelAck> {
    void input;
    void options;
    throw new GatewayError(
      'unsupported_capability',
      'The Gateway wire has no cancel method; cancellation intent remains local',
    );
  }

  /** Low-level escape hatch used by diagnostics and tests. */
  async request(op: string, body: Record<string, JsonValue>, options?: CallOptions): Promise<JsonValue> {
    return await this.#invoke(op, body, toGatewayOptions(options));
  }

  // ------------------------------------------------------------- internals

  async #performConnect(options: GatewayCallOptions | undefined): Promise<GatewaySessionInfo> {
    this.#state = 'connecting';
    const timeoutMs = this.#options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const attach = this.#options.attach;
    const onLost = (error: GatewayError): void => this.#onLinkLost(endpoint, error);
    const endpoint = attach === undefined ? new OwnedExchange(this.#options, onLost) : new AttachedExchange(attach, onLost);
    this.#endpoint = endpoint;
    const base = this.#options.capabilities ?? GATEWAY_CAPABILITIES;
    const required = this.#options.remoteDshSessions && !this.#options.hostSessionR2
      ? [...new Set([...base, GATEWAY_CAPABILITY_HOST_SESSION, HOST_NATIVE_SESSION])] : base;
    // host_session_v1 is offered as an optional name only: a peer that omits it
    // keeps the link and simply has no host sessions (wiring doc section 2).
    const optional = this.#options.hostSessionR2
      ? [GATEWAY_CAPABILITY_HOST_SESSION, HOST_ATTACHMENTS, HOST_NATIVE_SESSION, 'host_session_v1_r2'].filter(name => !required.includes(name))
      : this.#options.hostSessions
      ? [GATEWAY_CAPABILITY_HOST_SESSION, HOST_ATTACHMENTS].filter(name => !required.includes(name)) : [];
    try {
      if (attach?.identity?.length === 0) {
        throw new GatewayError('ingress_rejected', 'attach.identity must be a non-empty identity');
      }
      if (endpoint instanceof OwnedExchange) await endpoint.start(timeoutMs, options?.signal);
      if (this.#options.remoteDshSessions && this.#options.identity !== undefined
          && endpoint.identity !== undefined && endpoint.identity !== this.#options.identity) {
        throw new GatewayError('invalid_request', 'The Gateway requester identity does not match the configured identity');
      }
      const helloText = await endpoint.exchange(encodeHello(required, optional), HELLO_FRAME_LIMIT, {
        timeoutMs,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
      const ack = decodeHelloAck(helloText, required, optional);
      if (this.#endpoint !== endpoint) throw new GatewayError('disconnected', 'Gateway link was closed during Hello');
      const session: GatewaySessionInfo = {
        revision: ack.revision,
        capabilities: ack.capabilities,
        identity: endpoint.identity ?? this.#options.identity,
        address: endpoint.address,
      };
      this.#session = session;
      this.#state = 'ready';
      this.#diagnose(
        'link ready (revision=' + ack.revision + ', capabilities=' + ack.capabilities.join(',') + ')',
      );
      return session;
    } catch (error) {
      if (this.#endpoint === endpoint) {
        this.#endpoint = undefined;
        this.#state = 'disconnected';
        // The attempt never became usable: do not spend the full graceful
        // shutdown budget on a child that never announced readiness.
        await this.#retire(endpoint, undefined, FAILED_CONNECT_SHUTDOWN_MS);
      } else {
        await this.#retiring;
      }
      throw asGatewayError(error);
    }
  }

  async #retire(endpoint: GatewayEndpoint, failure?: GatewayError, graceMs?: number): Promise<void> {
    const disposing = endpoint instanceof OwnedExchange ? endpoint.dispose(failure, graceMs) : endpoint.dispose();
    this.#retiring = disposing;
    try {
      await disposing;
    } finally {
      if (this.#retiring === disposing) this.#retiring = undefined;
    }
  }

  #onLinkLost(endpoint: GatewayEndpoint, error: GatewayError): void {
    this.#diagnose('link lost: ' + error.message);
    if (this.#endpoint !== endpoint) return;
    this.#state = 'disconnected';
    this.#session = undefined;
    this.#pullSlots.clear();
    if (endpoint instanceof OwnedExchange) {
      this.#endpoint = undefined;
      void this.#retire(endpoint, error);
    }
  }

  async #invoke(
    method: string,
    fields: Record<string, JsonValue>,
    options: GatewayCallOptions | undefined,
    limit = REPLY_FRAME_LIMIT,
    submissionScope?: string,
  ): Promise<JsonValue> {
    submissionScope ??= options?.submissionScope;
    if (this.#closed) throw new GatewayError('closed', 'Gateway transport is closed');
    const max = this.#options.maxPendingCalls ?? MAX_RPC_IN_FLIGHT;
    if (this.#inFlight >= max) {
      throw new GatewayError('backpressure', 'Gateway link already carries ' + String(max) + ' calls');
    }
    // The slot is reserved before the first await so the bound is strict even
    // when several callers start in the same tick.
    this.#inFlight += 1;
    try {
      const session = options?.linkedSession ?? await this.connect(options);
      if (options?.linkedSession && session !== this.#session) {
        throw new GatewayError('disconnected', 'Gateway link changed during a read', { method });
      }
      if (!session.capabilities.includes(GATEWAY_CAPABILITY_NATIVE_API)) {
        throw new GatewayError('unsupported_capability', 'The negotiated link does not offer native_api', {
          method,
        });
      }
      if (method === 'host_exchange' && !session.capabilities.includes('host_session_v1_r2')) {
        throw new GatewayError('unsupported_capability', 'Session revision 2 was not negotiated', { method });
      }
      if ((method === 'host_read' || method === 'host_admit') && !session.capabilities.includes(HOST_NATIVE_SESSION)) {
        throw new GatewayError('unsupported_capability', 'Peer native host session integration unavailable', { method });
      }
      if ((method === 'host_attachment_chunk' || method === 'host_submit_attached') && !session.capabilities.includes(HOST_ATTACHMENTS)) {
        throw new GatewayError('unsupported_capability', 'Peer Gateway does not support Pi attachments', { method });
      }
      if (method.startsWith('host_') && !session.capabilities.includes(GATEWAY_CAPABILITY_HOST_SESSION)) {
        throw new GatewayError('unsupported_capability', 'The negotiated link does not offer host_session_v1', {
          method,
        });
      }
      if (
        (method === 'events_after' || method === 'ack_cursor') &&
        !session.capabilities.includes(GATEWAY_CAPABILITY_SESSION_PULL)
      ) {
        throw new GatewayError('unsupported_capability', 'The negotiated link does not offer session_pull', {
          method,
        });
      }
      const endpoint = this.#endpoint;
      if (!endpoint || (submissionScope !== undefined && this.#session !== session)) {
        throw new GatewayError('disconnected', 'Gateway link is not connected', { method });
      }
      if (submissionScope !== undefined && submissionScope !== dshSubmissionScope(session)) {
        throw new GatewayError('invalid_request', 'The Gateway identities for this submission have changed', { method });
      }
      const timeoutMs = options?.timeoutMs ?? this.#options.requestTimeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
      const reply = await endpoint.exchange(encodeRequest(method, fields), limit, {
        timeoutMs,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
      return decodeReply(reply, method);
    } catch (error) {
      throw asGatewayError(error, method);
    } finally {
      this.#inFlight -= 1;
    }
  }

  #diagnose(line: string): void {
    this.#diagnostics.push(line);
    if (this.#diagnostics.length > 200) this.#diagnostics.shift();
    this.#options.onDiagnostic?.(line);
  }
}

function toGatewayOptions(options: CallOptions | undefined): GatewayCallOptions | undefined {
  if (options === undefined) return undefined;
  return {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
}

/**
 * Project one lookup record onto the canonical R0 receipt grammar.
 *
 * Cancelled and failed turns have no process exit status on the Gateway wire,
 * so they project onto the canonical cancellation and failure codes the
 * receipt vectors already define. Anything unrecognized stays outcome_unknown
 * rather than being guessed into success.
 */
export function receiptForLookup(result: LookupResult): Receipt {
  if (result.kind === 'not_found') return { state: 'not_found' };
  const record = result.record ?? {};
  const taskId = record.task_id;
  if (typeof taskId !== 'string') {
    throw new GatewayError('protocol_error', 'Lookup record carries no task identity', { method: 'lookup' });
  }
  const exitCode = record.exit_code;
  if (isInteger(exitCode, -2147483648, 2147483647)) {
    return { state: 'exited', taskId, exitCode };
  }
  const state = String(record.state ?? record.outcome ?? '');
  switch (state) {
    case 'running':
    case 'queued':
      return { state: 'running', taskId };
    case 'completed':
      return { state: 'exited', taskId, exitCode: 0 };
    case 'failed':
    case 'dispatch_denied':
      return { state: 'exited', taskId, exitCode: 1 };
    case 'cancelled':
      return { state: 'exited', taskId, exitCode: 125 };
    default:
      return { state: 'outcome_unknown', taskId };
  }
}

/**
 * Create an R1 Gateway transport.
 *
 * @param options - owned command or attached endpoint, bounds, and diagnostics.
 */
export function createGatewayTransport(options: GatewayTransportOptions): GatewayTransport {
  return new GatewayTransport(options);
}

export { GatewayError, isGatewayError };
