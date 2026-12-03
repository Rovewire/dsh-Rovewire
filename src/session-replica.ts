/**
 * Persistent request-side Session replica and its pull/ack protocol.
 *
 * The replica is the only component that decides when a batch is "saved".
 * Three rules from the P2C contract shape it:
 *
 * 1. **Event and cursor commit together.** A batch is applied as one store
 *    write: the entries and the confirmed cursor advance atomically, and only
 *    after that write returns does the replica call ack_cursor. A crash before
 *    the write leaves the previous cursor and no new entries.
 * 2. **Acknowledgement is advisory and replayed.** A failed ack marks the
 *    session as ack-pending, so the next pull re-acks the same cursor before
 *    pulling again. Core never prunes on an ack, so a lost ack can never lose
 *    data and a replayed prefix is idempotent.
 * 3. **Duplicates are matched, not trusted.** An entry at or below the
 *    confirmed cursor must equal the stored one byte for byte; a redelivery
 *    that disagrees is rejected instead of overwriting history.
 *
 * Every rejected batch carries the P2C reason as a typed code, so a caller can
 * tell a gap from a reordering from an unresolvable required event.
 *
 * @module
 */

import { createHash } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isInteger, isNonEmptyString, isRecord, type JsonValue } from './json.js';
import {
  MAX_BATCH_ENTRIES,
  SESSION_SCHEMA,
  GatewayError,
  isDetailRef,
  isGatewayError,
  isSessionId,
  isSha256,
  KNOWN_EVENT_KINDS,
  parseLogEntry,
  type EventBatch,
  type SessionLogEntry,
  type SnapshotPage,
  type SnapshotTask,
} from './gateway-wire.js';

/** Schema marker of one persisted replica document. */
export const REPLICA_DOCUMENT_VERSION = 1;
/** Default cap on one pull, matching the Gateway's server-side clamp. */
export const DEFAULT_MAX_ENTRIES = MAX_BATCH_ENTRIES;
/** Maximum simultaneous in-flight pulls across sessions. */
export const MAX_IN_FLIGHT_SESSIONS = 16;
/** Hard stop for a bootstrap that never reaches its last page. */
export const MAX_SNAPSHOT_PAGES = 4096;

/** One verified detail cached locally. */
export interface StoredDetail {
  readonly id: string;
  readonly sha256: string;
  readonly content: string;
}

/** Everything the replica persists for one session. */
export interface ReplicaState {
  readonly sessionId: string;
  readonly confirmedCursor: number;
  /** True when the ack for confirmedCursor has not been accepted yet. */
  readonly ackPending: boolean;
  readonly session: Record<string, JsonValue> | null;
  readonly tasks: readonly SnapshotTask[];
  readonly entries: readonly SessionLogEntry[];
  readonly details: readonly StoredDetail[];
}

/** Durable replica storage; one document per session. */
export interface ReplicaStore {
  /** Read one session document, or null when the replica never saw it. */
  load(sessionId: string): Promise<ReplicaState | null>;
  /** Replace one session document atomically (entries, cursor and flags together). */
  save(state: ReplicaState): Promise<void>;
  /** Session identities this store holds. */
  list(): Promise<readonly string[]>;
  /** Release handles. Idempotent. */
  close(): Promise<void>;
}

/** Failure classes raised by the replica. */
export type ReplicaErrorCode =
  | 'gap'
  | 'reordered'
  | 'in_batch_repeat'
  | 'oversized'
  | 'regressive_watermark'
  | 'false_empty'
  | 'foreign_session'
  | 'conflicting_duplicate'
  | 'unknown_required_kind'
  | 'required_host_event'
  | 'invalid_batch'
  | 'page_after_cursor'
  | 'page_next_cursor'
  | 'page_watermark'
  | 'page_no_progress'
  | 'page_flag'
  | 'page_regression'
  | 'page_gap'
  | 'page_oversized'
  | 'page_limit'
  | 'tasks_changed'
  | 'snapshot_invalid'
  | 'integrity_error'
  | 'busy'
  | 'offline'
  | 'stale_cursor'
  | 'timeout'
  | 'transport_error'
  | 'invalid_input'
  | 'store_error'
  | 'store_corrupt';

/** Raised for rejected batches, unusable stores, and offline reads. */
export class ReplicaError extends Error {
  readonly code: ReplicaErrorCode;
  /** Session the failure belongs to. */
  readonly sessionId: string | undefined;

  constructor(code: ReplicaErrorCode, message: string, options: { sessionId?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ReplicaError';
    this.code = code;
    this.sessionId = options.sessionId;
  }
}

/** Result of one pull. */
export interface PullReport {
  readonly confirmedCursor: number;
  readonly latestCursor: number;
  readonly inserted: number;
  readonly duplicates: number;
  /** True when the ack for this batch was accepted. */
  readonly acknowledged: boolean;
}

/** True when more entries are known to be waiting. */
export function hasMore(report: PullReport): boolean {
  return report.confirmedCursor < report.latestCursor;
}

/** What a detail read produced. */
export type DetailView =
  | { readonly state: 'verified'; readonly content: string; readonly sha256: string }
  | { readonly state: 'reconnect_required'; readonly message: string };

/** Detail reference: an id plus the optional digest pin from authenticated metadata. */
export interface DetailReference {
  readonly id: string;
  readonly sha256?: string;
}

/** Read-side operations the replica needs from a transport. */
export interface ReplicaTransport {
  eventsAfter(
    input: { sessionId: string; savedCursor: number; maxEntries?: number },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<EventBatch>;
  ackCursor(
    input: { sessionId: string; cursor: number },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void>;
  getSessionSnapshot(
    input: { sessionId: string; afterCursor: number; maxEntries: number },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<SnapshotPage>;
  getDetail(
    input: { sessionId: string; detailRef: string },
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ content: string }>;
}

/** Construction options for {@link SessionReplica}. */
export interface SessionReplicaOptions {
  readonly store: ReplicaStore;
  /** Absent or null means offline: cached reads still work, pulls fail. */
  readonly transport?: ReplicaTransport | null;
  readonly maxEntries?: number;
}

/** Empty replica state for a session the replica has not seen yet. */
export function emptyReplicaState(sessionId: string): ReplicaState {
  return {
    sessionId,
    confirmedCursor: 0,
    ackPending: false,
    session: null,
    tasks: [],
    entries: [],
    details: [],
  };
}

function hashContent(content: string): string {
  return createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
}

function sameEntry(left: SessionLogEntry, right: SessionLogEntry): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Validate one batch against the confirmed cursor, exactly as P2C does.
 *
 * @throws {ReplicaError} carrying one of the P2C rejection reasons.
 */
export function validateBatch(
  sessionId: string,
  savedCursor: number,
  maxEntries: number,
  batch: EventBatch,
): void {
  if (batch.entries.length > maxEntries) {
    throw new ReplicaError('oversized', 'Event batch carries more entries than the pull allowed', { sessionId });
  }
  const first = batch.entries[0];
  if (first !== undefined) {
    if (first.session_id !== sessionId) {
      throw new ReplicaError('foreign_session', 'Event batch belongs to another session', { sessionId });
    }
    if (first.session_cursor > savedCursor + 1) {
      throw new ReplicaError('gap', 'Event batch starts after a gap', { sessionId });
    }
    let previous = first.session_cursor - 1;
    for (const entry of batch.entries) {
      if (entry.session_id !== sessionId) {
        throw new ReplicaError('foreign_session', 'Event batch mixes sessions', { sessionId });
      }
      if (entry.session_cursor === previous) {
        throw new ReplicaError('in_batch_repeat', 'Event batch repeats a cursor', { sessionId });
      }
      if (entry.session_cursor !== previous + 1) {
        throw new ReplicaError('reordered', 'Event batch is out of cursor order', { sessionId });
      }
      if (!KNOWN_EVENT_KINDS.includes(entry.event_kind)) {
        throw new ReplicaError(
          'unknown_required_kind',
          "Event kind '" + entry.event_kind + "' is not part of this contract",
          { sessionId },
        );
      }
      if (entry.event_kind === 'host.event') {
        const payload = entry.payload;
        const optional = isRecord(payload) ? payload.optional : undefined;
        if (optional !== true) {
          throw new ReplicaError(
            'required_host_event',
            'A required host event is not supported by this build',
            { sessionId },
          );
        }
      }
      previous = entry.session_cursor;
    }
  }
  const last = batch.entries.at(-1)?.session_cursor ?? savedCursor;
  if (batch.latestCursor < Math.max(savedCursor, last)) {
    throw new ReplicaError('regressive_watermark', 'Event batch watermark moved backwards', { sessionId });
  }
  if (batch.entries.length === 0 && batch.latestCursor !== savedCursor) {
    throw new ReplicaError('false_empty', 'An empty batch claimed a newer watermark', { sessionId });
  }
}

/** What one page is validated against during a bootstrap. */
export interface SnapshotPageContext {
  readonly sessionId: string;
  /** Resume position the page was requested from. */
  readonly afterCursor: number;
  /** Page size the reply may not exceed. */
  readonly maxEntries: number;
  /** Tasks from an earlier page of the same bootstrap, when there is one. */
  readonly previousTasks?: readonly SnapshotTask[];
  /** Watermark of the previous page of the same bootstrap, when there is one. */
  readonly previousWatermark?: number;
}

/**
 * Validate one snapshot page against the freeze's section 7 invariants 1-6.
 *
 * The Gateway re-validates Core's page and fails closed with
 * gateway_unavailable, so a page that reaches a client has already passed
 * these checks once. Re-checking here keeps a compromised or version-skewed
 * peer from installing a hole, a half page, or a changed task history.
 *
 * @throws {ReplicaError} with the invariant-specific code.
 */
export function validateSnapshotPage(page: SnapshotPage, context: SnapshotPageContext): void {
  const { sessionId, afterCursor, maxEntries } = context;
  if (page.session.schema !== SESSION_SCHEMA || page.session.session_id !== sessionId) {
    throw new ReplicaError('snapshot_invalid', 'Snapshot metadata belongs to another session', { sessionId });
  }
  if (page.log.length > maxEntries) {
    throw new ReplicaError('page_oversized', 'Snapshot page exceeds the requested page size', { sessionId });
  }
  let expected = afterCursor + 1;
  for (const entry of page.log) {
    if (entry.session_id !== sessionId) {
      throw new ReplicaError('foreign_session', 'Snapshot page mixes sessions', { sessionId });
    }
    if (entry.session_cursor !== expected) {
      throw new ReplicaError('page_after_cursor', 'Snapshot page is not the range after_cursor + 1', {
        sessionId,
      });
    }
    expected += 1;
  }
  const last = page.log.at(-1)?.session_cursor ?? afterCursor;
  if (page.nextCursor !== last) {
    throw new ReplicaError('page_next_cursor', 'next_cursor is not the last returned cursor', { sessionId });
  }
  if (page.nextCursor > page.snapshotCursor) {
    throw new ReplicaError('page_next_cursor', 'next_cursor is beyond snapshot_cursor', { sessionId });
  }
  if (page.hasMore !== page.nextCursor < page.snapshotCursor) {
    throw new ReplicaError('page_flag', 'has_more disagrees with next_cursor and snapshot_cursor', { sessionId });
  }
  if (page.hasMore && page.nextCursor <= afterCursor) {
    throw new ReplicaError('page_no_progress', 'a continuable page did not advance next_cursor', { sessionId });
  }
  if (context.previousTasks !== undefined && !sameTasks(page.tasks, context.previousTasks)) {
    throw new ReplicaError('tasks_changed', 'Snapshot tasks changed during one bootstrap', { sessionId });
  }
  if (context.previousWatermark !== undefined && page.snapshotCursor < context.previousWatermark) {
    throw new ReplicaError('page_regression', 'snapshot_cursor regressed between pages', { sessionId });
  }
  validateSnapshotTasks(sessionId, page.tasks);
}

function sameTasks(left: readonly SnapshotTask[], right: readonly SnapshotTask[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function validateSnapshotTasks(sessionId: string, tasks: readonly SnapshotTask[]): void {
  if (tasks.length > MAX_BATCH_ENTRIES) {
    throw new ReplicaError('snapshot_invalid', 'Snapshot exceeds the task limit', { sessionId });
  }
  const taskIds = new Set<string>();
  const attemptIds = new Set<string>();
  for (const task of tasks) {
    if (task.task_id.length === 0 || taskIds.has(task.task_id)) {
      throw new ReplicaError('snapshot_invalid', 'Snapshot has an invalid or duplicate task identity', {
        sessionId,
      });
    }
    taskIds.add(task.task_id);
    for (const attempt of task.attempts) {
      if (attempt.attempt_id.length === 0 || attemptIds.has(attempt.attempt_id)) {
        throw new ReplicaError('snapshot_invalid', 'Snapshot has an invalid or duplicate attempt identity', {
          sessionId,
        });
      }
      attemptIds.add(attempt.attempt_id);
      if (attemptIds.size > MAX_BATCH_ENTRIES) {
        throw new ReplicaError('snapshot_invalid', 'Snapshot exceeds the attempt limit', { sessionId });
      }
    }
  }
}

/**
 * Validate the assembled prefix once the last page has been installed.
 *
 * Invariant 7: the prefix is contiguous from cursor 1 and its newest entry is
 * the page's watermark, so nothing between 1 and snapshot_cursor is missing.
 *
 * @throws {ReplicaError} page_gap or page_watermark.
 */
export function validateInstalledPrefix(
  sessionId: string,
  entries: readonly SessionLogEntry[],
  snapshotCursor: number,
): void {
  let previous = 0;
  for (const entry of entries) {
    if (entry.session_cursor !== previous + 1) {
      throw new ReplicaError('page_gap', 'Assembled snapshot prefix has a hole', { sessionId });
    }
    previous = entry.session_cursor;
  }
  if (previous !== snapshotCursor) {
    throw new ReplicaError('page_watermark', 'Assembled snapshot does not end at its watermark', { sessionId });
  }
}

/**
 * Project one entry into the task/attempt views the replica keeps.
 *
 * Task state follows task_state entries, attempt outcome follows attempt_state
 * entries, and a task first seen through another entry starts as queued.
 */
function projectEntry(tasks: SnapshotTask[], entry: SessionLogEntry): SnapshotTask[] {
  if (entry.task_id === undefined) return tasks;
  const taskId = entry.task_id;
  const index = tasks.findIndex((task) => task.task_id === taskId);
  const existing = index >= 0 ? tasks[index] : undefined;
  const attempts = [...(existing?.attempts ?? [])];
  let state = existing?.state ?? 'queued';
  const payload = isRecord(entry.payload) ? entry.payload : {};

  if (entry.event_kind === 'task_state' && typeof payload.state === 'string') {
    state = payload.state;
  }
  if (entry.event_kind === 'attempt_state' && entry.attempt_id !== undefined) {
    const outcome = typeof payload.outcome === 'string' ? payload.outcome : 'running';
    const attemptIndex = attempts.findIndex((attempt) => attempt.attempt_id === entry.attempt_id);
    if (attemptIndex >= 0) {
      attempts[attemptIndex] = { ...attempts[attemptIndex]!, outcome };
    } else {
      attempts.push({ attempt_id: entry.attempt_id, outcome, resumes_attempt_id: null });
    }
  }
  const next: SnapshotTask = { task_id: taskId, state, attempts };
  if (index >= 0) {
    const copy = [...tasks];
    copy[index] = next;
    return copy;
  }
  return [...tasks, next];
}

function mapTransportError(error: unknown, sessionId: string): ReplicaError {
  if (error instanceof ReplicaError) return error;
  if (isGatewayError(error)) {
    switch (error.code) {
      case 'disconnected':
      case 'gateway_unavailable':
        return new ReplicaError('offline', error.message, { sessionId, cause: error });
      case 'stale_cursor':
        return new ReplicaError('stale_cursor', error.message, { sessionId, cause: error });
      case 'timeout':
        return new ReplicaError('timeout', error.message, { sessionId, cause: error });
      case 'backpressure':
        return new ReplicaError('busy', error.message, { sessionId, cause: error });
      default:
        return new ReplicaError('transport_error', error.message, { sessionId, cause: error });
    }
  }
  return new ReplicaError('transport_error', error instanceof Error ? error.message : String(error), {
    sessionId,
    cause: error,
  });
}

/**
 * Persistent Session replica with one in-flight pull per session.
 *
 * A pull either commits a batch plus its cursor or changes nothing; an ack is
 * always sent after the commit and retried before the next pull when it failed.
 */
export class SessionReplica {
  readonly #store: ReplicaStore;
  readonly #transport: ReplicaTransport | null;
  readonly #maxEntries: number;
  readonly #active = new Set<string>();

  constructor(options: SessionReplicaOptions) {
    this.#store = options.store;
    this.#transport = options.transport ?? null;
    const max = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#maxEntries = Math.min(MAX_BATCH_ENTRIES, Math.max(1, max));
  }

  /** True while at least one pull is in flight. */
  get busy(): boolean {
    return this.#active.size > 0;
  }

  /** Pull at most one bounded batch, commit it, then acknowledge it. */
  async pull(sessionId: string, options?: { maxEntries?: number }): Promise<PullReport> {
    this.#assertSession(sessionId);
    return await this.#withFlight(sessionId, async () => {
      const transport = this.#requireTransport(sessionId);
      const state = (await this.#load(sessionId)) ?? emptyReplicaState(sessionId);
      const max = clampEntries(options?.maxEntries);
      return await this.#pullInFlight(transport, state, max);
    });
  }

  /**
   * Bootstrap a Session from snapshot pages, then pull its suffix.
   *
   * The first page replaces that Session's saved prefix in one write and every
   * continuation page appends in order, so an interrupted bootstrap leaves a
   * contiguous prefix rather than a hole. Only the last page leaves an
   * acknowledgement pending: a partially bootstrapped Session is never
   * reported to the server as caught up. A page sequence whose watermark is
   * below the confirmed cursor is refused before anything is written.
   */
  async recoverSnapshot(
    sessionId: string,
    options?: { maxEntries?: number; maxPageEntries?: number },
  ): Promise<PullReport> {
    this.#assertSession(sessionId);
    return await this.#withFlight(sessionId, async () => {
      const transport = this.#requireTransport(sessionId);
      // Page size is its own bound: one page must always fit one reply frame,
      // independent of how large the suffix pull is.
      const maxPageEntries = clampEntries(options?.maxPageEntries);
      const maxEntries = clampEntries(options?.maxEntries);
      const current = (await this.#load(sessionId)) ?? emptyReplicaState(sessionId);
      let after = 0;
      let pages = 0;
      let watermark: number | undefined;
      let tasks: readonly SnapshotTask[] | undefined;
      let entries: SessionLogEntry[] = [];
      let state: ReplicaState | undefined;
      let completed = false;
      while (pages < MAX_SNAPSHOT_PAGES) {
        let page: SnapshotPage;
        try {
          page = await transport.getSessionSnapshot({ sessionId, afterCursor: after, maxEntries: maxPageEntries });
        } catch (error) {
          throw mapTransportError(error, sessionId);
        }
        validateSnapshotPage(page, {
          sessionId,
          afterCursor: after,
          maxEntries: maxPageEntries,
          ...(tasks === undefined ? {} : { previousTasks: tasks }),
          ...(watermark === undefined ? {} : { previousWatermark: watermark }),
        });
        if (page.snapshotCursor < current.confirmedCursor) {
          throw new ReplicaError('page_regression', 'Snapshot page is older than the confirmed cursor', {
            sessionId,
          });
        }
        pages += 1;
        tasks = page.tasks;
        watermark = page.snapshotCursor;
        const assembled = pages === 1 ? [...page.log] : [...entries, ...page.log];
        // The assembled prefix is checked before the last page is persisted, so
        // a hole can never be written even once.
        if (!page.hasMore) validateInstalledPrefix(sessionId, assembled, page.snapshotCursor);
        entries = assembled;
        // One write per page: the first replaces the prefix, the rest append.
        // Intermediate pages never set ack_pending.
        state = {
          sessionId,
          confirmedCursor: page.nextCursor,
          ackPending: !page.hasMore && page.nextCursor > 0,
          session: page.session,
          tasks: page.tasks,
          entries,
          details: current.details,
        };
        await this.#save(state);
        after = page.nextCursor;
        if (!page.hasMore) {
          completed = true;
          break;
        }
      }
      if (state === undefined || watermark === undefined) {
        throw new ReplicaError('page_limit', 'Bootstrap returned no page', { sessionId });
      }
      if (!completed) {
        throw new ReplicaError('page_limit', 'Bootstrap never reached its last page', { sessionId });
      }
      return await this.#pullInFlight(transport, state, maxEntries);
    });
  }

  /** Read the confirmed cursor without any transport contact. */
  async confirmedCursor(sessionId: string): Promise<number> {
    this.#assertSession(sessionId);
    const state = await this.#load(sessionId);
    return state?.confirmedCursor ?? 0;
  }

  /** Read the persisted replica offline. */
  async read(sessionId: string): Promise<ReplicaState | null> {
    this.#assertSession(sessionId);
    return await this.#load(sessionId);
  }

  /** Session identities this replica holds. */
  async listSessions(): Promise<readonly string[]> {
    return await this.#store.list();
  }

  /**
   * Read verified detail: cache first, then Core, then reconnect_required.
   *
   * A digest that does not match the content is integrity_error; a corrupt
   * cache entry is refetched when a transport is available and reported when
   * offline.
   */
  async detail(
    sessionId: string,
    reference: DetailReference,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DetailView> {
    this.#assertSession(sessionId);
    if (!isDetailRef(reference.id)) {
      throw new ReplicaError('invalid_input', 'Detail reference must be a detail reference name', { sessionId });
    }
    if (reference.sha256 !== undefined && !isSha256(reference.sha256)) {
      throw new ReplicaError('integrity_error', 'Detail digest pin is not a SHA-256 value', { sessionId });
    }
    // Detail caching must not replace a newer confirmed prefix or its ack.
    return await this.#withFlight(sessionId, async () => {
      const state = (await this.#load(sessionId)) ?? emptyReplicaState(sessionId);
      const cached = findDetail(state.details, reference);
      if (cached !== undefined) {
        const digest = hashContent(cached.content);
        if (digest === cached.sha256 && (reference.sha256 === undefined || reference.sha256 === cached.sha256)) {
          return { state: 'verified', content: cached.content, sha256: cached.sha256 };
        }
      }
      if (this.#transport === null) {
        if (cached !== undefined) {
          throw new ReplicaError('integrity_error', 'Cached detail failed its digest check', { sessionId });
        }
        return { state: 'reconnect_required', message: 'reconnect required' };
      }
      const transport = this.#transport;
      let content: string;
      try {
        content = (await transport.getDetail({ sessionId, detailRef: reference.id }, options)).content;
      } catch (error) {
        const mapped = mapTransportError(error, sessionId);
        if (mapped.code === 'offline') {
          if (cached !== undefined) {
            throw new ReplicaError('integrity_error', 'Cached detail failed its digest check', { sessionId });
          }
          return { state: 'reconnect_required', message: 'reconnect required' };
        }
        throw mapped;
      }
      const digest = hashContent(content);
      if (reference.sha256 !== undefined && digest !== reference.sha256) {
        throw new ReplicaError('integrity_error', 'Detail content does not match its digest pin', { sessionId });
      }
      const details = [
        ...state.details.filter((entry) => entry.id !== reference.id),
        { id: reference.id, sha256: digest, content },
      ];
      await this.#save({ ...state, details });
      return { state: 'verified', content, sha256: digest };
    });
  }

  /** Close the store. Idempotent. */
  async close(): Promise<void> {
    await this.#store.close();
  }

  // ------------------------------------------------------------- internals

  async #pullInFlight(transport: ReplicaTransport, state: ReplicaState, max: number): Promise<PullReport> {
    let acknowledged = true;
    // A previous pull committed but could not acknowledge: re-ack before
    // pulling, so Core's advisory bookkeeping catches up without a duplicate.
    if (state.ackPending && state.confirmedCursor > 0) {
      try {
        await transport.ackCursor({ sessionId: state.sessionId, cursor: state.confirmedCursor });
        state = { ...state, ackPending: false };
        await this.#save(state);
      } catch (error) {
        const mapped = mapTransportError(error, state.sessionId);
        if (mapped.code !== 'offline' && mapped.code !== 'timeout') throw mapped;
        acknowledged = false;
      }
    }
    let batch: EventBatch;
    try {
      batch = await transport.eventsAfter({
        sessionId: state.sessionId,
        savedCursor: state.confirmedCursor,
        maxEntries: max,
      });
    } catch (error) {
      throw mapTransportError(error, state.sessionId);
    }
    validateBatch(state.sessionId, state.confirmedCursor, max, batch);
    const applied = this.#apply(state, batch);
    // One atomic write: entries, projected views and the confirmed cursor.
    if (applied.inserted > 0) await this.#save(applied.state);
    if (applied.inserted > 0) {
      try {
        await transport.ackCursor({ sessionId: state.sessionId, cursor: applied.state.confirmedCursor });
        await this.#save({ ...applied.state, ackPending: false });
      } catch (error) {
        const mapped = mapTransportError(error, state.sessionId);
        if (mapped.code !== 'offline' && mapped.code !== 'timeout') throw mapped;
        acknowledged = false;
      }
    }
    return {
      confirmedCursor: applied.state.confirmedCursor,
      latestCursor: batch.latestCursor,
      inserted: applied.inserted,
      duplicates: applied.duplicates,
      acknowledged,
    };
  }

  #apply(
    state: ReplicaState,
    batch: EventBatch,
  ): { state: ReplicaState; inserted: number; duplicates: number } {
    let confirmed = state.confirmedCursor;
    let inserted = 0;
    let duplicates = 0;
    const entries = [...state.entries];
    let tasks = [...state.tasks];
    for (const entry of batch.entries) {
      if (entry.session_cursor <= confirmed) {
        const stored = entries.find((candidate) => candidate.session_cursor === entry.session_cursor);
        if (stored === undefined || !sameEntry(stored, entry)) {
          throw new ReplicaError(
            'conflicting_duplicate',
            'Redelivery conflicts with saved history at cursor ' + String(entry.session_cursor),
            { sessionId: state.sessionId },
          );
        }
        duplicates += 1;
        continue;
      }
      entries.push(entry);
      tasks = projectEntry(tasks, entry);
      inserted += 1;
      confirmed = entry.session_cursor;
    }
    return {
      state: {
        ...state,
        confirmedCursor: confirmed,
        ackPending: inserted > 0,
        tasks,
        entries,
      },
      inserted,
      duplicates,
    };
  }

  #assertSession(sessionId: string): void {
    if (!isSessionId(sessionId)) {
      throw new ReplicaError('invalid_input', 'sessionId must be a Core session identity');
    }
  }

  #requireTransport(sessionId: string): ReplicaTransport {
    const transport = this.#transport;
    if (transport === null) {
      throw new ReplicaError('offline', 'The replica has no transport; reconnect required', { sessionId });
    }
    return transport;
  }

  async #load(sessionId: string): Promise<ReplicaState | null> {
    try {
      return await this.#store.load(sessionId);
    } catch (error) {
      if (error instanceof ReplicaError) throw error;
      throw new ReplicaError('store_error', 'Cannot read replica state: ' + String(error), {
        sessionId,
        cause: error,
      });
    }
  }

  async #save(state: ReplicaState): Promise<void> {
    try {
      await this.#store.save(state);
    } catch (error) {
      if (error instanceof ReplicaError) throw error;
      throw new ReplicaError('store_error', 'Cannot commit replica state: ' + String(error), {
        sessionId: state.sessionId,
        cause: error,
      });
    }
  }

  async #withFlight<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    if (this.#active.has(sessionId)) {
      throw new ReplicaError('busy', 'A pull is already in flight for this session', { sessionId });
    }
    if (this.#active.size >= MAX_IN_FLIGHT_SESSIONS) {
      throw new ReplicaError('busy', 'Too many sessions are being pulled at once', { sessionId });
    }
    this.#active.add(sessionId);
    try {
      return await run();
    } finally {
      this.#active.delete(sessionId);
    }
  }
}

function clampEntries(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_ENTRIES;
  if (!isInteger(value, 1, MAX_BATCH_ENTRIES)) return DEFAULT_MAX_ENTRIES;
  return value;
}

function findDetail(details: readonly StoredDetail[], reference: DetailReference): StoredDetail | undefined {
  const found = details.filter((entry) => entry.id === reference.id);
  return found.at(-1);
}

/**
 * In-memory replica store, for tests and hosts without durable storage.
 */
export class MemoryReplicaStore implements ReplicaStore {
  readonly #documents = new Map<string, ReplicaState>();
  #closed = false;

  async load(sessionId: string): Promise<ReplicaState | null> {
    this.#assertOpen();
    const value = this.#documents.get(sessionId);
    return value === undefined ? null : cloneState(value);
  }

  async save(state: ReplicaState): Promise<void> {
    this.#assertOpen();
    this.#documents.set(state.sessionId, cloneState(state));
  }

  async list(): Promise<readonly string[]> {
    this.#assertOpen();
    return [...this.#documents.keys()];
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) throw new ReplicaError('store_error', 'Replica store is closed');
  }
}

function cloneState(state: ReplicaState): ReplicaState {
  return JSON.parse(JSON.stringify(state)) as ReplicaState;
}

/**
 * Durable replica store: one JSON document per session.
 *
 * A save writes a temporary sibling, syncs it, and renames it over the live
 * document, so a crash leaves either the previous state or the new one and
 * never a half-applied batch.
 */
export class FileReplicaStore implements ReplicaStore {
  readonly directory: string;
  #closed = false;

  constructor(directory: string) {
    if (!isNonEmptyString(directory)) {
      throw new ReplicaError('store_error', 'Replica directory must be a non-empty path');
    }
    this.directory = directory;
  }

  async load(sessionId: string): Promise<ReplicaState | null> {
    this.#assertOpen();
    let text: string;
    try {
      text = await readFile(this.#pathFor(sessionId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new ReplicaError('store_error', 'Cannot read replica document: ' + String(error), { sessionId });
    }
    return parseDocument(text, sessionId);
  }

  async save(state: ReplicaState): Promise<void> {
    this.#assertOpen();
    const document = JSON.stringify({ version: REPLICA_DOCUMENT_VERSION, ...state }, undefined, 0);
    const target = this.#pathFor(state.sessionId);
    const temporary = target + '.' + String(process.pid) + '.tmp';
    try {
      await mkdir(this.directory, { recursive: true });
      const handle = await open(temporary, 'w');
      try {
        await handle.writeFile(document, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new ReplicaError('store_error', 'Cannot commit replica document: ' + String(error), {
        sessionId: state.sessionId,
      });
    }
  }

  async list(): Promise<readonly string[]> {
    this.#assertOpen();
    try {
      const entries = await readdir(this.directory);
      return entries.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ReplicaError('store_error', 'Cannot list replica directory: ' + String(error));
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) throw new ReplicaError('store_error', 'Replica store is closed');
  }

  #pathFor(sessionId: string): string {
    if (!isSessionId(sessionId)) {
      throw new ReplicaError('invalid_input', 'sessionId must be a Core session identity');
    }
    return join(this.directory, sessionId + '.json');
  }
}

function parseDocument(text: string, sessionId: string): ReplicaState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ReplicaError('store_corrupt', 'Replica document is not JSON: ' + String(error), { sessionId });
  }
  if (!isRecord(parsed) || parsed.version !== REPLICA_DOCUMENT_VERSION) {
    throw new ReplicaError('store_corrupt', 'Replica document has an unsupported shape', { sessionId });
  }
  if (parsed.sessionId !== sessionId) {
    throw new ReplicaError('store_corrupt', 'Replica document belongs to another session', { sessionId });
  }
  if (!isInteger(parsed.confirmedCursor, 0)) {
    throw new ReplicaError('store_corrupt', 'Replica cursor is not a non-negative integer', { sessionId });
  }
  if (typeof parsed.ackPending !== 'boolean') {
    throw new ReplicaError('store_corrupt', 'Replica ack flag is not a boolean', { sessionId });
  }
  const entries = parsed.entries;
  if (!Array.isArray(entries)) {
    throw new ReplicaError('store_corrupt', 'Replica entries are not an array', { sessionId });
  }
  const tasks = parsed.tasks;
  if (!Array.isArray(tasks)) {
    throw new ReplicaError('store_corrupt', 'Replica tasks are not an array', { sessionId });
  }
  const details = parsed.details;
  if (!Array.isArray(details)) {
    throw new ReplicaError('store_corrupt', 'Replica details are not an array', { sessionId });
  }
  const parsedEntries = entries.map((entry) => {
    try {
      return parseLogEntry(entry);
    } catch (error) {
      throw new ReplicaError('store_corrupt', 'Replica entry is malformed: ' + String(error), { sessionId });
    }
  });
  const lastCursor = parsedEntries.at(-1)?.session_cursor ?? 0;
  if (parsed.confirmedCursor !== lastCursor) {
    throw new ReplicaError('store_corrupt', 'Replica cursor does not match its entries', { sessionId });
  }
  return {
    sessionId,
    confirmedCursor: parsed.confirmedCursor,
    ackPending: parsed.ackPending,
    session: isRecord(parsed.session) ? (parsed.session as Record<string, JsonValue>) : null,
    tasks: tasks as SnapshotTask[],
    entries: parsedEntries,
    details: details as StoredDetail[],
  };
}

