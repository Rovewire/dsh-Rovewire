/**
 * Replica conformance against the P2C fixture.
 *
 * The fixture (crates/replica/fixtures/replica-sync-v1.json, copied verbatim
 * from feat/r1-replica-client) is the cross-implementation contract, so these
 * tests drive the TypeScript replica with exactly the batches it describes:
 * snapshot then suffix, incremental pulls with duplicates, the rejected
 * batches and their reasons, a lost ack, a crash before commit, offline reads,
 * detail digests, and pagination across a snapshot boundary.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { JsonValue } from '../src/json.js';
import { GatewayError, type EventBatch, type SessionLogEntry, type SessionSnapshot } from '../src/gateway-wire.js';
import {
  FileReplicaStore,
  MemoryReplicaStore,
  ReplicaError,
  SessionReplica,
  validateBatch,
  type ReplicaState,
  type ReplicaStore,
  type ReplicaTransport,
} from '../src/session-replica.js';

const FIXTURE_URL = new URL('../../tests/fixtures/replica-sync-v1.json', import.meta.url);

interface IncrementalStep {
  after: number;
  max: number;
  delivered: number[];
  latest: number;
  confirmed: number;
  inserted: number;
  duplicates: number;
  ack: number | null;
}

interface RejectedCase {
  reason: string;
  max: number;
  delivered: number[];
  latest: number;
  replace_session_id?: string;
  replace_first_payload?: Record<string, unknown>;
  replace_first_kind?: string;
}

interface Fixture {
  contract_version: number;
  session: { session_id: string };
  snapshot: {
    schema: string;
    session: Record<string, unknown>;
    tasks: SessionSnapshot['tasks'];
    log: SessionLogEntry[];
    snapshot_cursor: number;
  };
  suffix: SessionLogEntry[];
  incremental: IncrementalStep[];
  rejected_after_four: RejectedCase[];
  snapshot_then_suffix: { max: number; delivered: number[]; trace: string[]; confirmed: number };
  crash_before_commit: { delivered: number[]; latest: number; confirmed_after_reopen: number; cursors_after_reopen: number[]; acks: number[] };
  lost_ack: { delivered: number[]; latest: number; cursor_after_failure: number; resume_batch: number[]; resume_trace: string[] };
  offline: { confirmed: number; cursors: number[]; tasks: SessionSnapshot['tasks']; uncached_message: string };
  detail: { session_cursor: number; reference: { id: string; sha256: string }; plain_summary: string; verified_utf8: string; tampered_utf8: string; expected_on_bad_digest: string };
}

async function loadFixture(): Promise<Fixture> {
  return JSON.parse(await readFile(FIXTURE_URL, 'utf8')) as Fixture;
}

/** Scripted in-memory Core implementing the four read-side operations. */
class ScriptedTransport implements ReplicaTransport {
  readonly entries: SessionLogEntry[];
  readonly snapshot: SessionSnapshot;
  readonly calls: string[] = [];
  readonly acks: number[] = [];
  failAckOnce = false;
  delayMs = 0;
  nextBatch: EventBatch | undefined;
  detailContent: string;
  latestOverride: number | undefined;

  constructor(fixture: Fixture) {
    this.entries = [...fixture.snapshot.log, ...fixture.suffix];
    this.snapshot = {
      schema: fixture.snapshot.schema,
      session: fixture.snapshot.session as Record<string, JsonValue>,
      tasks: fixture.snapshot.tasks,
      log: fixture.snapshot.log,
      snapshotCursor: fixture.snapshot.snapshot_cursor,
    };
    this.detailContent = fixture.detail.verified_utf8;
  }

  entryAt(cursor: number): SessionLogEntry {
    const found = this.entries.find((entry) => entry.session_cursor === cursor);
    if (found === undefined) throw new Error('fixture has no cursor ' + String(cursor));
    return found;
  }

  async eventsAfter(input: { sessionId: string; savedCursor: number; maxEntries?: number }): Promise<EventBatch> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const max = input.maxEntries ?? 256;
    this.calls.push('events:' + String(input.savedCursor) + ':' + String(max));
    const override = this.nextBatch;
    if (override !== undefined) {
      this.nextBatch = undefined;
      return override;
    }
    const entries = this.entries.filter((entry) => entry.session_cursor > input.savedCursor).slice(0, max);
    return { entries, latestCursor: this.latestOverride ?? this.entries.length };
  }

  async ackCursor(input: { sessionId: string; cursor: number }): Promise<void> {
    this.calls.push('ack:' + String(input.cursor));
    if (this.failAckOnce) {
      this.failAckOnce = false;
      throw new GatewayError('disconnected', 'ack was lost');
    }
    this.acks.push(input.cursor);
  }

  async getSessionSnapshot(): Promise<SessionSnapshot> {
    this.calls.push('snapshot');
    return this.snapshot;
  }

  async getDetail(): Promise<{ content: string }> {
    this.calls.push('detail');
    return { content: this.detailContent };
  }

  /** Build one batch from fixture cursors. */
  batch(cursors: readonly number[], latest: number): EventBatch {
    return { entries: cursors.map((cursor) => this.entryAt(cursor)), latestCursor: latest };
  }
}

/** Store wrapper that records every commit so ordering can be asserted. */
class SpyStore implements ReplicaStore {
  readonly inner: ReplicaStore;
  readonly trace: string[] = [];

  constructor(inner: ReplicaStore) {
    this.inner = inner;
  }

  async load(sessionId: string): Promise<ReplicaState | null> {
    return await this.inner.load(sessionId);
  }

  async save(state: ReplicaState): Promise<void> {
    this.trace.push('save:' + String(state.confirmedCursor) + ':' + String(state.entries.length));
    await this.inner.save(state);
  }

  async list(): Promise<readonly string[]> {
    return await this.inner.list();
  }

  async close(): Promise<void> {
    await this.inner.close();
  }
}

function replicaFor(transport: ReplicaTransport | null, store: ReplicaStore = new MemoryReplicaStore()): SessionReplica {
  return new SessionReplica({ store, transport });
}

test('snapshot install resumes strictly after the watermark', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const replica = replicaFor(transport);
  const report = await replica.recoverSnapshot(fixture.session.session_id, { maxEntries: fixture.snapshot_then_suffix.max });
  assert.deepEqual(transport.calls, fixture.snapshot_then_suffix.trace);
  assert.deepEqual(
    report.confirmedCursor,
    fixture.snapshot_then_suffix.confirmed,
  );
  assert.deepEqual(
    report.confirmedCursor,
    fixture.snapshot_then_suffix.delivered.at(-1),
  );
  assert.equal(report.inserted, 2);
  assert.equal(report.duplicates, 0);
  assert.equal(report.acknowledged, true);
});

test('incremental pulls match the fixture report fields and acks', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const replica = replicaFor(transport);
  for (const step of fixture.incremental) {
    transport.nextBatch = transport.batch(step.delivered, step.latest);
    const report = await replica.pull(fixture.session.session_id, { maxEntries: step.max });
    assert.equal(report.confirmedCursor, step.confirmed, 'confirmed after ' + String(step.after));
    assert.equal(report.inserted, step.inserted, 'inserted after ' + String(step.after));
    assert.equal(report.duplicates, step.duplicates, 'duplicates after ' + String(step.after));
    if (step.ack === null) {
      assert.equal(transport.acks.includes(step.confirmed), true);
    } else {
      assert.equal(transport.acks.at(-1), step.ack);
    }
  }
  const state = await replica.read(fixture.session.session_id);
  assert.equal(state?.confirmedCursor, 9);
  assert.deepEqual(state?.entries.map((entry) => entry.session_cursor), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('rejected batches surface their P2C reason and change nothing', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const replica = replicaFor(transport);
  const sessionId = fixture.session.session_id;
  for (let index = 0; index < 4; index += 1) {
    const entry = transport.entryAt(index + 1);
    transport.nextBatch = { entries: [entry], latestCursor: 9 };
    await replica.pull(sessionId, { maxEntries: 1 });
  }
  const before = await replica.read(sessionId);
  assert.equal(before?.confirmedCursor, 4);
  for (const rejected of fixture.rejected_after_four) {
    const entries = rejected.delivered.map((cursor) => {
      const source = transport.entryAt(cursor);
      return { ...source };
    });
    if (rejected.replace_session_id !== undefined && entries[0] !== undefined) {
      entries[0] = { ...entries[0], session_id: rejected.replace_session_id };
    }
    if (rejected.replace_first_payload !== undefined && entries[0] !== undefined) {
      entries[0] = { ...entries[0], payload: rejected.replace_first_payload as JsonValue };
    }
    if (rejected.replace_first_kind !== undefined && entries[0] !== undefined) {
      entries[0] = { ...entries[0], event_kind: rejected.replace_first_kind };
    }
    transport.nextBatch = { entries, latestCursor: rejected.latest };
    await assert.rejects(
      replica.pull(sessionId, { maxEntries: rejected.max }),
      (error: unknown) => {
        assert.ok(error instanceof ReplicaError, 'expected a replica error for ' + rejected.reason);
        assert.equal(error.code, rejected.reason);
        return true;
      },
    );
    const after = await replica.read(sessionId);
    assert.equal(after?.confirmedCursor, 4, 'state must not move for ' + rejected.reason);
  }
});

test('a lost ack is retried before the next pull and never duplicates', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const store = new MemoryReplicaStore();
  const replica = replicaFor(transport, store);
  const sessionId = fixture.session.session_id;
  transport.nextBatch = transport.batch(fixture.lost_ack.delivered, fixture.lost_ack.latest);
  transport.failAckOnce = true;
  const first = await replica.pull(sessionId, { maxEntries: 2 });
  assert.equal(first.confirmedCursor, fixture.lost_ack.cursor_after_failure);
  assert.equal(first.inserted, 2);
  assert.equal(first.acknowledged, false);
  const pending = await replica.read(sessionId);
  assert.equal(pending?.ackPending, true);

  transport.nextBatch = transport.batch(fixture.lost_ack.resume_batch, fixture.lost_ack.latest);
  transport.calls.length = 0;
  const second = await replica.pull(sessionId, { maxEntries: 2 });
  assert.deepEqual(transport.calls, fixture.lost_ack.resume_trace);
  assert.equal(second.inserted, 2);
  assert.equal(second.duplicates, 0);
  assert.equal(second.confirmedCursor, 4);
});

test('a crash before commit leaves no entries, no cursor and no ack', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const store = new ReplicaStoreThatFails();
  const replica = replicaFor(transport, store);
  const sessionId = fixture.session.session_id;
  transport.nextBatch = transport.batch(fixture.crash_before_commit.delivered, fixture.crash_before_commit.latest);
  await assert.rejects(replica.pull(sessionId, { maxEntries: 2 }), (error: unknown) => {
    assert.ok(error instanceof ReplicaError);
    assert.equal(error.code, 'store_error');
    return true;
  });
  assert.deepEqual(transport.acks, fixture.crash_before_commit.acks);
  const reopened = replicaFor(transport, new MemoryReplicaStore());
  const state = await reopened.read(sessionId);
  assert.equal(state, null);
  assert.equal(await reopened.confirmedCursor(sessionId), fixture.crash_before_commit.confirmed_after_reopen);
});

class ReplicaStoreThatFails implements ReplicaStore {
  async load(): Promise<ReplicaState | null> {
    return null;
  }

  async save(): Promise<void> {
    throw new Error('disk full');
  }

  async list(): Promise<readonly string[]> {
    return [];
  }

  async close(): Promise<void> {
    return;
  }
}

test('the durable replica is readable offline with its projected tasks', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const store = new MemoryReplicaStore();
  const online = replicaFor(transport, store);
  for (let index = 0; index < 5; index += 1) {
    await online.pull(fixture.session.session_id, { maxEntries: 2 });
  }
  const offline = replicaFor(null, store);
  const state = await offline.read(fixture.session.session_id);
  assert.equal(state?.confirmedCursor, fixture.offline.confirmed);
  assert.deepEqual(state?.entries.map((entry) => entry.session_cursor), fixture.offline.cursors);
  assert.deepEqual(state?.tasks, fixture.offline.tasks);
  await assert.rejects(offline.pull(fixture.session.session_id), (error: unknown) => {
    assert.ok(error instanceof ReplicaError);
    assert.equal(error.code, 'offline');
    return true;
  });
  const detail = await offline.detail(fixture.session.session_id, {
    id: fixture.detail.reference.id,
    sha256: fixture.detail.reference.sha256,
  });
  assert.equal(detail.state, 'reconnect_required');
  assert.equal(detail.state === 'reconnect_required' ? detail.message : '', fixture.offline.uncached_message);
});

test('detail content is verified against its digest pin', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const store = new MemoryReplicaStore();
  const replica = replicaFor(transport, store);
  const sessionId = fixture.session.session_id;
  const reference = { id: fixture.detail.reference.id, sha256: fixture.detail.reference.sha256 };
  const verified = await replica.detail(sessionId, reference);
  assert.equal(verified.state, 'verified');
  assert.equal(verified.state === 'verified' ? verified.content : '', fixture.detail.verified_utf8);

  const cached = await replica.detail(sessionId, reference);
  assert.equal(cached.state, 'verified');
  assert.equal(transport.calls.filter((call) => call === 'detail').length, 1);

  const offline = replicaFor(null, store);
  const cachedOffline = await offline.detail(sessionId, reference);
  assert.equal(cachedOffline.state, 'verified');

  transport.detailContent = fixture.detail.tampered_utf8;
  const tampered = replicaFor(transport, new MemoryReplicaStore());
  await assert.rejects(tampered.detail(sessionId, reference), (error: unknown) => {
    assert.ok(error instanceof ReplicaError);
    assert.equal(error.code, fixture.detail.expected_on_bad_digest);
    return true;
  });
});

test('events and the confirmed cursor commit in one write, before the ack', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const spy = new SpyStore(new MemoryReplicaStore());
  const replica = replicaFor(transport, spy);
  const order: string[] = [];
  const originalSave = spy.save.bind(spy);
  spy.save = async (state: ReplicaState): Promise<void> => {
    order.push('save:' + String(state.confirmedCursor) + ':' + String(state.entries.length));
    await originalSave(state);
  };
  const originalAck = transport.ackCursor.bind(transport);
  transport.ackCursor = async (input: { sessionId: string; cursor: number }): Promise<void> => {
    order.push('ack:' + String(input.cursor));
    await originalAck(input);
  };
  await replica.pull(fixture.session.session_id, { maxEntries: 2 });
  assert.equal(order[0], 'save:2:2');
  assert.equal(order[1], 'ack:2');
  const state = await replica.read(fixture.session.session_id);
  assert.equal(state?.confirmedCursor, 2);
  assert.equal(state?.entries.length, 2);
  assert.equal(state?.ackPending, false);
});

test('a snapshot cannot move the confirmed cursor backwards', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const replica = replicaFor(transport);
  await replica.pull(fixture.session.session_id, { maxEntries: 256 });
  await assert.rejects(replica.recoverSnapshot(fixture.session.session_id), (error: unknown) => {
    assert.ok(error instanceof ReplicaError);
    assert.equal(error.code, 'snapshot_regression');
    return true;
  });
});

test('only one pull per session may be in flight', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  transport.delayMs = 30;
  const replica = replicaFor(transport);
  const first = replica.pull(fixture.session.session_id, { maxEntries: 2 });
  await assert.rejects(replica.pull(fixture.session.session_id, { maxEntries: 2 }), (error: unknown) => {
    assert.ok(error instanceof ReplicaError);
    assert.equal(error.code, 'busy');
    return true;
  });
  await first;
});

test('snapshot plus paginated suffix leaves no gap and no duplicate', async () => {
  const fixture = await loadFixture();
  const transport = new ScriptedTransport(fixture);
  const replica = replicaFor(transport);
  const sessionId = fixture.session.session_id;
  await replica.recoverSnapshot(sessionId, { maxEntries: 2 });
  const seen: number[] = [];
  for (let index = 0; index < 4; index += 1) {
    const report = await replica.pull(sessionId, { maxEntries: 2 });
    if (report.inserted === 0) break;
    const state = await replica.read(sessionId);
    for (const entry of state?.entries ?? []) {
      if (!seen.includes(entry.session_cursor)) seen.push(entry.session_cursor);
    }
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(await replica.confirmedCursor(sessionId), 9);
});

test('the file store keeps the replica across instances', async () => {
  const fixture = await loadFixture();
  const directory = await mkdtemp(join(tmpdir(), 'rovewire-replica-'));
  try {
    const transport = new ScriptedTransport(fixture);
    const first = new SessionReplica({ store: new FileReplicaStore(directory), transport });
    await first.pull(fixture.session.session_id, { maxEntries: 3 });
    await first.close();
    const reopened = new SessionReplica({ store: new FileReplicaStore(directory), transport: null });
    const state = await reopened.read(fixture.session.session_id);
    assert.equal(state?.confirmedCursor, 3);
    assert.deepEqual(state?.entries.map((entry) => entry.session_cursor), [1, 2, 3]);
    assert.deepEqual(await reopened.listSessions(), [fixture.session.session_id]);
    await reopened.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('batch validation rejects a foreign session before it is stored', () => {
  const entry: SessionLogEntry = {
    schema: 'roverire.session-event.v1',
    session_id: '00000000-0000-4000-8000-000000000099',
    session_cursor: 1,
    event_kind: 'user_input',
    occurred_at: 1,
    payload: { text: 'x' },
  };
  assert.throws(
    () => validateBatch('00000000-0000-4000-8000-000000000010', 0, 2, { entries: [entry], latestCursor: 1 }),
    (error: unknown) => error instanceof ReplicaError && error.code === 'foreign_session',
  );
});
