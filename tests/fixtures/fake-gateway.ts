/**
 * Scripted Gateway + Core for transport contract tests.
 *
 * The same script plays three roles:
 *
 * 1. An in-process Core, so a test can assert exactly what the transport put
 *    on the wire and when.
 * 2. An attached endpoint (attach.open returns a fresh stream per RPC), which
 *    models a Gateway somebody else owns.
 * 3. A headless stdio bridge when executed directly, which models an owned
 *    Gateway process: it announces a length-prefixed readiness object and
 *    answers length-prefixed frames on stdin/stdout.
 *
 * Knobs cover the failures the contract has to survive: dropped acks, held
 * lookups, injected wire errors, silent streams, and a process that dies with
 * a call in flight.
 */
import { PassThrough, Writable } from 'node:stream';
import {
  REPLY_FRAME_LIMIT,
  REQUEST_FRAME_LIMIT,
  FrameDecoder,
  decodeGatewayFrame,
  encodeGatewayFrame,
  type EventBatch,
  type SessionLogEntry,
  type SnapshotTask,
} from '../../src/gateway-wire.js';
import type { GatewayAttach } from '../../src/gateway-transport.js';

export const FAKE_IDENTITY = 'ab'.repeat(32);
export const FAKE_SESSION_ID = '00000000-0000-4000-8000-000000000010';
export const FAKE_TASK_ID = '00000000-0000-4000-8000-000000000011';
export const FAKE_ATTEMPT_ID = '00000000-0000-4000-8000-000000000012';
export const FAKE_DETAIL_REF = 'detail-1';
export const FAKE_DETAIL_CONTENT = 'hello';
/** sha256 of the string hello, the same pin the P2C replica fixture uses. */
export const FAKE_DETAIL_SHA256 = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';

/** One logged native call, for assertions. */
export interface RecordedCall {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

/** Injected wire failure. */
export interface FakeFailure {
  readonly method: string;
  readonly code: string;
  readonly message?: string;
}

/** Scripted Core behavior. */
export interface FakeCoreOptions {
  readonly identity?: string;
  readonly sessionId?: string;
  readonly detailContent?: string;
  /** Reply with this error once per queued entry. */
  readonly failures?: readonly FakeFailure[];
  /** Delay in milliseconds applied to every matching method. */
  readonly delayMs?: Partial<Record<string, number>>;
  /** Make the next ack_cursor reply fail with disconnected. */
  readonly dropNextAck?: boolean;
  /** Hold every lookup until the returned release function runs. */
  readonly holdLookup?: boolean;
  /** End the reply stream without a frame for the next matching method. */
  readonly silentStreams?: ReadonlySet<string>;
  /** Entries per snapshot page; the freeze caps one page at 256. */
  readonly snapshotPageEntries?: number;
}

interface SessionState {
  session: Record<string, unknown>;
  log: SessionLogEntry[];
  tasks: readonly SnapshotTask[];
  ackedCursor: number;
  /** Cursor of a nonempty batch the requester has not acknowledged yet. */
  heldCursor: number | undefined;
  ackedAcks: number[];
}

/** Scripted Core: idempotent records, one log per session, advisory acks. */
export class FakeCore {
  readonly identity: string;
  readonly sessionId: string;
  readonly calls: RecordedCall[] = [];
  readonly sessions = new Map<string, SessionState>();
  readonly records = new Map<string, { kind: string; record: Record<string, unknown> }>();
  readonly #failures: FakeFailure[];
  readonly #delays: Partial<Record<string, number>>;
  readonly #silent: Set<string>;
  readonly #dropped: Set<string> = new Set<string>();
  /** True when the request just handled should fail its stream. */
  droppedStream = false;
  #dropAck: boolean;
  #releaseLookup: (() => void) | undefined;
  #lookupGate: Promise<void> | undefined;
  #taskSequence = 0;
  readonly #snapshotPageEntries: number;
  acks = 0;
  detached = 0;
  connections = 0;
  detailContent: string;

  constructor(options: FakeCoreOptions = {}) {
    this.identity = options.identity ?? FAKE_IDENTITY;
    this.sessionId = options.sessionId ?? FAKE_SESSION_ID;
    this.#failures = [...(options.failures ?? [])];
    this.#delays = options.delayMs ?? {};
    this.#silent = new Set(options.silentStreams ?? []);
    this.#dropAck = options.dropNextAck ?? false;
    this.detailContent = options.detailContent ?? FAKE_DETAIL_CONTENT;
    this.#snapshotPageEntries = Math.max(1, options.snapshotPageEntries ?? 256);
    if (options.holdLookup === true) {
      this.#lookupGate = new Promise<void>((resolve) => {
        this.#releaseLookup = resolve;
      });
    }
  }

  /** Let a held lookup finish. */
  releaseLookup(): void {
    const release = this.#releaseLookup;
    this.#releaseLookup = undefined;
    this.#lookupGate = undefined;
    release?.();
  }

  /** Fail the next ack_cursor reply, as a lost ack does. */
  dropNextAck(): void {
    this.#dropAck = true;
  }

  /** Queue one wire failure. */
  fail(method: string, code: string, message?: string): void {
    this.#failures.push({ method, code, ...(message === undefined ? {} : { message }) });
  }

  /** Methods whose reply stream should end without a frame. */
  silent(method: string): void {
    this.#silent.add(method);
  }

  /** Methods whose next reply should fail the stream, as a dropped link does. */
  dropNext(method: string): void {
    this.#dropped.add(method);
  }

  /** Seed a session with a log, as a Core that already ran a turn looks. */
  seedSession(log: readonly SessionLogEntry[]): void {
    const state: SessionState = {
      session: {
        schema: 'roverire.session.v1',
        session_id: this.sessionId,
        owner: 'requester-1',
        workspace_id: 'fixture',
        profile_digest: 'a'.repeat(64),
        created_at: 1700000000,
        busy: false,
      },
      log: [...log],
      tasks: [],
      ackedCursor: 0,
      heldCursor: undefined,
      ackedAcks: [],
    };
    this.sessions.set(this.sessionId, state);
  }

  /** Next Core task identity. */
  nextTaskId(): string {
    this.#taskSequence += 1;
    return '00000000-0000-4000-8000-' + String(this.#taskSequence).padStart(12, '0');
  }

  /**
   * Answer one request frame.
   *
   * @returns reply frame text, or null when the stream should end silently.
   */
  async handle(text: string): Promise<string | null> {
    const request = JSON.parse(text) as Record<string, unknown>;
    // A Hello carries no method field: revision plus the capability lists are
    // the only markers the wire gives it.
    const method =
      typeof request.method === 'string'
        ? request.method
        : typeof request.revision === 'string'
          ? 'hello'
          : '';
    this.calls.push({ method, body: request });
    const delay = this.#delays[method];
    if (delay !== undefined) await new Promise((resolve) => setTimeout(resolve, delay));
    if (method === 'lookup' && this.#lookupGate !== undefined) await this.#lookupGate;
    if (this.#silent.has(method)) {
      this.#silent.delete(method);
      return null;
    }
    if (this.#dropped.delete(method)) {
      this.droppedStream = true;
      return null;
    }
    const failure = this.#failures.findIndex((entry) => entry.method === method);
    if (failure >= 0) {
      const entry = this.#failures.splice(failure, 1)[0]!;
      return encodeError(entry.code, entry.message ?? 'injected ' + entry.code);
    }
    return this.#dispatch(method, request);
  }

  #dispatch(method: string, request: Record<string, unknown>): string {
    switch (method) {
      case 'hello':
        return this.#hello(request);
      case 'create_session':
        return this.#createSession(request);
      case 'submit_turn':
        return this.#submitTurn(request);
      case 'events_after':
        return this.#eventsAfter(request);
      case 'ack_cursor':
        return this.#ackCursor(request);
      case 'get_session_snapshot':
        return this.#snapshot(request);
      case 'get_detail':
        return this.#detail(request);
      case 'lookup':
        return this.#lookup(request);
      default:
        return encodeError('invalid_request', "unknown method '" + method + "'");
    }
  }

  #hello(request: Record<string, unknown>): string {
    this.connections += 1;
    const required = Array.isArray(request.required) ? request.required : [];
    const supported = ['native_api', 'session_pull'];
    for (const name of required) {
      if (typeof name === 'string' && !supported.includes(name)) {
        return JSON.stringify({ status: 'error', body: { code: 'unsupported_capability', message: name } });
      }
    }
    const accepted = supported.filter((name) => required.includes(name));
    return JSON.stringify({ status: 'ok', body: accepted });
  }

  #createSession(request: Record<string, unknown>): string {
    const requestId = String(request.request_id);
    const existing = this.records.get(requestId);
    if (existing !== undefined) {
      if (existing.record.profile_json !== request.profile_json) {
        return encodeError('conflict', 'profile_json differs from the original request');
      }
      return ok('create_session', existing.record.session);
    }
    const session = {
      schema: 'roverire.session.v1',
      session_id: this.sessionId,
      owner: 'requester-1',
      workspace_id: String(request.workspace_id),
      profile_digest: 'b'.repeat(64),
      created_at: 1700000000,
      busy: false,
    };
    this.records.set(requestId, { kind: 'session_created', record: { session, profile_json: request.profile_json } });
    if (!this.sessions.has(this.sessionId)) {
      this.sessions.set(this.sessionId, {
        session,
        log: [],
        tasks: [],
        ackedCursor: 0,
        heldCursor: undefined,
        ackedAcks: [],
      });
    }
    return ok('create_session', session);
  }

  #submitTurn(request: Record<string, unknown>): string {
    const requestId = String(request.request_id);
    const existing = this.records.get(requestId);
    if (existing !== undefined) return ok('submit_turn', existing.record);
    const state = this.#session(String(request.session_id));
    const taskId = this.nextTaskId();
    const attemptId = this.nextTaskId();
    const cursor = state.log.length + 1;
    state.log.push({
      schema: 'roverire.session-event.v1',
      session_id: this.sessionId,
      session_cursor: cursor,
      event_kind: 'user_input',
      occurred_at: 1700000000 + cursor,
      task_id: taskId,
      attempt_id: attemptId,
      payload: { text: String(request.prompt) },
    });
    state.tasks = [
      ...state.tasks,
      {
        task_id: taskId,
        state: 'running',
        attempts: [{ attempt_id: attemptId, outcome: 'running', resumes_attempt_id: null }],
      },
    ];
    const outcome = { task_id: taskId, attempt_id: attemptId, state: 'running' };
    this.records.set(requestId, { kind: 'task', record: { ...outcome, schema: 'roverire.agent-receipt.v1', session_id: this.sessionId, request_id: requestId } });
    return ok('submit_turn', outcome);
  }

  #eventsAfter(request: Record<string, unknown>): string {
    const sessionId = String(request.session_id);
    const state = this.sessions.get(sessionId);
    if (state === undefined) return encodeError('not_found', 'unknown session');
    const saved = Number(request.saved_cursor ?? 0);
    const requested = Number(request.max_entries ?? 256);
    const max = Math.min(256, Math.max(1, requested));
    if (state.heldCursor !== undefined) {
      return encodeError('backpressure', 'the subscription still holds an unacknowledged batch');
    }
    if (saved > state.log.length) {
      return encodeError('stale_cursor', 'cursor is ahead of the watermark');
    }
    const batch: EventBatch = {
      entries: state.log.filter((entry) => entry.session_cursor > saved).slice(0, max),
      latestCursor: state.log.length,
    };
    if (batch.entries.length > 0) state.heldCursor = batch.entries.at(-1)!.session_cursor;
    return ok('events_after', { entries: batch.entries, latest_cursor: batch.latestCursor });
  }

  #ackCursor(request: Record<string, unknown>): string {
    const sessionId = String(request.session_id);
    const state = this.sessions.get(sessionId);
    if (state === undefined) return encodeError('not_found', 'unknown session');
    if (this.#dropAck) {
      this.#dropAck = false;
      state.ackedAcks.push(Number(request.cursor));
      return encodeError('disconnected', 'ack was lost');
    }
    this.acks += 1;
    state.ackedCursor = Number(request.cursor);
    state.ackedAcks.push(state.ackedCursor);
    state.heldCursor = undefined;
    return JSON.stringify({ status: 'ok', body: { method: 'ack_cursor' } });
  }

  #snapshot(request: Record<string, unknown>): string {
    const sessionId = String(request.session_id);
    const state = this.sessions.get(sessionId);
    if (state === undefined) return encodeError('not_found', 'unknown session');
    const after = Number(request.after_cursor ?? 0);
    const requested = Number(request.max_entries ?? 256);
    const max = Math.min(256, Math.max(1, requested));
    if (after > state.log.length) return encodeError('stale_cursor', 'cursor is ahead of the watermark');
    const pageSize = Math.min(max, this.#snapshotPageEntries);
    const log = state.log.filter((entry) => entry.session_cursor > after).slice(0, pageSize);
    const nextCursor = log.at(-1)?.session_cursor ?? after;
    const snapshotCursor = state.log.length;
    return ok('get_session_snapshot', {
      session: state.session,
      tasks: state.tasks,
      log,
      next_cursor: nextCursor,
      snapshot_cursor: snapshotCursor,
      has_more: nextCursor < snapshotCursor,
    });
  }

  #detail(request: Record<string, unknown>): string {
    const ref = String(request.detail_ref);
    if (ref !== FAKE_DETAIL_REF) return encodeError('not_found', 'unknown detail reference');
    return ok('get_detail', this.detailContent);
  }

  #lookup(request: Record<string, unknown>): string {
    const requestId = String(request.request_id);
    const found = this.records.get(requestId);
    if (found === undefined) return ok('lookup', { kind: 'not_found' });
    if (found.kind === 'session_created') {
      return ok('lookup', { kind: 'session_created', record: found.record.session });
    }
    const state = this.sessions.get(this.sessionId);
    const task = state?.tasks.find((entry) => entry.task_id === found.record.task_id);
    return ok('lookup', {
      kind: 'task',
      record: { ...found.record, state: task?.state ?? found.record.state },
    });
  }

  #session(sessionId: string): SessionState {
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const created: SessionState = {
      session: {
        schema: 'roverire.session.v1',
        session_id: sessionId,
        owner: 'requester-1',
        workspace_id: 'fixture',
        profile_digest: 'a'.repeat(64),
        created_at: 1700000000,
        busy: false,
      },
      log: [],
      tasks: [],
      ackedCursor: 0,
      heldCursor: undefined,
      ackedAcks: [],
    };
    this.sessions.set(sessionId, created);
    return created;
  }
}

class FakeWireError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function ok(method: string, data: unknown): string {
  return JSON.stringify({ status: 'ok', body: { method, data } });
}

function encodeError(code: string, message: string): string {
  return JSON.stringify({ status: 'error', body: { code, message } });
}

/**
 * Attached endpoint over an in-process Core.
 *
 * Each open() returns a fresh pair: the transport writes one frame into the
 * stream and reads the single reply the Core writes back.
 */
export function createAttachedGateway(core: FakeCore): GatewayAttach {
  return {
    identity: core.identity,
    open: async () => {
      const readable = new PassThrough();
      const chunks: Buffer[] = [];
      const writable = new Writable({
        write(chunk: Buffer, _encoding, callback): void {
          chunks.push(Buffer.from(chunk));
          callback();
        },
        final(callback): void {
          void (async () => {
            try {
              const text = decodeGatewayFrame(Buffer.concat(chunks), REQUEST_FRAME_LIMIT);
              const reply = await core.handle(text);
              if (reply !== null) {
                readable.end(Buffer.from(encodeGatewayFrame(reply, REPLY_FRAME_LIMIT)));
              } else if (core.droppedStream) {
                core.droppedStream = false;
                readable.destroy(new Error('link dropped'));
              } else {
                readable.destroy();
              }
            } catch (error) {
              readable.destroy(error instanceof Error ? error : new Error(String(error)));
            }
            callback();
          })();
        },
      });
      return { readable, writable };
    },
    dispose: async () => {
      core.detached += 1;
    },
  };
}

/** True when this module is the process entry point (owned stdio bridge). */
function isMain(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && entry.endsWith('fake-gateway.js');
}

/**
 * Owned-mode bridge: announce readiness, then answer frames from stdin.
 *
 * Readiness is the length-prefixed address object the P2B contract requires of
 * an owned Gateway.
 */
function runBridge(): void {
  const lookupDelay = Number(process.env.FAKE_GATEWAY_LOOKUP_DELAY_MS ?? '0');
  const core = new FakeCore(lookupDelay > 0 ? { delayMs: { lookup: lookupDelay } } : {});
  const decoder = new FrameDecoder(REQUEST_FRAME_LIMIT);
  const readiness = JSON.stringify({
    address: process.env.FAKE_GATEWAY_ENDPOINT ?? 'fake://gateway/' + String(process.pid),
    identity: process.env.FAKE_GATEWAY_REQUESTER,
  });
  process.stdout.write(Buffer.from(encodeGatewayFrame(readiness, REPLY_FRAME_LIMIT)));
  process.stdin.on('data', (chunk: Buffer) => {
    for (const text of decoder.push(chunk)) {
      void core.handle(text).then((reply) => {
        if (reply !== null) process.stdout.write(Buffer.from(encodeGatewayFrame(reply, REPLY_FRAME_LIMIT)));
      });
    }
  });
  process.stdin.on('end', () => {
    process.exit(0);
  });
}

if (isMain()) runBridge();
