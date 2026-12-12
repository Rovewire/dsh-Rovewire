/**
 * R1 Gateway wire: framing, envelopes, typed failures, and payload validation.
 *
 * This module is the only place that knows how a Gateway frame is laid out.
 * The P2B contract (docs/design/r1-a-gateway-wire.md) fixes four things and
 * this file mirrors them exactly:
 *
 * 1. Framing. One direction of one stream carries a 4-byte unsigned big-endian
 *    JSON byte length, one UTF-8 JSON object, and FIN. The length excludes
 *    itself, the sender authorizes only after a complete frame arrives, and
 *    extra bytes are rejected.
 * 2. Negotiation. The dialer offers an object with revision, required and
 *    optional names; the acceptor answers with the accepted names in offer
 *    order. Unknown required names fail the link with unsupported_capability.
 * 3. Native API envelope. Success is {status:"ok",body:{method,data}}; failure
 *    is {status:"error",body:{code,message}}. ack_cursor carries only method.
 * 4. Bounds. Hello and negotiation replies are capped at 16 KiB, RPC requests
 *    at 64 KiB and RPC replies at 8 MiB.
 *
 * Every value that crosses the wire is untrusted: replies are shape-checked
 * here so a malformed or oversized answer can never reach the replica as
 * plausible state.
 *
 * @module
 */

import { isInteger, isNonEmptyString, isRecord, isStringArray, type JsonValue } from './json.js';

/** ALPN both endpoints negotiate before the Hello. */
export const GATEWAY_ALPN = 'rovewire/gateway/1';
/** Protocol name reported to plugin callers for this wire generation. */
export const GATEWAY_PROTOCOL = 'rovewire.gateway';
/** Wire revisions this build understands. */
export const GATEWAY_PROTOCOL_VERSIONS: readonly number[] = [1];
/** Capability every RPC requires. */
export const GATEWAY_CAPABILITY_NATIVE_API = 'native_api';
/** Capability event pulls and acknowledgements additionally require. */
export const GATEWAY_CAPABILITY_SESSION_PULL = 'session_pull';
/**
 * Optional name that gates the native host-session operations (dsh2pi).
 *
 * It rides the existing revision-1 optional list and is never required: a peer
 * that omits it simply does not expose host sessions, and the requester must
 * report "host sessions unavailable" rather than an empty catalog. See
 * docs/design/dsh2pi-host-session-wiring.md sections 2 and 3.
 */
export const GATEWAY_CAPABILITY_HOST_SESSION = 'host_session_v1';
/** Capability names this build requires of a Gateway link. */
export const GATEWAY_CAPABILITIES: readonly string[] = [
  GATEWAY_CAPABILITY_NATIVE_API,
  GATEWAY_CAPABILITY_SESSION_PULL,
];
/** Optional capabilities this build can offer when the requester enables them. */
export const GATEWAY_OPTIONAL_CAPABILITIES: readonly string[] = [GATEWAY_CAPABILITY_HOST_SESSION];

/** Hello and negotiation reply frame cap (bytes). */
export const HELLO_FRAME_LIMIT = 16 * 1024;
/** RPC request frame cap (bytes). */
export const REQUEST_FRAME_LIMIT = 64 * 1024;
/** RPC reply frame cap (bytes). */
export const REPLY_FRAME_LIMIT = 8 * 1024 * 1024;
/** Length-prefix width: 4-byte unsigned big-endian. */
export const LENGTH_PREFIX_BYTES = 4;

/** Server-side clamp for one event pull. */
export const MAX_BATCH_ENTRIES = 256;
/** Smallest useful event pull. */
export const MIN_BATCH_ENTRIES = 1;
/** Nonempty outstanding subscriptions one link may hold. */
export const MAX_OUTSTANDING_PULLS = 16;
/** Simultaneous RPCs one link may carry in each direction. */
export const MAX_RPC_IN_FLIGHT = 8;

/**
 * Schema strings of the P2C replica contract.
 *
 * They are reproduced verbatim, including the 'roverire' spelling, because the
 * replica fixtures are the conformance source and the Gateway forwards Core
 * values unchanged. The snapshot reply has no schema tag of its own; only the
 * Session record inside it carries one.
 */
export const SESSION_SCHEMA = 'roverire.session.v1';
export const SESSION_EVENT_SCHEMA = 'roverire.session-event.v1';

/**
 * Failure classes a Gateway call can surface.
 *
 * The first nine are the classes this phase requires to stay distinguishable:
 * disconnected, timeout, authentication, grant_denied, stale_cursor,
 * unsupported_capability, gateway_unavailable, revoked, ingress_rejected.
 * The rest are wire-level bounds (backpressure, payload_too_large,
 * invalid_request), Core's own outcomes (not_found, conflict,
 * execution_failed), and local verdicts (integrity_error, protocol_error,
 * closed, aborted, busy, remote_error).
 *
 * Two of them exist only locally. revoked is a wire code of its own, kept
 * distinct from grant_denied on purpose: a client must be able to tell "never
 * allowed" from "withdrawn after the fact". ingress_rejected is never sent to
 * a peer: Core and the Gateway map a rejected ingress identity to
 * execution_failed, so this code only marks a request this client refused
 * before it reached the wire.
 */
export type GatewayErrorCode =
  | 'disconnected'
  | 'timeout'
  | 'authentication'
  | 'grant_denied'
  | 'stale_cursor'
  | 'unsupported_capability'
  | 'gateway_unavailable'
  | 'revoked'
  | 'ingress_rejected'
  | 'backpressure'
  | 'payload_too_large'
  | 'invalid_request'
  | 'not_found'
  | 'conflict'
  | 'execution_failed'
  | 'session_busy'
  | 'outcome_unknown'
  | 'integrity_error'
  | 'protocol_error'
  | 'closed'
  | 'aborted'
  | 'busy'
  | 'remote_error';

/** Codes whose failure means the same request may be retried unchanged. */
const RETRIABLE: ReadonlySet<string> = new Set<string>([
  'disconnected',
  'timeout',
  'gateway_unavailable',
  'backpressure',
]);

/**
 * Wire codes a peer may report that this build maps onto a local class.
 *
 * This list is the freeze's section 8 table. ingress_rejected is deliberately
 * absent: it is a local verdict, and a peer reports a rejected ingress
 * identity as execution_failed.
 */
const KNOWN_REMOTE_CODES: ReadonlySet<string> = new Set<GatewayErrorCode>([
  'disconnected',
  'timeout',
  'authentication',
  'grant_denied',
  'stale_cursor',
  'unsupported_capability',
  'gateway_unavailable',
  'revoked',
  'backpressure',
  'payload_too_large',
  'invalid_request',
  'not_found',
  'conflict',
  'execution_failed',
  'session_busy',
  'outcome_unknown',
]);

/** Raised for every Gateway failure; 'code' is the branch key callers use. */
export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  /** True when the same request may be retried without changing its identity. */
  readonly retriable: boolean;
  /** Code the peer reported verbatim, when the failure came from the wire. */
  readonly remoteCode: string | undefined;
  /** Native API method the failure belongs to, when it belongs to one. */
  readonly method: string | undefined;

  constructor(
    code: GatewayErrorCode,
    message: string,
    options: { remoteCode?: string; method?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'GatewayError';
    this.code = code;
    this.retriable = RETRIABLE.has(code);
    this.remoteCode = options.remoteCode;
    this.method = options.method;
  }
}

/** True for a GatewayError. */
export function isGatewayError(value: unknown): value is GatewayError {
  return value instanceof GatewayError;
}

/**
 * Normalize anything thrown below the transport into a GatewayError.
 *
 * Unknown failures become protocol_error rather than escaping as a bare Error,
 * so a caller's error switch never falls through to "no code".
 */
export function asGatewayError(error: unknown, method?: string): GatewayError {
  if (error instanceof GatewayError) return error;
  return new GatewayError('protocol_error', error instanceof Error ? error.message : String(error), {
    ...(method === undefined ? {} : { method }),
    cause: error,
  });
}

/**
 * Map one wire error object onto a typed failure.
 *
 * Unknown peer codes keep their original spelling in remoteCode and surface as
 * remote_error, so a newer Gateway can add codes without this client silently
 * misreading them as something it understands.
 */
export function mapWireError(value: unknown, method?: string): GatewayError {
  if (!isRecord(value)) {
    return new GatewayError('protocol_error', 'Gateway error body must be a JSON object', {
      ...(method === undefined ? {} : { method }),
    });
  }
  const code = value.code;
  const message = value.message;
  if (!isNonEmptyString(code)) {
    return new GatewayError('protocol_error', 'Gateway error body must carry a non-empty code', {
      ...(method === undefined ? {} : { method }),
    });
  }
  const text = typeof message === 'string' && message.length > 0 ? message : 'Gateway reported ' + code;
  const mapped = KNOWN_REMOTE_CODES.has(code) ? (code as GatewayErrorCode) : 'remote_error';
  return new GatewayError(mapped, text, { remoteCode: code, ...(method === undefined ? {} : { method }) });
}

/** A frame larger than its declared limit. */
export function payloadTooLarge(limit: number, actual: number): GatewayError {
  return new GatewayError(
    'payload_too_large',
    'Gateway frame of ' + actual + ' bytes exceeds the ' + limit + '-byte limit',
  );
}

/**
 * Encode one frame payload as length-prefixed bytes.
 *
 * @param text - UTF-8 JSON text of the frame object.
 * @param limit - maximum body size in bytes.
 * @throws {GatewayError} payload_too_large when the body exceeds the limit.
 */
export function encodeGatewayFrame(text: string, limit: number): Uint8Array {
  const body = Buffer.from(text, 'utf8');
  if (body.length > limit) throw payloadTooLarge(limit, body.length);
  const frame = Buffer.allocUnsafe(LENGTH_PREFIX_BYTES + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, LENGTH_PREFIX_BYTES);
  return frame;
}

/**
 * Decode one length-prefixed frame body.
 *
 * @param bytes - exactly one complete frame, prefix included.
 * @param limit - maximum accepted body size in bytes.
 * @throws {GatewayError} invalid_request when the prefix and buffer disagree,
 *   and payload_too_large when the declared body exceeds the limit.
 */
export function decodeGatewayFrame(bytes: Uint8Array, limit: number): string {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length < LENGTH_PREFIX_BYTES) {
    throw new GatewayError('invalid_request', 'Gateway frame is missing its length prefix');
  }
  const declared = buffer.readUInt32BE(0);
  if (declared > limit) throw payloadTooLarge(limit, declared);
  if (buffer.length !== LENGTH_PREFIX_BYTES + declared) {
    throw new GatewayError(
      'invalid_request',
      'Gateway frame declared ' + declared + ' bytes but carried ' + (buffer.length - LENGTH_PREFIX_BYTES),
    );
  }
  return buffer.subarray(LENGTH_PREFIX_BYTES).toString('utf8');
}

/**
 * Incremental reader for a single-frame stream direction.
 *
 * A stream carries exactly one frame followed by FIN. Feeding a second frame,
 * or finishing with a partial frame, is a protocol violation rather than a
 * recoverable condition: the only correct reaction is to fail the stream.
 */
export class FrameReader {
  #buffer: Buffer = Buffer.alloc(0);
  #limit: number;
  #frame: string | undefined;
  #failed: GatewayError | undefined;

  constructor(limit: number) {
    this.#limit = limit;
  }

  /** Bytes buffered so far, including the prefix. */
  get buffered(): number {
    return this.#buffer.length;
  }

  /** True once one frame has been decoded. */
  get complete(): boolean {
    return this.#frame !== undefined;
  }

  /**
   * Feed one chunk.
   *
   * @returns the frame text when this chunk completed it, otherwise undefined.
   * @throws {GatewayError} for oversized, over-long, or duplicate frames.
   */
  push(chunk: Uint8Array): string | undefined {
    if (this.#failed !== undefined) throw this.#failed;
    if (this.#frame !== undefined) {
      const failure = new GatewayError('invalid_request', 'Gateway stream carried more than one frame');
      this.#failed = failure;
      throw failure;
    }
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
    if (this.#buffer.length < LENGTH_PREFIX_BYTES) return undefined;
    const declared = this.#buffer.readUInt32BE(0);
    if (declared > this.#limit) {
      this.#failed = payloadTooLarge(this.#limit, declared);
      throw this.#failed;
    }
    if (this.#buffer.length < LENGTH_PREFIX_BYTES + declared) return undefined;
    if (this.#buffer.length > LENGTH_PREFIX_BYTES + declared) {
      this.#failed = new GatewayError('invalid_request', 'Gateway stream carried bytes past its frame');
      throw this.#failed;
    }
    this.#frame = this.#buffer.subarray(LENGTH_PREFIX_BYTES).toString('utf8');
    return this.#frame;
  }

  /** Signal FIN; fails when the frame never fully arrived. */
  finish(): void {
    if (this.#failed !== undefined) throw this.#failed;
    if (this.#frame === undefined) {
      this.#failed = new GatewayError('invalid_request', 'Gateway stream ended before its frame was complete');
      throw this.#failed;
    }
  }
}

/**
 * Incremental decoder for a stream that carries consecutive frames.
 *
 * Owned stdio bridges multiplex several RPCs over one pipe, so unlike
 * {@link FrameReader} this decoder accepts any number of frames in a chunk and
 * keeps the remainder buffered for the next one.
 */
export class FrameDecoder {
  #buffer: Buffer = Buffer.alloc(0);
  #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  /** Bytes buffered but not yet decoded. */
  get buffered(): number {
    return this.#buffer.length;
  }

  /**
   * Feed one chunk.
   *
   * @returns every frame this chunk completed, in arrival order.
   * @throws {GatewayError} payload_too_large for an oversized declared length.
   */
  push(chunk: Uint8Array): string[] {
    this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
    const frames: string[] = [];
    while (this.#buffer.length >= LENGTH_PREFIX_BYTES) {
      const declared = this.#buffer.readUInt32BE(0);
      if (declared > this.#limit) throw payloadTooLarge(this.#limit, declared);
      if (this.#buffer.length < LENGTH_PREFIX_BYTES + declared) break;
      frames.push(
        this.#buffer.subarray(LENGTH_PREFIX_BYTES, LENGTH_PREFIX_BYTES + declared).toString('utf8'),
      );
      this.#buffer = this.#buffer.subarray(LENGTH_PREFIX_BYTES + declared);
    }
    return frames;
  }

  /** Signal FIN; fails when a partial frame is still buffered. */
  finish(): void {
    if (this.#buffer.length !== 0) {
      throw new GatewayError('invalid_request', 'Gateway stream ended mid-frame');
    }
  }
}

/** Hello offer written by the dialer. */
export interface HelloOffer {
  readonly revision: string;
  readonly required: readonly string[];
  readonly optional: readonly string[];
}

/** Accepted capability set for one link. */
export interface HelloAck {
  readonly revision: string;
  readonly capabilities: readonly string[];
}

/**
 * Build the Hello offer.
 *
 * @param capabilities - names to require; native_api must be among them.
 * @param optional - names offered but not required.
 * @throws {GatewayError} unsupported_capability when the offer omits native_api.
 */
export function encodeHello(
  capabilities: readonly string[] = GATEWAY_CAPABILITIES,
  optional: readonly string[] = [],
): string {
  if (!capabilities.includes(GATEWAY_CAPABILITY_NATIVE_API)) {
    throw new GatewayError('unsupported_capability', 'A Gateway link requires the native_api capability');
  }
  return JSON.stringify({ revision: '1', required: [...capabilities], optional: [...optional] });
}

/**
 * Decode a Hello acceptance.
 *
 * The acceptor answers with the accepted names in offer order; anything the
 * client did not offer is a protocol violation, and a required name the
 * acceptor dropped is unsupported_capability. Optional names may be omitted by
 * the acceptor without failing the link.
 *
 * @param text - accepted frame text.
 * @param required - names this client required.
 * @param optional - names this client offered but did not require.
 * @throws {GatewayError} on rejection, missing required capabilities, or malformed bodies.
 */
export function decodeHelloAck(
  text: string,
  required: readonly string[],
  optional: readonly string[] = [],
): HelloAck {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new GatewayError('invalid_request', 'Hello reply is not JSON: ' + String(error));
  }
  if (!isRecord(parsed)) throw new GatewayError('invalid_request', 'Hello reply must be a JSON object');
  if (parsed.status === 'error') throw mapWireError(parsed.body);
  if (parsed.status !== 'ok') throw new GatewayError('invalid_request', 'Hello reply status must be ok or error');
  const body = parsed.body;
  if (!Array.isArray(body) || !body.every((entry) => typeof entry === 'string' && entry.length > 0)) {
    throw new GatewayError('invalid_request', 'Hello reply body must be an array of names');
  }
  const accepted = body as string[];
  if (new Set(accepted).size !== accepted.length ||
      (accepted.includes('host_session_v1_r2') && !accepted.includes(GATEWAY_CAPABILITY_HOST_SESSION))) {
    throw new GatewayError('protocol_error', 'Inconsistent Gateway selection');
  }
  const offered = new Set<string>([...required, ...optional]);
  for (const name of accepted) {
    if (!offered.has(name)) {
      throw new GatewayError(
        'protocol_error',
        "Gateway accepted capability '" + name + "' that this client never offered",
      );
    }
  }
  for (const name of required) {
    if (!accepted.includes(name)) {
      throw new GatewayError('unsupported_capability', "Gateway rejected required capability '" + name + "'");
    }
  }
  return { revision: String(parsed.revision ?? '1'), capabilities: accepted };
}

/**
 * Decode one Native API reply envelope.
 *
 * Success envelopes must name the method they answer; ack_cursor is the one
 * method whose success body carries no data.
 *
 * @param text - reply frame text.
 * @param method - method this reply is expected to answer.
 * @throws {GatewayError} on a peer error or a malformed envelope.
 */
export function decodeReply(text: string, method: string): JsonValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new GatewayError('invalid_request', 'Gateway reply is not JSON: ' + String(error), { method });
  }
  if (!isRecord(parsed)) {
    throw new GatewayError('invalid_request', 'Gateway reply must be a JSON object', { method });
  }
  if (parsed.status === 'error') throw mapWireError(parsed.body, method);
  if (parsed.status !== 'ok') {
    throw new GatewayError('invalid_request', 'Gateway reply status must be ok or error', { method });
  }
  const body = parsed.body;
  if (!isRecord(body)) {
    throw new GatewayError('invalid_request', 'Gateway reply body must be a JSON object', { method });
  }
  if (body.method !== method) {
    throw new GatewayError(
      'protocol_error',
      "Gateway replied for method '" + String(body.method) + "' while '" + method + "' was requested",
      { method },
    );
  }
  const data = body.data;
  if (data === undefined) {
    if (method === 'ack_cursor') return null;
    throw new GatewayError('invalid_request', "Gateway '" + method + "' reply carried no data", { method });
  }
  return data as JsonValue;
}

/**
 * Build one Native API request object.
 *
 * Request bodies carry no requester field: the Gateway derives the caller from
 * the authenticated link and applies its own authorization.
 */
export function encodeRequest(method: string, fields: Record<string, JsonValue>): string {
  return JSON.stringify({ method, ...fields });
}

/** Canonical session identity: lowercase hex UUID, as Core allocates it. */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Task and attempt identities share the Core UUID shape. */
const ID_PATTERN = SESSION_ID_PATTERN;
/** Detail reference name, per the P2C replica contract. */
const DETAIL_REF_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,255}|sha256\/[0-9a-f]{64})$/;
/** SHA-256 pin as authenticated metadata carries it. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Validation failure raised while reading payloads. */
function invalid(message: string, method?: string): never {
  throw new GatewayError('invalid_request', message, method === undefined ? {} : { method });
}

/** True for a Core session identity. */
export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/** True for a Core task or attempt identity. */
export function isCoreId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** True for a detail reference name. */
export function isDetailRef(value: unknown): value is string {
  return typeof value === 'string' && DETAIL_REF_PATTERN.test(value);
}

/** True for a lowercase-hex SHA-256 digest. */
export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value);
}

/** Assert a Core session identity. */
export function assertSessionId(value: unknown, field = 'session_id', method?: string): asserts value is string {
  if (!isSessionId(value)) invalid("'" + field + "' must be a Core session identity", method);
}

/** Assert a non-negative session cursor. */
export function assertCursor(value: unknown, field = 'cursor', method?: string): asserts value is number {
  if (!isInteger(value, 0, Number.MAX_SAFE_INTEGER)) {
    invalid("'" + field + "' must be a non-negative integer cursor", method);
  }
}

/** Event kinds the replica can project; everything else is unknown. */
export const KNOWN_EVENT_KINDS: readonly string[] = [
  'user_input',
  'attempt_state',
  'task_state',
  'tool_call',
  'agent_output',
  'reasoning_text',
  'step_state',
  'artifact_ref',
  'host.event',
];

/** One Authoritative Session Log entry as the Gateway forwards it. */
export interface SessionLogEntry {
  readonly schema: string;
  readonly session_id: string;
  readonly session_cursor: number;
  readonly event_kind: string;
  readonly occurred_at: number;
  readonly task_id?: string;
  readonly attempt_id?: string;
  readonly step_id?: string;
  readonly payload: JsonValue;
}

/**
 * Validate one log entry and narrow it to SessionLogEntry.
 *
 * host.event is the only envelope whose payload decides whether the entry is
 * optional: a host event marked optional: false is a required capability this
 * build cannot render, so it is rejected instead of silently rendered as an
 * unknown kind.
 *
 * @throws {GatewayError} invalid_request for a malformed entry.
 */
export function parseLogEntry(value: unknown, method?: string): SessionLogEntry {
  if (!isRecord(value)) invalid('Gateway log entry must be a JSON object', method);
  if (value.schema !== SESSION_EVENT_SCHEMA) invalid('Gateway log entry schema is not supported', method);
  assertSessionId(value.session_id, 'session_id', method);
  assertCursor(value.session_cursor, 'session_cursor', method);
  if (value.session_cursor === 0) invalid("'session_cursor' must be positive", method);
  const kind = value.event_kind;
  if (!isNonEmptyString(kind)) invalid("'event_kind' must be a non-empty string", method);
  if (!isInteger(value.occurred_at, 0)) invalid("'occurred_at' must be a non-negative integer", method);
  const payload = value.payload;
  if (payload === undefined) invalid("'payload' is required", method);
  const entry: {
    schema: string;
    session_id: string;
    session_cursor: number;
    event_kind: string;
    occurred_at: number;
    task_id?: string;
    attempt_id?: string;
    step_id?: string;
    payload: JsonValue;
  } = {
    schema: SESSION_EVENT_SCHEMA,
    session_id: value.session_id,
    session_cursor: value.session_cursor,
    event_kind: kind,
    occurred_at: value.occurred_at,
    payload: payload as JsonValue,
  };
  if (value.task_id !== undefined) {
    if (!isCoreId(value.task_id)) invalid("'task_id' must be a Core identity", method);
    entry.task_id = value.task_id;
  }
  if (value.attempt_id !== undefined) {
    if (!isCoreId(value.attempt_id)) invalid("'attempt_id' must be a Core identity", method);
    entry.attempt_id = value.attempt_id;
  }
  if (value.step_id !== undefined) {
    // Steps carry the host adapter's local identifiers. Core allocates UUIDs
    // for Sessions, Tasks and Attempts.
    if (!isNonEmptyString(value.step_id)) invalid("'step_id' must be a non-empty string", method);
    entry.step_id = value.step_id;
  }
  return entry;
}

/** One event pull result. */
export interface EventBatch {
  readonly entries: readonly SessionLogEntry[];
  readonly latestCursor: number;
}

/** Validate one events_after batch. */
export function parseEventBatch(value: unknown, method = 'events_after'): EventBatch {
  if (!isRecord(value)) invalid("Gateway 'events_after' data must be a JSON object", method);
  const entries = value.entries;
  if (!Array.isArray(entries)) invalid("'entries' must be an array", method);
  assertCursor(value.latest_cursor, 'latest_cursor', method);
  return {
    entries: entries.map((entry) => parseLogEntry(entry, method)),
    latestCursor: value.latest_cursor,
  };
}

/** Snapshot attempt view forwarded by Core. */
export interface SnapshotAttempt {
  readonly attempt_id: string;
  readonly outcome: string;
  readonly resumes_attempt_id: string | null;
}

/** Snapshot task view forwarded by Core. */
export interface SnapshotTask {
  readonly task_id: string;
  readonly state: string;
  readonly attempts: readonly SnapshotAttempt[];
}

/**
 * One bounded, resumable page of a Session snapshot.
 *
 * The freeze fixes the reply at exactly six members and removes the separate
 * snapshot schema tag: the Session record keeps its own schema. Paging
 * invariants (section 7) belong to the replica, which is the component that
 * installs pages; this shape check only rejects malformed or oversized pages.
 */
export interface SnapshotPage {
  readonly session: Record<string, JsonValue>;
  readonly tasks: readonly SnapshotTask[];
  readonly log: readonly SessionLogEntry[];
  readonly nextCursor: number;
  readonly snapshotCursor: number;
  readonly hasMore: boolean;
}

/** Request parameters one page must answer. */
export interface SnapshotPageRequest {
  readonly sessionId: string;
  /** Resume position: 0 for a fresh bootstrap. */
  readonly afterCursor: number;
  /** Clamped page size the reply may not exceed. */
  readonly maxEntries: number;
}

/**
 * Decode one get_session_snapshot page.
 *
 * @param value - the reply data.
 * @param request - the request this page answers.
 * @throws {GatewayError} invalid_request for a malformed page,
 *   payload_too_large when the page exceeds the requested page size, and
 *   protocol_error when the page belongs to another Session.
 */
export function parseSnapshotPage(
  value: unknown,
  request: SnapshotPageRequest,
  method = 'get_session_snapshot',
): SnapshotPage {
  if (!isRecord(value)) invalid('Gateway snapshot page must be a JSON object', method);
  const session = value.session;
  if (!isRecord(session)) invalid("'session' must be a JSON object", method);
  if (session.schema !== SESSION_SCHEMA) invalid('Session schema is not supported', method);
  if (!isSessionId(session.session_id)) invalid("'session.session_id' must be a Core identity", method);
  if (session.session_id !== request.sessionId) {
    throw new GatewayError('protocol_error', 'Snapshot page belongs to another session', { method });
  }
  const log = value.log;
  if (!Array.isArray(log)) invalid("'log' must be an array", method);
  const tasks = value.tasks;
  if (!Array.isArray(tasks)) invalid("'tasks' must be an array", method);
  assertCursor(value.next_cursor, 'next_cursor', method);
  assertCursor(value.snapshot_cursor, 'snapshot_cursor', method);
  if (typeof value.has_more !== 'boolean') invalid("'has_more' must be a boolean", method);
  if (log.length > request.maxEntries) {
    throw new GatewayError(
      'payload_too_large',
      'Gateway snapshot page carries ' + String(log.length) + ' entries for a ' + String(request.maxEntries) + ' entry page',
      { method },
    );
  }
  return {
    session: session as Record<string, JsonValue>,
    tasks: tasks.map((task) => parseSnapshotTask(task, method)),
    log: log.map((entry) => parseLogEntry(entry, method)),
    nextCursor: value.next_cursor,
    snapshotCursor: value.snapshot_cursor,
    hasMore: value.has_more,
  };
}

function parseSnapshotTask(value: unknown, method?: string): SnapshotTask {
  if (!isRecord(value)) invalid('Snapshot task must be a JSON object', method);
  if (!isCoreId(value.task_id)) invalid("Snapshot task 'task_id' must be a Core identity", method);
  if (!isNonEmptyString(value.state)) invalid("Snapshot task 'state' must be a non-empty string", method);
  const attempts = value.attempts;
  if (!Array.isArray(attempts)) invalid("Snapshot task 'attempts' must be an array", method);
  return {
    task_id: value.task_id,
    state: value.state,
    attempts: attempts.map((attempt) => parseSnapshotAttempt(attempt, method)),
  };
}

function parseSnapshotAttempt(value: unknown, method?: string): SnapshotAttempt {
  if (!isRecord(value)) invalid('Snapshot attempt must be a JSON object', method);
  if (!isCoreId(value.attempt_id)) invalid("Snapshot attempt 'attempt_id' must be a Core identity", method);
  if (!isNonEmptyString(value.outcome)) invalid("Snapshot attempt 'outcome' must be a non-empty string", method);
  const resumes = value.resumes_attempt_id;
  if (resumes !== null && !isCoreId(resumes)) {
    invalid("Snapshot attempt 'resumes_attempt_id' must be a Core identity or null", method);
  }
  return { attempt_id: value.attempt_id, outcome: value.outcome, resumes_attempt_id: resumes as string | null };
}

/** Validated Core Session record returned by create_session. */
export interface CoreSession {
  readonly session_id: string;
  readonly workspace_id: string;
  readonly owner: string;
  readonly created_at: number;
}

/** Validate one create_session payload. */
export function parseCoreSession(value: unknown, method = 'create_session'): CoreSession {
  if (!isRecord(value)) invalid("Gateway 'create_session' data must be a JSON object", method);
  if (value.schema !== SESSION_SCHEMA) invalid('Session schema is not supported', method);
  if (!isSessionId(value.session_id)) invalid("'session_id' must be a Core session identity", method);
  return {
    session_id: value.session_id,
    workspace_id: String(value.workspace_id ?? ''),
    owner: String(value.owner ?? ''),
    created_at: isInteger(value.created_at, 0) ? value.created_at : 0,
  };
}

/** Validated Core turn outcome returned by submit_turn. */
export interface TurnOutcome {
  readonly task_id: string;
  readonly attempt_id: string | null;
  readonly state: string;
}

/** Validate one submit_turn payload. */
export function parseTurnOutcome(value: unknown, method = 'submit_turn'): TurnOutcome {
  if (!isRecord(value)) invalid("Gateway 'submit_turn' data must be a JSON object", method);
  if (!isCoreId(value.task_id)) invalid("'task_id' must be a Core identity", method);
  const attempt = value.attempt_id;
  if (attempt !== undefined && attempt !== null && !isCoreId(attempt)) {
    invalid("'attempt_id' must be a Core identity or null", method);
  }
  if (!isNonEmptyString(value.state) && !isNonEmptyString(value.outcome)) {
    invalid("'submit_turn' must report the turn state", method);
  }
  return {
    task_id: value.task_id,
    attempt_id: (attempt ?? null) as string | null,
    state: (value.state as string | undefined) ?? (value.outcome as string),
  };
}

/** Kind of record a lookup found. */
export type LookupKind = 'session_created' | 'task' | 'not_found';

/** Validated lookup result. */
export interface LookupResult {
  readonly kind: LookupKind;
  readonly record: Record<string, JsonValue> | undefined;
}

/** Validate one lookup payload. */
export function parseLookup(value: unknown, method = 'lookup'): LookupResult {
  if (!isRecord(value)) invalid("Gateway 'lookup' data must be a JSON object", method);
  const kind = value.kind;
  if (kind !== 'session_created' && kind !== 'task' && kind !== 'not_found') {
    invalid("Unknown lookup kind '" + String(kind) + "'", method);
  }
  const record = value.record;
  if (kind === 'not_found') return { kind, record: undefined };
  if (!isRecord(record)) invalid("Lookup kind '" + kind + "' must carry a record", method);
  return { kind, record: record as Record<string, JsonValue> };
}

// ------------------------------------------------------------- host sessions
//
// The optional host_session_v1 operations add gated shapes beside the seven
// frozen Native API calls. The client validates every reply here before it can
// reach a user-visible projection, exactly as the frozen operations do. The
// shapes follow docs/design/dsh2pi-host-session-wiring.md section 3.

/** Adapter import bounds reported by host_describe. */
export interface HostImportConstraints {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxPartialMs?: number;
}

/** Ephemeral live channel availability reported by host_describe. */
export interface HostLiveConstraints {
  readonly supported: boolean;
  readonly mode: string;
}

/** Busy behaviour reported by host_describe. */
export interface HostBusyConstraints {
  readonly behavior: string;
}

/** Cancellation availability reported by host_describe. */
export interface HostCancelConstraints {
  readonly supported: boolean;
}

/** New-session routing reported by host_describe. */
export interface HostCreateConstraints {
  readonly routing: string;
}

/** Per-host constraints reported by host_describe. */
export interface HostConstraints {
  readonly import: HostImportConstraints;
  readonly live: HostLiveConstraints;
  readonly busy: HostBusyConstraints;
  readonly cancel: HostCancelConstraints;
  readonly createSession: HostCreateConstraints;
  readonly presentation?: { readonly segmentKinds: readonly string[] };
}

/** One host instance reported by host_describe. */
export interface HostDescription {
  readonly hostRef: string;
  readonly displayName: string;
  readonly operations: readonly string[];
  readonly constraints: HostConstraints;
}

/** Validated host_describe reply. */
export interface HostDescribeResult {
  readonly hosts: readonly HostDescription[];
}

/** One workspace authority triple from host_catalog. */
export interface HostWorkspaceAccess {
  readonly workspaceId: string;
  readonly title: string;
  readonly canRead: boolean;
  readonly canContinue: boolean;
  readonly canCreate: boolean;
}

/** The calling requester's own binding, when the catalog row is bound. */
export interface HostCatalogBinding {
  readonly sessionId: string;
  readonly mode: string;
}

/** One host session row from host_catalog. */
export interface HostCatalogSession {
  readonly hostRef: string;
  readonly nativeSessionId: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly busy: boolean;
  readonly createdAt: number;
  readonly modifiedAt: number;
  readonly messageCount: number;
  readonly binding?: HostCatalogBinding;
}

/** Validated host_catalog reply. */
export interface HostCatalogResult {
  readonly workspaces: readonly HostWorkspaceAccess[];
  readonly sessions: readonly HostCatalogSession[];
}

/** Bounded-import progress returned by host_bind. */
export interface HostImportProgress {
  readonly cutNativeEntryId?: string;
  readonly importedThrough?: string;
  readonly hasMore: boolean;
  readonly nextImportAfter?: string;
}

/** One explicit adaptation gap marker. */
export interface HostGap {
  readonly kind: string;
  readonly nativeEntryId?: string;
}

/** Validated host_bind reply. */
export interface HostBindResult {
  readonly sessionId: string;
  readonly bindingId: string;
  readonly mode: string;
  readonly cursor: number;
  readonly import?: HostImportProgress;
  readonly adaptationComplete: boolean;
  readonly gaps: readonly HostGap[];
}

/** Validated host_create_session reply. */
export interface HostCreatedSession {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly bindingId: string;
  readonly cursor: number;
  readonly state: string;
}

export type HostInputKind = 'command' | 'file' | 'session';

export interface HostInputCandidate {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export function parseHostInputCandidates(value: unknown): HostInputCandidate[] {
  const method = 'host_input_candidates';
  if (!Array.isArray(value) || value.length > 50) invalid('Invalid input candidates', method);
  return value.map((candidate: unknown) => {
    if (!isRecord(candidate) || typeof candidate.id !== 'string' || !candidate.id ||
        typeof candidate.label !== 'string' || !candidate.label ||
        (candidate.description !== undefined && typeof candidate.description !== 'string')) {
      invalid('Invalid input candidate', method);
    }
    return {
      id: candidate.id, label: candidate.label,
      ...(candidate.description === undefined ? {} : { description: candidate.description }),
    };
  });
}

/** One ephemeral host_live frame. */
export interface HostLiveFrame {
  readonly kind: string;
  readonly attemptId: string;
  readonly toolCallId?: string;
  readonly nativeCheckpoint: string;
  readonly transient: boolean;
  readonly text?: string;
  readonly status?: string;
  readonly outcome?: string;
}

/** Validated host_live reply. */
export interface HostLiveResult {
  readonly frames: readonly HostLiveFrame[];
  readonly nextLiveCheckpoint?: string;
  readonly hasMore: boolean;
}

/** Validated host_cancel reply. */
export interface HostCancelResult {
  readonly cancelled: boolean;
  readonly evidence: { readonly agentSettledAborted: boolean; readonly attemptId?: string };
}

function readBooleanDefault(value: unknown, fallback: boolean, field: string, method?: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') invalid("'" + field + "' must be a boolean", method);
  return value;
}

function readOptionalString(value: unknown, field: string, method?: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value)) invalid("'" + field + "' must be a non-empty string", method);
  return value;
}

/**
 * Accept the two host_catalog timestamp spellings seen on the wire: an integer
 * Unix-epoch second (the scripted/legacy shape) or an ISO-8601 string (what the
 * real pi-rovewire adapter emits). Both normalize to epoch seconds so callers
 * keep one numeric field.
 */
function readEpoch(value: unknown, field: string, method?: string): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms) && ms >= 0) return Math.floor(ms / 1000);
  }
  invalid("'" + field + "' must be a non-negative integer or an ISO-8601 timestamp", method);
}

function parseHostConstraints(value: unknown, method?: string): HostConstraints {
  const constraints = isRecord(value) ? value : {};
  const importBlock = isRecord(constraints.import) ? constraints.import : {};
  const liveBlock = isRecord(constraints.live) ? constraints.live : {};
  const busyBlock = isRecord(constraints.busy) ? constraints.busy : {};
  const cancelBlock = isRecord(constraints.cancel) ? constraints.cancel : {};
  const createBlock = isRecord(constraints.create_session) ? constraints.create_session : {};
  const presentation = isRecord(constraints.presentation) ? constraints.presentation : undefined;
  const maxEntries = importBlock.max_entries === undefined ? 64 : importBlock.max_entries;
  if (!isInteger(maxEntries, 1, Number.MAX_SAFE_INTEGER)) invalid("'constraints.import.max_entries' must be a positive integer", method);
  const maxBytes = importBlock.max_bytes === undefined ? 1_048_576 : importBlock.max_bytes;
  if (!isInteger(maxBytes, 1, Number.MAX_SAFE_INTEGER)) invalid("'constraints.import.max_bytes' must be a positive integer", method);
  const maxPartialMs = importBlock.max_partial_ms;
  if (maxPartialMs !== undefined && !isInteger(maxPartialMs, 1, Number.MAX_SAFE_INTEGER)) {
    invalid("Invalid import.max_partial_ms", method);
  }
  return {
    import: { maxEntries, maxBytes, ...(maxPartialMs === undefined ? {} : { maxPartialMs }) },
    live: {
      supported: readBooleanDefault(liveBlock.supported, false, 'constraints.live.supported', method),
      mode: typeof liveBlock.mode === 'string' ? liveBlock.mode : 'ephemeral',
    },
    busy: { behavior: typeof busyBlock.behavior === 'string' ? busyBlock.behavior : 'reject' },
    cancel: { supported: readBooleanDefault(cancelBlock.supported, false, 'constraints.cancel.supported', method) },
    ...(Array.isArray(presentation?.segment_kinds) ? {
      presentation: { segmentKinds: presentation.segment_kinds.filter(isNonEmptyString) },
    } : {}),
    createSession: {
      routing: typeof createBlock.routing === 'string' ? createBlock.routing : 'explicit_required',
    },
  };
}

function parseHostDescription(value: unknown, method?: string): HostDescription {
  if (!isRecord(value)) invalid('host_describe host must be a JSON object', method);
  if (!isNonEmptyString(value.host_ref)) invalid("host 'host_ref' must be a non-empty string", method);
  const displayName = typeof value.display_name === 'string' ? value.display_name : value.host_ref;
  if (!isStringArray(value.operations)) invalid("host 'operations' must be an array of names", method);
  return {
    hostRef: value.host_ref,
    displayName,
    operations: [...value.operations],
    constraints: parseHostConstraints(value.constraints, method),
  };
}

/** Validate one host_describe reply. */
export function parseHostDescribe(value: unknown, method = 'host_describe'): HostDescribeResult {
  if (!isRecord(value)) invalid("Gateway 'host_describe' data must be a JSON object", method);
  if (!Array.isArray(value.hosts)) invalid("'hosts' must be an array", method);
  return { hosts: value.hosts.map((host) => parseHostDescription(host, method)) };
}

function parseHostCatalogSession(value: unknown, method?: string): HostCatalogSession {
  if (!isRecord(value)) invalid('host_catalog session must be a JSON object', method);
  if (!isNonEmptyString(value.host_ref)) invalid("session 'host_ref' must be a non-empty string", method);
  if (!isNonEmptyString(value.native_session_id)) invalid("session 'native_session_id' must be a non-empty string", method);
  if (!isNonEmptyString(value.workspace_id)) invalid("session 'workspace_id' must be a non-empty string", method);
  if (typeof value.busy !== 'boolean') invalid("session 'busy' must be a boolean", method);
  const createdAt = readEpoch(value.created_at, 'session.created_at', method);
  const modifiedAt = readEpoch(value.modified_at, 'session.modified_at', method);
  if (!isInteger(value.message_count, 0)) invalid("session 'message_count' must be a non-negative integer", method);
  const bindingValue = value.binding;
  let binding: HostCatalogBinding | undefined;
  if (bindingValue !== undefined) {
    if (!isRecord(bindingValue)) invalid("session 'binding' must be a JSON object", method);
    if (!isSessionId(bindingValue.session_id)) invalid("session 'binding.session_id' must be a Core identity", method);
    if (!isNonEmptyString(bindingValue.mode)) invalid("session 'binding.mode' must be a non-empty string", method);
    binding = { sessionId: bindingValue.session_id, mode: bindingValue.mode };
  }
  return {
    hostRef: value.host_ref,
    nativeSessionId: value.native_session_id,
    workspaceId: value.workspace_id,
    title: typeof value.title === 'string' ? value.title : '',
    busy: value.busy,
    createdAt,
    modifiedAt,
    messageCount: value.message_count,
    ...(binding === undefined ? {} : { binding }),
  };
}

/** Validate one host_catalog reply. */
export function parseHostCatalog(value: unknown, method = 'host_catalog'): HostCatalogResult {
  if (!isRecord(value)) invalid("Gateway 'host_catalog' data must be a JSON object", method);
  if (!Array.isArray(value.workspaces)) invalid("'workspaces' must be an array", method);
  if (!Array.isArray(value.sessions)) invalid("'sessions' must be an array", method);
  const workspaces = value.workspaces.map((entry) => {
    if (!isRecord(entry)) invalid('host_catalog workspace must be a JSON object', method);
    if (!isNonEmptyString(entry.workspace_id)) invalid("workspace 'workspace_id' must be a non-empty string", method);
    for (const flag of ['can_read', 'can_continue', 'can_create'] as const) {
      if (typeof entry[flag] !== 'boolean') invalid("workspace '" + flag + "' must be a boolean", method);
    }
    return {
      workspaceId: entry.workspace_id,
      title: typeof entry.title === 'string' ? entry.title : entry.workspace_id,
      canRead: entry.can_read === true,
      canContinue: entry.can_continue === true,
      canCreate: entry.can_create === true,
    };
  });
  return { workspaces, sessions: value.sessions.map((entry) => parseHostCatalogSession(entry, method)) };
}

function parseHostImport(value: unknown, method?: string): HostImportProgress {
  if (!isRecord(value)) invalid("host_bind 'import' must be a JSON object", method);
  if (typeof value.has_more !== 'boolean') invalid("'import.has_more' must be a boolean", method);
  const cut = readOptionalString(value.cut_native_entry_id === '' && !value.has_more ? undefined : value.cut_native_entry_id, 'import.cut_native_entry_id', method);
  const through = readOptionalString(value.imported_through, 'import.imported_through', method);
  const next = readOptionalString(value.next_import_after, 'import.next_import_after', method);
  if (value.has_more && (cut === undefined || next === undefined)) invalid('Incomplete host import page', method);
  return {
    ...(cut === undefined ? {} : { cutNativeEntryId: cut }),
    ...(through === undefined ? {} : { importedThrough: through }),
    hasMore: value.has_more,
    ...(next === undefined ? {} : { nextImportAfter: next }),
  };
}

function parseHostGaps(value: unknown, method?: string): readonly HostGap[] {
  if (!Array.isArray(value)) invalid("'gaps' must be an array", method);
  return value.map((entry) => {
    if (isNonEmptyString(entry)) return { kind: entry };
    if (!isRecord(entry)) invalid('host_bind gap must be a JSON object', method);
    const kind = typeof entry.kind === 'string' ? entry.kind : 'gap';
    const nativeEntryId = isNonEmptyString(entry.native_entry_id) ? entry.native_entry_id
      : isNonEmptyString(entry.nativeEntryId) ? entry.nativeEntryId : undefined;
    return { kind, ...(nativeEntryId === undefined ? {} : { nativeEntryId }) };
  });
}

/** Validate one host_bind reply. */
export function parseHostBind(value: unknown, method = 'host_bind'): HostBindResult {
  if (!isRecord(value)) invalid("Gateway 'host_bind' data must be a JSON object", method);
  if (!isSessionId(value.session_id)) invalid("'session_id' must be a Core session identity", method);
  if (!isNonEmptyString(value.binding_id)) invalid("'binding_id' must be a non-empty string", method);
  if (!isNonEmptyString(value.mode)) invalid("'mode' must be a non-empty string", method);
  assertCursor(value.cursor, 'cursor', method);
  if (typeof value.adaptation_complete !== 'boolean') invalid("'adaptation_complete' must be a boolean", method);
  const importValue = value.import === undefined ? undefined : parseHostImport(value.import, method);
  return {
    sessionId: value.session_id,
    bindingId: value.binding_id,
    mode: value.mode,
    cursor: value.cursor,
    ...(importValue === undefined ? {} : { import: importValue }),
    adaptationComplete: value.adaptation_complete,
    gaps: parseHostGaps(value.gaps ?? [], method),
  };
}

/** Validate one host_create_session reply. */
export function parseHostCreatedSession(value: unknown, method = 'host_create_session'): HostCreatedSession {
  if (!isRecord(value)) invalid("Gateway 'host_create_session' data must be a JSON object", method);
  if (!isSessionId(value.session_id)) invalid("'session_id' must be a Core session identity", method);
  if (!isNonEmptyString(value.native_session_id)) invalid("'native_session_id' must be a non-empty string", method);
  if (!isNonEmptyString(value.binding_id)) invalid("'binding_id' must be a non-empty string", method);
  assertCursor(value.cursor, 'cursor', method);
  if (!isNonEmptyString(value.state)) invalid("'state' must be a non-empty string", method);
  return {
    sessionId: value.session_id,
    nativeSessionId: value.native_session_id,
    bindingId: value.binding_id,
    cursor: value.cursor,
    state: value.state,
  };
}

function parseHostLiveFrame(value: unknown, method?: string): HostLiveFrame {
  if (!isRecord(value)) invalid('host_live frame must be a JSON object', method);
  if (!isNonEmptyString(value.kind)) invalid("frame 'kind' must be a non-empty string", method);
  if (!isNonEmptyString(value.attempt_id)) invalid("frame 'attempt_id' must be a non-empty string", method);
  if (!isNonEmptyString(value.native_checkpoint)) invalid("frame 'native_checkpoint' must be a non-empty string", method);
  const toolCallId = readOptionalString(value.tool_call_id, 'frame.tool_call_id', method);
  const text = readOptionalString(value.text, 'frame.text', method);
  const status = readOptionalString(value.status, 'frame.status', method);
  const outcome = readOptionalString(value.outcome, 'frame.outcome', method);
  return {
    kind: value.kind,
    attemptId: value.attempt_id,
    ...(toolCallId === undefined ? {} : { toolCallId }),
    nativeCheckpoint: value.native_checkpoint,
    transient: value.transient !== false,
    ...(text === undefined ? {} : { text }),
    ...(status === undefined ? {} : { status }),
    ...(outcome === undefined ? {} : { outcome }),
  };
}

/** Validate one host_live reply. */
export function parseHostLive(value: unknown, method = 'host_live'): HostLiveResult {
  if (!isRecord(value)) invalid("Gateway 'host_live' data must be a JSON object", method);
  if (!Array.isArray(value.frames)) invalid("'frames' must be an array", method);
  if (typeof value.has_more !== 'boolean') invalid("'has_more' must be a boolean", method);
  const next = readOptionalString(value.next_live_checkpoint, 'next_live_checkpoint', method);
  return {
    frames: value.frames.map((frame) => parseHostLiveFrame(frame, method)),
    ...(next === undefined ? {} : { nextLiveCheckpoint: next }),
    hasMore: value.has_more,
  };
}

/** Validate one host_cancel reply. */
export function parseHostCancel(value: unknown, method = 'host_cancel'): HostCancelResult {
  if (!isRecord(value)) invalid("Gateway 'host_cancel' data must be a JSON object", method);
  if (value.cancelled !== true) invalid("'cancelled' must be true; a bare abort is not evidence", method);
  const evidence = value.evidence;
  if (!isRecord(evidence) || evidence.agent_settled_aborted !== true) {
    invalid("'evidence.agent_settled_aborted' must be true", method);
  }
  const id = evidence.attempt_id;
  if (id !== undefined && !isNonEmptyString(id)) invalid('Invalid cancellation attempt_id', method);
  return { cancelled: true, evidence: { agentSettledAborted: true, ...(id === undefined ? {} : { attemptId: id }) } };
}
