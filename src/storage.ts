/**
 * Local state persistence for in-flight peer requests.
 *
 * The connection layer must answer "what was I doing?" after a host restart or
 * a peer crash, and it must never ask a peer about a request identity it cannot
 * fully trust locally. This module therefore treats every stored row as
 * untrusted input: a record is either complete and canonical, or it is
 * rejected before any network call can be made on its behalf.
 *
 * Three adapters share one {@link RequestStateStore} contract:
 *
 * - {@link CordisKvRequestStore} — the DSH Cordis KV surface, opened through
 *   `storage.backend.get('json').kv.open(descriptor)` and driven with
 *   `loadAll` / `putRecord` / `deleteRecord` / `close`. The real host
 *   throws for an unknown backend name and allows exactly one live handle per
 *   unit, so both conditions are mapped onto `store_unavailable` instead of
 *   escaping as host errors.
 * - {@link FileRequestStore} — one atomic JSON document, for Node tests and
 *   hosts without a KV backend.
 * - {@link MemoryRequestStore} — process-local fallback.
 *
 * Stored binding shape (table `requests`, keyed by `requestId`):
 *
 * ```json
 * {
 *   "requestId": "32 lowercase hex",
 *   "workerId": "64 lowercase hex",
 *   "inputDigest": "64 lowercase hex",
 *   "state": "pending | running | exited | cancelled | failed | unknown",
 *   "cursor": "optional printable cursor",
 *   "cancellation": { "requested": true, "requestedAt": 0, "acknowledged": false },
 *   "artifacts": [{ "artifactId": "report", "offset": 0, "digest": "64 hex", "totalBytes": 100 }]
 * }
 * ```
 *
 * A malformed row is isolated: reading it fails, reading its neighbours does
 * not, and nothing about it is ever sent to a peer.
 *
 * @module
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { TASK_ID_PATTERN } from './receipts.js';
import { isInteger, isLowerHex, isNonEmptyString, isRecord } from './json.js';

/** Request identity width: 32 lowercase hex characters. */
export const REQUEST_ID_LENGTH = 32;
/** Worker and digest identity width: 64 lowercase hex characters. */
export const DIGEST_LENGTH = 64;
/** Request table name; must satisfy the DSH storage unit/table name rule. */
export const REQUEST_TABLE = 'requests';
/** Maximum accepted cursor length, in characters. */
export const MAX_CURSOR_LENGTH = 512;

/** Printable, space-free cursor: safe inside one NDJSON field and one KV row. */
const CURSOR_PATTERN = new RegExp(`^[\\x21-\\x7e]{1,${MAX_CURSOR_LENGTH}}$`);

/** Artifact identity: lowercase name safe as a KV segment. */
const ARTIFACT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** KV unit descriptor handed to `kv.open`. */
export interface KvDescriptor {
  readonly name: string;
  readonly version: number;
  readonly tables: readonly string[];
  readonly hasGlobal: boolean;
}

/**
 * Descriptor for the plugin's own storage domain.
 *
 * `name` and `tables` satisfy the DSH rule `^[a-z][a-z0-9_]*$`; `hasGlobal`
 * stays false because every record is keyed by request identity.
 */
export const REQUEST_STORE_DESCRIPTOR: KvDescriptor = {
  name: 'rovewire_connection',
  version: 1,
  tables: [REQUEST_TABLE],
  hasGlobal: false,
};

/** Lifecycle states a locally tracked request may be in. */
export type RequestState = 'pending' | 'running' | 'exited' | 'cancelled' | 'failed' | 'unknown';

const REQUEST_STATES: readonly RequestState[] = ['pending', 'running', 'exited', 'cancelled', 'failed', 'unknown'];

/** Persisted cancellation intent for one request. */
export interface CancellationBinding {
  readonly requested: true;
  readonly requestedAt: number;
  readonly acknowledged: boolean;
  readonly terminalConfirmed?: true;
  /** The worker durably refused the request before creating a task. */
  readonly beforeAcceptance?: true;
}

/** Persisted resumable artifact checkpoint. */
export interface ArtifactBinding {
  readonly artifactId: string;
  readonly offset: number;
  readonly digest: string;
  readonly totalBytes?: number;
}

/** Complete, validated local binding for one request. */
export interface RequestBinding {
  readonly requestId: string;
  readonly taskId?: string;
  readonly workerId: string;
  readonly inputDigest: string;
  readonly state: RequestState;
  readonly cursor?: string;
  readonly cancellation?: CancellationBinding;
  readonly artifacts?: readonly ArtifactBinding[];
}

/** Failure classes for storage and binding validation. */
export type StorageErrorCode =
  | 'binding_invalid'
  | 'store_corrupt'
  | 'store_io'
  | 'store_closed'
  | 'store_unavailable';

/** Raised for unreadable records, unusable stores, and malformed bindings. */
export class StorageError extends Error {
  readonly code: StorageErrorCode;
  /** Offending field name, when the failure is a validation failure. */
  readonly field: string | undefined;

  constructor(code: StorageErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.field = field;
  }
}

/** Storage contract used by the client. */
export interface RequestStateStore {
  /** Read and validate one binding; `null` when no record exists. */
  read(requestId: string): Promise<RequestBinding | null>;
  /** Validate and persist one binding. */
  write(binding: RequestBinding): Promise<void>;
  /** Remove one record; a missing record is not an error. */
  remove(requestId: string): Promise<void>;
  /** Release the underlying handle. Must be idempotent. */
  close(): Promise<void>;
}

/** Validate a request identity. */
export function isRequestId(value: unknown): value is string {
  return isLowerHex(value, REQUEST_ID_LENGTH);
}

/** Validate a worker or digest identity. */
export function isDigest(value: unknown): value is string {
  return isLowerHex(value, DIGEST_LENGTH);
}

/**
 * Assert a request identity.
 *
 * @throws {StorageError} `binding_invalid` when the value is not 32 lowercase hex.
 */
export function assertRequestId(value: unknown, field = 'requestId'): asserts value is string {
  if (!isRequestId(value)) {
    throw new StorageError('binding_invalid', `${field} must be ${REQUEST_ID_LENGTH} lowercase hex characters`, field);
  }
}

/**
 * Assert a 64-character identity (worker or digest).
 *
 * @throws {StorageError} `binding_invalid` when the value is not 64 lowercase hex.
 */
export function assertDigest(value: unknown, field: string): asserts value is string {
  if (!isDigest(value)) {
    throw new StorageError('binding_invalid', `${field} must be ${DIGEST_LENGTH} lowercase hex characters`, field);
  }
}

function parseCancellation(raw: unknown): CancellationBinding {
  if (!isRecord(raw)) {
    throw new StorageError('binding_invalid', 'cancellation must be an object', 'cancellation');
  }
  if (raw.requested !== true) {
    throw new StorageError('binding_invalid', 'cancellation.requested must be true', 'cancellation.requested');
  }
  const requestedAt = raw.requestedAt;
  if (!isInteger(requestedAt, 0)) {
    throw new StorageError('binding_invalid', 'cancellation.requestedAt must be a non-negative integer', 'cancellation.requestedAt');
  }
  if (typeof raw.acknowledged !== 'boolean') {
    throw new StorageError('binding_invalid', 'cancellation.acknowledged must be a boolean', 'cancellation.acknowledged');
  }
  if (raw.beforeAcceptance !== undefined && (raw.beforeAcceptance !== true || raw.terminalConfirmed !== true)) {
    throw new StorageError('binding_invalid', 'Pre-acceptance cancellation requires terminal confirmation', 'cancellation.beforeAcceptance');
  }
  if (raw.terminalConfirmed !== undefined) {
    if (raw.terminalConfirmed !== true || !raw.acknowledged) {
      throw new StorageError('binding_invalid', 'Terminal cancellation requires an acknowledged request', 'cancellation.terminalConfirmed');
    }
    return {
      requested: true, requestedAt, acknowledged: true, terminalConfirmed: true,
      ...(raw.beforeAcceptance === true ? { beforeAcceptance: true } : {}),
    };
  }
  return { requested: true, requestedAt, acknowledged: raw.acknowledged };
}

function parseArtifacts(raw: unknown): readonly ArtifactBinding[] {
  if (!Array.isArray(raw)) {
    throw new StorageError('binding_invalid', 'artifacts must be an array', 'artifacts');
  }
  return raw.map((entry, index) => {
    const field = `artifacts[${index}]`;
    if (!isRecord(entry)) {
      throw new StorageError('binding_invalid', `${field} must be an object`, field);
    }
    const artifactId = entry.artifactId;
    if (!isNonEmptyString(artifactId) || !ARTIFACT_ID_PATTERN.test(artifactId)) {
      throw new StorageError('binding_invalid', `${field}.artifactId must be a lowercase artifact name`, `${field}.artifactId`);
    }
    const offset = entry.offset;
    if (!isInteger(offset, 0)) {
      throw new StorageError('binding_invalid', `${field}.offset must be a non-negative integer`, `${field}.offset`);
    }
    assertDigest(entry.digest, `${field}.digest`);
    const totalBytes = entry.totalBytes;
    if (totalBytes !== undefined) {
      if (!isInteger(totalBytes, 0)) {
        throw new StorageError('binding_invalid', `${field}.totalBytes must be a non-negative integer`, `${field}.totalBytes`);
      }
      if (offset > totalBytes) {
        throw new StorageError('binding_invalid', `${field}.offset must not exceed totalBytes`, `${field}.offset`);
      }
    }
    return {
      artifactId,
      offset,
      digest: entry.digest,
      ...(totalBytes === undefined ? {} : { totalBytes }),
    };
  });
}

/**
 * Validate one stored record.
 *
 * The `requestId` in the row must match the key it was read under: a binding
 * that drifted from its key cannot be trusted to describe the same request.
 *
 * @param raw — the stored value.
 * @param expectedRequestId — the key the row was read under.
 * @returns a normalized binding.
 * @throws {StorageError} `binding_invalid` naming the first offending field.
 */
export function parseRequestBinding(raw: unknown, expectedRequestId: string): RequestBinding {
  assertRequestId(expectedRequestId, 'requestId');
  if (!isRecord(raw)) {
    throw new StorageError('binding_invalid', 'Stored request binding must be an object', 'record');
  }
  if (raw.requestId !== expectedRequestId) {
    throw new StorageError(
      'binding_invalid',
      `Stored binding requestId does not match its record key ${expectedRequestId}`,
      'requestId',
    );
  }
  const taskId = raw.taskId;
  if (taskId !== undefined && (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId))) {
    throw new StorageError('binding_invalid', 'Invalid accepted task identifier', 'taskId');
  }
  assertDigest(raw.workerId, 'workerId');
  assertDigest(raw.inputDigest, 'inputDigest');
  const state = raw.state;
  if (typeof state !== 'string' || !REQUEST_STATES.includes(state as RequestState)) {
    throw new StorageError('binding_invalid', `state must be one of ${REQUEST_STATES.join(', ')}`, 'state');
  }
  const cursor = raw.cursor;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || !CURSOR_PATTERN.test(cursor)) {
      throw new StorageError(
        'binding_invalid',
        `cursor must be 1..${MAX_CURSOR_LENGTH} printable characters without spaces`,
        'cursor',
      );
    }
  }
  const cancellation = raw.cancellation;
  const artifacts = raw.artifacts;
  return {
    requestId: raw.requestId,
    ...(taskId === undefined ? {} : { taskId }),
    workerId: raw.workerId,
    inputDigest: raw.inputDigest,
    state: state as RequestState,
    ...(cursor === undefined ? {} : { cursor }),
    ...(cancellation === undefined ? {} : { cancellation: parseCancellation(cancellation) }),
    ...(artifacts === undefined ? {} : { artifacts: parseArtifacts(artifacts) }),
  };
}

/** Deep-copy a validated binding so callers cannot mutate stored state. */
function cloneBinding(binding: RequestBinding): RequestBinding {
  return structuredClone(binding);
}

/** Process-local store; the last-resort fallback when no host storage exists. */
export class MemoryRequestStore implements RequestStateStore {
  #records = new Map<string, RequestBinding>();
  #closed = false;

  async read(requestId: string): Promise<RequestBinding | null> {
    this.#assertOpen();
    const record = this.#records.get(requestId);
    return record === undefined ? null : cloneBinding(record);
  }

  async write(binding: RequestBinding): Promise<void> {
    this.#assertOpen();
    const validated = parseRequestBinding(binding, binding.requestId);
    this.#records.set(validated.requestId, cloneBinding(validated));
  }

  async remove(requestId: string): Promise<void> {
    this.#assertOpen();
    this.#records.delete(requestId);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#records.clear();
  }

  #assertOpen(): void {
    if (this.#closed) throw new StorageError('store_closed', 'Memory store is closed');
  }
}

interface FileDocument {
  readonly version: 1;
  readonly requests: Record<string, unknown>;
}

/**
 * One-document JSON store with atomic replacement.
 *
 * Writes are serialized through a promise chain and land through
 * `writeFile(tmp) + rename`, so a crash mid-write leaves the previous document
 * intact instead of a truncated one. Rows are validated on read, not on load,
 * so one corrupt row cannot hide its neighbours.
 */
export class FileRequestStore implements RequestStateStore {
  readonly path: string;
  #records: Map<string, unknown> | undefined;
  #chain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(path: string) {
    if (!isNonEmptyString(path)) throw new StorageError('store_io', 'File store path must be a non-empty string');
    this.path = path;
  }

  async read(requestId: string): Promise<RequestBinding | null> {
    this.#assertOpen();
    assertRequestId(requestId);
    await this.#ensureLoaded();
    const raw = this.#records?.get(requestId);
    if (raw === undefined) return null;
    return parseRequestBinding(raw, requestId);
  }

  async write(binding: RequestBinding): Promise<void> {
    this.#assertOpen();
    const validated = parseRequestBinding(binding, binding.requestId);
    await this.#mutate(() => {
      this.#records?.set(validated.requestId, cloneBinding(validated));
    });
  }

  async remove(requestId: string): Promise<void> {
    this.#assertOpen();
    assertRequestId(requestId);
    await this.#mutate(() => {
      this.#records?.delete(requestId);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    await this.#chain;
    this.#closed = true;
    this.#records = undefined;
  }

  #assertOpen(): void {
    if (this.#closed) throw new StorageError('store_closed', 'File store is closed');
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#records !== undefined) return;
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.#records = new Map();
        return;
      }
      throw new StorageError('store_io', `Cannot read store at ${this.path}: ${String(error)}`);
    }
    const records = new Map<string, unknown>();
    if (text.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new StorageError('store_corrupt', `Store document is not JSON: ${String(error)}`);
      }
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.requests)) {
        throw new StorageError('store_corrupt', 'Store document must be { version: 1, requests: { ... } }');
      }
      for (const [key, value] of Object.entries(parsed.requests)) records.set(key, value);
    }
    this.#records = records;
  }

  #mutate(apply: () => void): Promise<void> {
    const next = this.#chain.then(async () => {
      await this.#ensureLoaded();
      apply();
      await this.#flush();
    });
    this.#chain = next.catch(() => undefined);
    return next;
  }

  async #flush(): Promise<void> {
    const document: FileDocument = { version: 1, requests: Object.fromEntries(this.#records ?? new Map()) };
    const temporary = `${this.path}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(temporary, `${JSON.stringify(document, undefined, 2)}\n`, 'utf8');
      await rename(temporary, this.path);
    } catch (error) {
      throw new StorageError('store_io', `Cannot write store at ${this.path}: ${String(error)}`);
    }
  }
}

/** Snapshot returned by {@link KvUnit.loadAll}; `global` is present but unused. */
export interface KvSnapshot {
  readonly tables: Record<string, Record<string, unknown>>;
  readonly global?: unknown;
}

/**
 * Read/write surface of one opened DSH KV unit.
 *
 * Mirrors the real `dsh-storage-json` unit: `loadAll` returns plain table
 * objects, writes publish one record at a time, and `close` releases the
 * handle. Extra members a backend may expose (`backupRecord`, `setGlobal`,
 * `deleteRecords`) are intentionally unused.
 */
export interface KvUnit {
  loadAll(): Promise<KvSnapshot>;
  putRecord(table: string, key: string, value: unknown): Promise<void>;
  deleteRecord(table: string, key: string): Promise<void>;
  close(): Promise<void>;
}

/** The `kv` facet of one DSH storage backend. */
export interface KvFacet {
  /**
   * Open the unit's single live handle.
   *
   * The real backend rejects when a handle for the same unit name is already
   * open, so a store must be closed before another one opens the same unit.
   */
  open(descriptor: KvDescriptor): Promise<KvUnit>;
}

/** One DSH storage backend; only its `kv` facet is used here. */
export interface StorageBackend {
  readonly kv?: KvFacet;
}

/**
 * Backend registry of a DSH storage hub.
 *
 * The real registry throws `StorageError('backend-not-found')` from `get`
 * instead of returning `undefined`; callers must therefore treat a missing
 * backend as an exception, not as a falsy value. `names` is optional because
 * only the host implements it.
 */
export interface StorageBackendRegistry {
  get(name: string): StorageBackend | undefined;
  names?(): readonly string[];
}

/** The DSH storage hub exposed as `ctx.storage`. */
export interface StorageHub {
  readonly backend: StorageBackendRegistry;
}

/**
 * Request store backed by the DSH Cordis KV interface.
 *
 * The unit is opened lazily on first use and closed exactly once, so a plugin
 * that never talks to a peer never touches the backend. Reads always go
 * through `loadAll`, which means a record written by another process (or by a
 * previous plugin instance) is visible without a restart.
 */
export class CordisKvRequestStore implements RequestStateStore {
  readonly backendName: string;
  #hub: StorageHub;
  #unit: Promise<KvUnit> | undefined;
  #closed = false;

  constructor(hub: StorageHub, backendName = 'json') {
    this.#hub = hub;
    this.backendName = backendName;
  }

  async read(requestId: string): Promise<RequestBinding | null> {
    this.#assertOpen();
    assertRequestId(requestId);
    const unit = await this.#open();
    const snapshot = await this.#guard(() => unit.loadAll(), 'loadAll');
    const table = snapshot.tables[REQUEST_TABLE];
    if (!isRecord(table)) return null;
    const raw = table[requestId];
    if (raw === undefined) return null;
    return parseRequestBinding(raw, requestId);
  }

  async write(binding: RequestBinding): Promise<void> {
    this.#assertOpen();
    const validated = parseRequestBinding(binding, binding.requestId);
    const unit = await this.#open();
    await this.#guard(() => unit.putRecord(REQUEST_TABLE, validated.requestId, validated), 'putRecord');
  }

  async remove(requestId: string): Promise<void> {
    this.#assertOpen();
    assertRequestId(requestId);
    const unit = await this.#open();
    await this.#guard(() => unit.deleteRecord(REQUEST_TABLE, requestId), 'deleteRecord');
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const pending = this.#unit;
    this.#unit = undefined;
    if (pending === undefined) return;
    try {
      const unit = await pending;
      await unit.close();
    } catch {
      // A unit that failed to open has no handle to release.
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new StorageError('store_closed', 'Cordis KV store is closed');
  }

  #open(): Promise<KvUnit> {
    if (this.#unit !== undefined) return this.#unit;
    const opened = (async () => {
      let backend: StorageBackend | undefined;
      try {
        backend = this.#hub.backend.get(this.backendName);
      } catch (error) {
        // The host registry throws for an unknown name; tests and shims may
        // return undefined, so both shapes have to mean the same thing here.
        throw new StorageError(
          'store_unavailable',
          `Storage backend '${this.backendName}' is not registered: ${describeFailure(error)}`,
        );
      }
      if (backend === undefined) {
        throw new StorageError('store_unavailable', `Storage backend '${this.backendName}' is not registered`);
      }
      const facet = backend.kv;
      if (facet === undefined) {
        throw new StorageError('store_unavailable', `Storage backend '${this.backendName}' has no kv facet`);
      }
      try {
        return await facet.open(REQUEST_STORE_DESCRIPTOR);
      } catch (error) {
        throw openFailure(this.backendName, error);
      }
    })();
    this.#unit = opened;
    opened.catch(() => {
      if (this.#unit === opened) this.#unit = undefined;
    });
    return opened;
  }

  async #guard<T>(operation: () => Promise<T>, label: string): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError('store_io', `KV ${label} failed: ${String(error)}`);
    }
  }
}

function describeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Map a backend open rejection onto the store vocabulary.
 *
 * A live handle for the same unit name is a usable-but-unavailable store: the
 * caller must dispose the previous store before opening another. Any other
 * rejection is an IO failure of the medium.
 */
function openFailure(backendName: string, error: unknown): StorageError {
  const detail = describeFailure(error);
  if (/already open/i.test(detail)) {
    return new StorageError(
      'store_unavailable',
      `KV unit '${REQUEST_STORE_DESCRIPTOR.name}' in backend '${backendName}' already has a live handle; close the previous store first`,
    );
  }
  return new StorageError(
    'store_io',
    `Cannot open KV unit '${REQUEST_STORE_DESCRIPTOR.name}' in backend '${backendName}': ${detail}`,
  );
}

/**
 * Open the DSH KV store for the conventional `json` backend.
 *
 * @param hub — `ctx.storage` from a DSH host.
 * @param backendName — backend route; `json` unless the host remaps it.
 */
export function openCordisKvStore(hub: StorageHub, backendName = 'json'): RequestStateStore {
  return new CordisKvRequestStore(hub, backendName);
}

/**
 * Shape predicate for a host storage hub.
 *
 * The plugin looks the service up dynamically, so this guard is what stops a
 * foreign `storage` object from being mistaken for a KV provider.
 */
export function isStorageHub(value: unknown): value is StorageHub {
  return isRecord(value) && isRecord(value.backend) && typeof value.backend.get === 'function';
}
