/**
 * Semantic peer client: protocol operations plus local bookkeeping.
 *
 * The transport moves frames; this layer decides what they mean and what must
 * survive a crash. Three rules shape it:
 *
 * 1. **Write ahead of the peer.** The local binding is persisted as `pending`
 *    before a submit is sent. If the host dies between sending and hearing
 *    back, the original `requestId` is still on disk, and the peer can be
 *    asked about it later — that is the whole point of receipt lookup.
 * 2. **Validate before dialling.** Every operation reads and validates the
 *    local binding first. A corrupt or incomplete row fails locally; no
 *    request identity is ever sent to a peer on the strength of a bad record.
 * 3. **Persist progress.** Event cursors and artifact offsets are written as
 *    they advance, so a resumed stream continues instead of replaying.
 *
 * ## Lost receipts
 *
 * A peer that answers `receipt=not_found` for an identity the host still holds
 * is not proof that the task never ran, and it never authorizes a resubmit.
 * {@link PeerClient.recover} therefore downgrades the binding to `unknown`
 * and returns the receipt as-is; only an explicit caller decision may start a
 * new request, and it must use a new identity.
 *
 * @module
 */

import { createHash, randomBytes } from 'node:crypto';
import { isInteger, isJsonValue, isNonEmptyString, type JsonValue } from './json.js';
import {
  isCancelledExitCode,
  decodeLookupOutput,
  isCancelState,
  isTerminalCancelState,
  REQUESTER_ID_PATTERN,
  TASK_ID_PATTERN,
  type Receipt,
} from './receipts.js';
import {
  isDigest,
  isRequestId,
  type ArtifactBinding,
  type RequestBinding,
  type RequestState,
  type RequestStateStore,
} from './storage.js';
import {
  R0_PROTOCOL,
  R0_PROTOCOL_VERSIONS,
  type ArtifactChunk,
  type CallOptions,
  type CancelAck,
  type ConnectionTransport,
  type NegotiateInput,
  type PeerEvent,
  type SubmitAck,
} from './transport.js';

/** Capabilities this build offers during negotiation. */
export const DEFAULT_CAPABILITIES: readonly string[] = ['lookup_receipt', 'resume_events', 'fetch_artifact'];

/** Capability and artifact name shape. */
const CAPABILITY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** Hard stop for a peer that keeps returning empty chunks. */
const MAX_ARTIFACT_CHUNKS = 100_000;

/** Failure classes raised by the client itself. */
export type ClientErrorCode =
  | 'client_invalid_input'
  | 'client_unknown_request'
  | 'client_protocol_violation'
  | 'client_artifact_mismatch'
  | 'client_closed';

/** Raised for caller mistakes, violated peer contracts, and closed clients. */
export class ClientError extends Error {
  readonly code: ClientErrorCode;

  constructor(code: ClientErrorCode, message: string) {
    super(message);
    this.name = 'ClientError';
    this.code = code;
  }
}

/** Successful negotiation parameters. */
export interface Negotiation {
  readonly protocol: string;
  readonly version: number;
  readonly capabilities: readonly string[];
  /** This host's identity as the peer sees it. */
  readonly requesterId: string;
}

/** Input for {@link PeerClient.submit}. */
export interface SubmitRequest {
  readonly workerId: string;
  readonly inputDigest: string;
  readonly capability: string;
  readonly payload?: JsonValue;
  /** Caller-supplied identity; generated when omitted. */
  readonly requestId?: string;
}

/** Result of {@link PeerClient.submit}. */
export interface SubmitResult {
  readonly requestId: string;
  readonly taskId: string;
  /** The saved resume position, including any progress made before a replay. */
  readonly cursor: string;
  readonly binding: RequestBinding;
}

/** Options for {@link PeerClient.resumeEvents}. */
export interface ResumeOptions extends CallOptions {
  /** Continue after this cursor instead of the persisted one. */
  readonly cursor?: string;
}

/** Options for {@link PeerClient.cancel}. */
export interface CancelOptions extends CallOptions {
  readonly reason?: string;
}

/** Input for {@link PeerClient.fetchArtifact}. */
export interface FetchArtifactRequest {
  readonly requestId: string;
  readonly artifactId: string;
  /** Expected SHA-256 of the complete artifact, 64 lowercase hex. */
  readonly digest: string;
  readonly totalBytes?: number;
}

/** Result of a (possibly resumed) artifact transfer. */
export interface ArtifactTransfer {
  /** Bytes transferred by this call, starting at {@link resumedFrom}. */
  readonly bytes: Uint8Array;
  /** SHA-256 of {@link bytes}; equals the declared digest only when `full`. */
  readonly sha256: string;
  readonly totalBytes: number;
  /** Offset this transfer started at. */
  readonly resumedFrom: number;
  /** Per-chunk SHA-256 digests, in transfer order. */
  readonly chunkDigests: readonly string[];
  /**
   * `full` when the transfer covered the whole artifact and the declared
   * digest was verified; `partial` when it resumed mid-artifact, in which case
   * chunk digests are verified but the digest covers only this suffix.
   */
  readonly verification: 'full' | 'partial';
}

/** Binding plus the receipt recovered for it. */
export interface RecoveredRequest {
  readonly binding: RequestBinding;
  readonly receipt: Receipt;
}

/**
 * Semantic peer API used by plugin callers.
 *
 * Implementations own local persistence and must never expose a transport
 * frame directly, so R1 can replace the wire adapter without changing this
 * contract.
 */
export interface PeerClient {
  negotiate(options?: CallOptions): Promise<Negotiation>;
  submit(input: SubmitRequest, options?: CallOptions): Promise<SubmitResult>;
  lookupReceipt(requestId: string, options?: CallOptions): Promise<Receipt>;
  resumeEvents(requestId: string, options?: ResumeOptions): Promise<AsyncIterable<PeerEvent>>;
  fetchArtifact(input: FetchArtifactRequest, options?: CallOptions): Promise<ArtifactTransfer>;
  cancel(requestId: string, options?: CancelOptions): Promise<CancelAck>;
  /** Re-read a persisted request and recover its current receipt. */
  recover(requestId: string, options?: CallOptions): Promise<RecoveredRequest | null>;
  readonly negotiation: Negotiation | null;
  readonly store: RequestStateStore;
  readonly transport: ConnectionTransport;
  close(): Promise<void>;
}

/** Construction options for {@link DefaultPeerClient}. */
export interface PeerClientOptions {
  readonly transport: ConnectionTransport;
  readonly store: RequestStateStore;
  /** Expected host identity; negotiation must agree when set. */
  readonly requesterId?: string;
  readonly protocol?: string;
  readonly versions?: readonly number[];
  readonly capabilities?: readonly string[];
}

/** Generate a canonical request identity. */
export function generateRequestId(): string {
  return randomBytes(16).toString('hex');
}

/** SHA-256 of a byte buffer, as lowercase hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertClientRequestId(value: unknown, field = 'requestId'): asserts value is string {
  if (!isRequestId(value)) {
    throw new ClientError('client_invalid_input', `${field} must be 32 lowercase hex characters`);
  }
}

function assertClientDigest(value: unknown, field: string): asserts value is string {
  if (!isDigest(value)) {
    throw new ClientError('client_invalid_input', `${field} must be 64 lowercase hex characters`);
  }
}

/**
 * Map a receipt onto the local lifecycle state it proves.
 *
 * Numeric receipts prove exit. A terminal cancellation acknowledgement is stored separately.
 */
export function stateForReceipt(receipt: Receipt): RequestState {
  switch (receipt.state) {
    case 'exited':
      return 'exited';
    case 'dispatch_denied':
      return 'failed';
    case 'not_found':
    case 'outcome_unknown':
      return 'unknown';
    default:
      return 'running';
  }
}

function assertTaskMatches(binding: RequestBinding, receipt: Receipt): void {
  if (binding.taskId !== undefined && receipt.state !== 'not_found' && receipt.taskId !== binding.taskId) {
    throw new ClientError('client_protocol_violation', 'Lookup receipt belongs to a different accepted task');
  }
}

function assertSubmissionMatches(current: RequestBinding, request: RequestBinding): void {
  if (current.workerId !== request.workerId || current.inputDigest !== request.inputDigest) {
    throw new ClientError('client_invalid_input', 'Request ID is already bound to a different worker or input');
  }
}

/**
 * Default client over any {@link ConnectionTransport}.
 *
 * One instance owns one transport and one store; {@link DefaultPeerClient.close}
 * releases both so a disposed plugin leaves neither a child process nor an
 * open storage handle behind.
 */
export class DefaultPeerClient implements PeerClient {
  readonly transport: ConnectionTransport;
  readonly store: RequestStateStore;
  #requesterId: string | undefined;
  #protocol: string;
  #versions: readonly number[];
  #capabilities: readonly string[];
  #negotiation: Negotiation | undefined;
  #negotiating: Promise<Negotiation> | undefined;
  readonly #bindingCommits = new Map<string, Promise<unknown>>();
  #closed = false;

  constructor(options: PeerClientOptions) {
    this.transport = options.transport;
    this.store = options.store;
    this.#requesterId = options.requesterId;
    this.#protocol = options.protocol ?? R0_PROTOCOL;
    this.#versions = options.versions ?? R0_PROTOCOL_VERSIONS;
    this.#capabilities = options.capabilities ?? DEFAULT_CAPABILITIES;
  }

  get negotiation(): Negotiation | null {
    return this.#negotiation ?? null;
  }

  async negotiate(options?: CallOptions): Promise<Negotiation> {
    this.#assertOpen();
    return await this.#ensureNegotiated(options);
  }

  async submit(input: SubmitRequest, options?: CallOptions): Promise<SubmitResult> {
    this.#assertOpen();
    const requestId = input.requestId ?? generateRequestId();
    const { workerId, inputDigest, capability, payload } = input;
    assertClientRequestId(requestId);
    assertClientDigest(workerId, 'workerId');
    assertClientDigest(inputDigest, 'inputDigest');
    if (!CAPABILITY_PATTERN.test(capability)) {
      throw new ClientError('client_invalid_input', 'capability must be a lowercase capability name');
    }
    if (payload !== undefined && !isJsonValue(payload)) {
      throw new ClientError('client_invalid_input', 'payload must be JSON-serializable');
    }

    const pending: RequestBinding = { requestId, workerId, inputDigest, state: 'pending' };
    const known = await this.store.read(requestId);
    if (known) assertSubmissionMatches(known, pending);

    const negotiation = await this.#ensureNegotiated(options);
    if (!negotiation.capabilities.includes(capability)) {
      throw new ClientError(
        'client_protocol_violation',
        `Peer did not negotiate capability '${capability}'`,
      );
    }

    // Another submit can reserve the ID during negotiation. Only the first
    // submission writes a pending row. A replay keeps the existing evidence.
    await this.#commitBinding(requestId, async () => {
      const current = await this.store.read(requestId);
      if (current) return assertSubmissionMatches(current, pending);
      if (known) throw new ClientError('client_unknown_request', 'Request was removed during negotiation');
      await this.store.write(pending);
    });

    const ack = await this.transport.submit(
      { requestId, workerId, inputDigest, capability, ...(payload === undefined ? {} : { payload }) },
      options,
    );
    if (ack.requestId !== requestId) {
      throw new ClientError('client_protocol_violation', 'Peer acknowledged a different request identity');
    }
    if (!TASK_ID_PATTERN.test(ack.taskId) || !isNonEmptyString(ack.cursor)) {
      throw new ClientError('client_protocol_violation', 'Peer returned a malformed submit acknowledgement');
    }

    const binding = await this.#commitBinding(requestId, () => this.#commitAcceptance(pending, ack));
    return { requestId, taskId: ack.taskId, cursor: binding.cursor ?? ack.cursor, binding };
  }

  async #commitAcceptance(request: RequestBinding, ack: SubmitAck): Promise<RequestBinding> {
    const current = await this.store.read(request.requestId);
    if (!current || current.workerId !== request.workerId || current.inputDigest !== request.inputDigest) {
      throw new ClientError('client_protocol_violation', 'Request binding changed during submission');
    }
    if (current.taskId !== undefined && current.taskId !== ack.taskId) {
      throw new ClientError('client_protocol_violation', 'Peer acknowledged a different accepted task');
    }
    // Acceptance proves neither current liveness nor a later stream position.
    if (current.taskId && current.cursor && current.state !== 'pending') return current;
    const updated: RequestBinding = {
      ...current,
      taskId: ack.taskId,
      state: current.state === 'pending' ? 'running' : current.state,
      cursor: current.cursor ?? ack.cursor,
    };
    await this.store.write(updated);
    return updated;
  }

  async lookupReceipt(requestId: string, options?: CallOptions): Promise<Receipt> {
    this.#assertOpen();
    assertClientRequestId(requestId);
    const binding = await this.store.read(requestId);
    if (binding === null) {
      throw new ClientError('client_unknown_request', `No local binding for request ${requestId}`);
    }
    return await this.#lookup(binding, options);
  }

  async #lookup(binding: RequestBinding, options?: CallOptions): Promise<Receipt> {
    const negotiation = await this.#ensureNegotiated(options);
    const ack = await this.transport.lookupReceipt({ requestId: binding.requestId, workerId: binding.workerId }, options);
    const receipt = decodeLookupOutput(ack.receipt, negotiation.requesterId);
    assertTaskMatches(binding, receipt);
    return receipt;
  }

  async resumeEvents(requestId: string, options?: ResumeOptions): Promise<AsyncIterable<PeerEvent>> {
    this.#assertOpen();
    assertClientRequestId(requestId);
    const binding = await this.store.read(requestId);
    if (binding === null) {
      throw new ClientError('client_unknown_request', `No local binding for request ${requestId}`);
    }
    const cursor = options?.cursor ?? binding.cursor;
    const stream = await this.transport.resumeEvents(
      { requestId, ...(cursor === undefined ? {} : { cursor }) },
      options,
    );
    const store = this.store;
    return {
      [Symbol.asyncIterator]: async function* iterate(): AsyncIterator<PeerEvent> {
        try {
          for await (const event of stream) {
            const current = await store.read(requestId);
            if (current !== null) await store.write({ ...current, cursor: event.cursor });
            yield event;
          }
        } finally {
          await stream.close();
        }
      },
    };
  }

  async fetchArtifact(input: FetchArtifactRequest, options?: CallOptions): Promise<ArtifactTransfer> {
    this.#assertOpen();
    assertClientRequestId(input.requestId);
    assertClientDigest(input.digest, 'digest');
    if (!CAPABILITY_PATTERN.test(input.artifactId)) {
      throw new ClientError('client_invalid_input', 'artifactId must be a lowercase artifact name');
    }
    if (input.totalBytes !== undefined && !isInteger(input.totalBytes, 0)) {
      throw new ClientError('client_invalid_input', 'totalBytes must be a non-negative integer');
    }
    const binding = await this.store.read(input.requestId);
    if (binding === null) {
      throw new ClientError('client_unknown_request', `No local binding for request ${input.requestId}`);
    }

    const checkpoint = binding.artifacts?.find((entry) => entry.artifactId === input.artifactId);
    if (checkpoint !== undefined && checkpoint.digest !== input.digest) {
      throw new ClientError(
        'client_artifact_mismatch',
        `Persisted checkpoint for '${input.artifactId}' belongs to a different artifact digest`,
      );
    }
    const expectedTotal = input.totalBytes ?? checkpoint?.totalBytes;
    // A checkpoint that already covers the whole artifact cannot be resumed:
    // the peer would have to answer with an empty chunk. Re-read from zero so
    // the digest check still proves the bytes that were delivered earlier.
    const completed =
      checkpoint !== undefined && expectedTotal !== undefined && checkpoint.offset >= expectedTotal;
    const resumedFrom = completed ? 0 : (checkpoint?.offset ?? 0);

    const chunks: Buffer[] = [];
    const chunkDigests: string[] = [];
    const hash = createHash('sha256');
    let offset = resumedFrom;
    let totalBytes = expectedTotal ?? 0;

    for (let index = 0; index < MAX_ARTIFACT_CHUNKS; index += 1) {
      const chunk: ArtifactChunk = await this.transport.fetchArtifact(
        {
          requestId: input.requestId,
          artifactId: input.artifactId,
          offset,
          digest: input.digest,
        },
        options,
      );
      if (chunk.offset !== offset) {
        throw new ClientError(
          'client_artifact_mismatch',
          `Peer returned chunk at offset ${chunk.offset} while ${offset} was requested`,
        );
      }
      if (!isInteger(chunk.length, 0) || chunk.length === 0) {
        throw new ClientError('client_artifact_mismatch', 'Peer returned an empty artifact chunk');
      }
      if (!isInteger(chunk.totalBytes, 0)) {
        throw new ClientError('client_protocol_violation', 'Peer returned an invalid artifact size');
      }
      if (expectedTotal !== undefined && chunk.totalBytes !== expectedTotal) {
        throw new ClientError('client_artifact_mismatch', 'Peer changed the artifact size mid-transfer');
      }
      totalBytes = chunk.totalBytes;
      if (offset + chunk.length > totalBytes) {
        throw new ClientError('client_artifact_mismatch', 'Peer returned more bytes than the artifact holds');
      }

      const bytes = Buffer.from(chunk.chunkBase64, 'base64');
      if (bytes.length !== chunk.length) {
        throw new ClientError('client_artifact_mismatch', 'Chunk length does not match its payload');
      }
      const digest = sha256Hex(bytes);
      if (digest !== chunk.chunkDigest) {
        throw new ClientError('client_artifact_mismatch', `Chunk at offset ${offset} failed its SHA-256 check`);
      }

      chunks.push(bytes);
      chunkDigests.push(digest);
      hash.update(bytes);
      offset += chunk.length;

      const current = await this.store.read(input.requestId);
      if (current !== null) {
        await this.store.write({
          ...current,
          artifacts: mergeArtifactCheckpoint(current.artifacts, {
            artifactId: input.artifactId,
            offset,
            digest: input.digest,
            totalBytes,
          }),
        });
      }
      if (offset === totalBytes) break;
    }

    if (offset !== totalBytes) {
      throw new ClientError('client_artifact_mismatch', 'Artifact transfer did not complete');
    }

    const bytes = Buffer.concat(chunks);
    const sha256 = hash.digest('hex');
    if (resumedFrom === 0 && sha256 !== input.digest) {
      throw new ClientError('client_artifact_mismatch', 'Assembled artifact failed its SHA-256 check');
    }
    return {
      bytes,
      sha256,
      totalBytes,
      resumedFrom,
      chunkDigests,
      verification: resumedFrom === 0 ? 'full' : 'partial',
    };
  }

  async cancel(requestId: string, options?: CancelOptions): Promise<CancelAck> {
    this.#assertOpen();
    assertClientRequestId(requestId);
    const binding = await this.store.read(requestId);
    if (binding === null) {
      throw new ClientError('client_unknown_request', `No local binding for request ${requestId}`);
    }
    const requestedAt = Date.now();
    // Persist intent first: a cancel that was sent but not recorded would
    // otherwise look like a request that is still running.
    await this.store.write({
      ...binding,
      cancellation: binding.cancellation?.terminalConfirmed ? binding.cancellation : { requested: true, requestedAt, acknowledged: false },
    });
    const ack = await this.transport.cancel(
      { requestId, ...(options?.reason === undefined ? {} : { reason: options.reason }) },
      options,
    );
    if (ack.requestId !== requestId) {
      throw new ClientError('client_protocol_violation', 'Cancel acknowledgement belongs to a different request');
    }
    if (!isCancelState(ack.state)) {
      throw new ClientError(
        'client_protocol_violation',
        `Peer reported non-canonical cancel state '${ack.state}'`,
      );
    }
    const current = (await this.store.read(requestId)) ?? binding;
    const terminal = current.cancellation?.terminalConfirmed === true || (ack.accepted && isTerminalCancelState(ack.state));
    await this.store.write({
      ...current,
      ...(terminal ? { state: 'cancelled' as const } : {}),
      cancellation: { requested: true, requestedAt, acknowledged: terminal || ack.accepted, ...(terminal ? { terminalConfirmed: true } : {}) },
    });
    return ack;
  }

  /**
   * Re-read a persisted request and recover its current receipt.
   *
   * Recovery never resubmits. A `not_found` receipt after a restart means the
   * peer holds no record for this identity — the original task may still have
   * run — so the binding is retained and downgraded to `unknown` for the
   * caller to surface, which keeps a lost receipt from turning into a second
   * execution under the same grant.
   */
  async recover(requestId: string, options?: CallOptions): Promise<RecoveredRequest | null> {
    this.#assertOpen();
    assertClientRequestId(requestId);
    // Read first: a corrupt binding must fail locally, before any peer contact.
    const binding = await this.store.read(requestId);
    if (binding === null) return null;
    const receipt = await this.#lookup(binding, options);

    return this.#commitBinding(requestId, () => this.#commitRecovery(binding, receipt));
  }

  // A receipt and a submit reply can both supply the first accepted task ID.
  // Serialize only the local read/modify/write, never a peer round trip.
  async #commitBinding<T>(requestId: string, commit: () => Promise<T>): Promise<T> {
    const previous = this.#bindingCommits.get(requestId);
    const pending = previous ? previous.then(commit, commit) : commit();
    this.#bindingCommits.set(requestId, pending);
    try {
      return await pending;
    } finally {
      if (this.#bindingCommits.get(requestId) === pending) this.#bindingCommits.delete(requestId);
    }
  }

  async #commitRecovery(binding: RequestBinding, receipt: Receipt): Promise<RecoveredRequest | null> {
    // Cancellation and event checkpoints can advance while the peer is answering.
    const current = await this.store.read(binding.requestId);
    if (current === null) return null;
    if (current.workerId !== binding.workerId || current.inputDigest !== binding.inputDigest) {
      throw new ClientError('client_protocol_violation', 'Request binding changed during receipt lookup');
    }
    assertTaskMatches(current, receipt);
    const confirmedCancellation = current.cancellation?.terminalConfirmed === true &&
      receipt.state === 'exited' && isCancelledExitCode(receipt.exitCode);
    const state = confirmedCancellation ? 'cancelled' : stateForReceipt(receipt);
    const taskId = receipt.state === 'not_found' ? current.taskId : receipt.taskId;
    if (state === current.state && taskId === current.taskId) return { binding: current, receipt };
    const updated: RequestBinding = { ...current, state, ...(taskId === undefined ? {} : { taskId }) };
    await this.store.write(updated);
    return { binding: updated, receipt };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.transport.close();
    } finally {
      await this.store.close();
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new ClientError('client_closed', 'Client is closed');
  }

  async #ensureNegotiated(options?: CallOptions): Promise<Negotiation> {
    const settled = this.#negotiation;
    if (settled !== undefined) return settled;
    const inFlight = this.#negotiating;
    if (inFlight !== undefined) return await inFlight;
    const promise = this.#performNegotiate(options);
    this.#negotiating = promise;
    promise.catch(() => {
      if (this.#negotiating === promise) this.#negotiating = undefined;
    });
    return await promise;
  }

  async #performNegotiate(options?: CallOptions): Promise<Negotiation> {
    const input: NegotiateInput = {
      protocol: this.#protocol,
      versions: [...this.#versions],
      capabilities: [...this.#capabilities],
    };
    const ack = await this.transport.negotiate(input, options);
    if (!REQUESTER_ID_PATTERN.test(ack.requesterId)) {
      throw new ClientError('client_protocol_violation', 'Peer returned a malformed requester identity');
    }
    if (this.#requesterId !== undefined && this.#requesterId !== ack.requesterId) {
      throw new ClientError(
        'client_protocol_violation',
        'Peer identified this host differently from the configured identity',
      );
    }
    if (!this.#versions.includes(ack.version)) {
      throw new ClientError('client_protocol_violation', `Peer selected unsupported protocol version ${ack.version}`);
    }
    for (const capability of ack.capabilities) {
      if (!this.#capabilities.includes(capability)) {
        throw new ClientError(
          'client_protocol_violation',
          `Peer claimed capability '${capability}' that this host never offered`,
        );
      }
    }
    const negotiation: Negotiation = {
      protocol: ack.protocol,
      version: ack.version,
      capabilities: ack.capabilities,
      requesterId: ack.requesterId,
    };
    this.#requesterId = ack.requesterId;
    this.#negotiation = negotiation;
    return negotiation;
  }
}

function mergeArtifactCheckpoint(
  existing: readonly ArtifactBinding[] | undefined,
  next: ArtifactBinding,
): readonly ArtifactBinding[] {
  const kept = (existing ?? []).filter((entry) => entry.artifactId !== next.artifactId);
  return [...kept, next];
}

/**
 * Create the default client for a transport and store pair.
 *
 * @param options — transport, store, and optional negotiation expectations.
 */
export function createPeerClient(options: PeerClientOptions): PeerClient {
  return new DefaultPeerClient(options);
}
