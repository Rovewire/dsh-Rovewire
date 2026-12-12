/**
 * Storage adapters: persistence, record validation, and per-record isolation.
 *
 * The invariant under test is that a stored row is either completely canonical
 * or visibly rejected. Nothing in between is allowed to reach a peer.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CordisKvRequestStore,
  FileRequestStore,
  MemoryRequestStore,
  parseRequestBinding,
  REQUEST_STORE_DESCRIPTOR,
  StorageError,
  type KvDescriptor,
  type KvUnit,
  type RequestBinding,
  type StorageHub,
} from '../src/storage.js';

const REQUEST_ID = 'd'.repeat(32);
const OTHER_ID = 'e'.repeat(32);
const WORKER_ID = 'b'.repeat(64);
const INPUT_DIGEST = 'c'.repeat(64);

function binding(overrides: Partial<RequestBinding> = {}): RequestBinding {
  return {
    requestId: REQUEST_ID,
    workerId: WORKER_ID,
    inputDigest: INPUT_DIGEST,
    state: 'pending',
    ...overrides,
  };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-storage-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function expectStorageError(fn: () => unknown, code: string, field?: string): void {
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof StorageError &&
      error.code === code &&
      (field === undefined || error.field === field),
  );
}

test('memory store round-trips a binding and removes it', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  assert.deepEqual(await store.read(REQUEST_ID), binding());
  assert.equal(await store.read(OTHER_ID), null);
  await store.remove(REQUEST_ID);
  assert.equal(await store.read(REQUEST_ID), null);
  await store.close();
  await assert.rejects(
    store.read(REQUEST_ID),
    (error: unknown) => error instanceof StorageError && error.code === 'store_closed',
  );
});

test('memory store hands out copies so callers cannot mutate stored state', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  const first = await store.read(REQUEST_ID);
  assert.ok(first);
  (first as { state: string }).state = 'exited';
  assert.equal((await store.read(REQUEST_ID))?.state, 'pending');
});

test('all optional fields survive a round trip', async () => {
  const store = new MemoryRequestStore();
  const full = binding({
    state: 'running',
    cursor: 'cursor-7',
    cancellation: { requested: true, requestedAt: 1_700_000_000_000, acknowledged: false },
    artifacts: [
      { artifactId: 'report', offset: 1024, digest: INPUT_DIGEST, totalBytes: 4096 },
      { artifactId: 'log', offset: 0, digest: INPUT_DIGEST },
    ],
  });
  await store.write(full);
  assert.deepEqual(await store.read(REQUEST_ID), full);
});

test('writes are rejected before a malformed binding can be stored', async () => {
  const store = new MemoryRequestStore();
  for (const bad of [
    binding({ workerId: 'short' }),
    binding({ inputDigest: 'C'.repeat(64) }),
    binding({ state: 'exploded' as RequestBinding['state'] }),
    binding({ cursor: 'has space' }),
    binding({ cursor: '' }),
  ]) {
    await assert.rejects(store.write(bad), (error: unknown) => error instanceof StorageError);
  }
  assert.equal(await store.read(REQUEST_ID), null);
});

test('record validation names the offending field', () => {
  expectStorageError(() => parseRequestBinding(null, REQUEST_ID), 'binding_invalid', 'record');
  expectStorageError(() => parseRequestBinding([], REQUEST_ID), 'binding_invalid', 'record');
  expectStorageError(() => parseRequestBinding(binding({ requestId: OTHER_ID }), REQUEST_ID), 'binding_invalid', 'requestId');
  expectStorageError(() => parseRequestBinding(binding({ workerId: 'x' }), REQUEST_ID), 'binding_invalid', 'workerId');
  expectStorageError(() => parseRequestBinding(binding({ inputDigest: 'x' }), REQUEST_ID), 'binding_invalid', 'inputDigest');
  expectStorageError(
    () => parseRequestBinding({ ...binding(), state: 'exploded' }, REQUEST_ID),
    'binding_invalid',
    'state',
  );
  expectStorageError(
    () => parseRequestBinding({ ...binding(), cursor: 'bad cursor' }, REQUEST_ID),
    'binding_invalid',
    'cursor',
  );
  expectStorageError(
    () => parseRequestBinding({ ...binding(), cancellation: { requested: false } }, REQUEST_ID),
    'binding_invalid',
    'cancellation.requested',
  );
  expectStorageError(
    () => parseRequestBinding({ ...binding(), cancellation: { requested: true, requestedAt: -1, acknowledged: true } }, REQUEST_ID),
    'binding_invalid',
    'cancellation.requestedAt',
  );
  expectStorageError(
    () => parseRequestBinding({ ...binding(), artifacts: [{ artifactId: 'Report', offset: 0, digest: INPUT_DIGEST }] }, REQUEST_ID),
    'binding_invalid',
    'artifacts[0].artifactId',
  );
  expectStorageError(
    () => parseRequestBinding({ ...binding(), artifacts: [{ artifactId: 'report', offset: -1, digest: INPUT_DIGEST }] }, REQUEST_ID),
    'binding_invalid',
    'artifacts[0].offset',
  );
  expectStorageError(
    () => parseRequestBinding({ ...binding(), artifacts: [{ artifactId: 'report', offset: 5, digest: INPUT_DIGEST, totalBytes: 4 }] }, REQUEST_ID),
    'binding_invalid',
    'artifacts[0].offset',
  );
});

test('pre-acceptance evidence requires an acknowledged terminal cancellation', () => {
  const cancellation = { requested: true, requestedAt: 1, acknowledged: true, terminalConfirmed: true, beforeAcceptance: true };
  const row = { ...binding(), cancellation };
  assert.deepEqual(parseRequestBinding(row, REQUEST_ID), row);
  for (const change of [{ terminalConfirmed: undefined }, { beforeAcceptance: false }, { beforeAcceptance: 'true' }]) {
    expectStorageError(
      () => parseRequestBinding({ ...row, cancellation: { ...cancellation, ...change } }, REQUEST_ID),
      'binding_invalid',
      'cancellation.beforeAcceptance',
    );
  }
});

test('file store persists across instances', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'nested', 'store.json');
    const first = new FileRequestStore(path);
    await first.write(binding({ state: 'running', cursor: 'c1' }));
    await first.close();

    const second = new FileRequestStore(path);
    const restored = await second.read(REQUEST_ID);
    assert.equal(restored?.state, 'running');
    assert.equal(restored?.cursor, 'c1');
    await second.remove(REQUEST_ID);
    await second.close();

    const third = new FileRequestStore(path);
    assert.equal(await third.read(REQUEST_ID), null);
    await third.close();
  });
});

test('a corrupt document is reported instead of being silently emptied', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'store.json');
    await writeFile(path, '{ not json', 'utf8');
    const store = new FileRequestStore(path);
    await assert.rejects(store.read(REQUEST_ID), (error: unknown) => error instanceof StorageError && error.code === 'store_corrupt');
  });
});

test('one corrupt record does not hide its neighbours', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'store.json');
    const document = {
      version: 1,
      requests: {
        [REQUEST_ID]: binding(),
        [OTHER_ID]: { requestId: OTHER_ID, workerId: 'too-short', inputDigest: INPUT_DIGEST, state: 'running' },
      },
    };
    await writeFile(path, JSON.stringify(document), 'utf8');
    const store = new FileRequestStore(path);
    assert.equal((await store.read(REQUEST_ID))?.state, 'pending');
    await assert.rejects(
      store.read(OTHER_ID),
      (error: unknown) => error instanceof StorageError && error.code === 'binding_invalid' && error.field === 'workerId',
    );
    // The good neighbour is still readable after the bad row was rejected.
    assert.equal((await store.read(REQUEST_ID))?.workerId, WORKER_ID);
    await store.close();
  });
});

interface FakeBackend {
  readonly hub: StorageHub;
  readonly opened: KvDescriptor[];
  readonly records: Map<string, Record<string, unknown>>;
  readonly deleted: string[];
  closed(): boolean;
  readonly closeCount: () => number;
}

function fakeBackend(): FakeBackend {
  const opened: KvDescriptor[] = [];
  const records = new Map<string, Record<string, unknown>>();
  const deleted: string[] = [];
  let closeCount = 0;
  const unit: KvUnit = {
    async loadAll() {
      return { tables: { requests: Object.fromEntries(records) } };
    },
    async putRecord(table, key, value) {
      assert.equal(table, 'requests');
      records.set(key, value as Record<string, unknown>);
    },
    async deleteRecord(table, key) {
      assert.equal(table, 'requests');
      deleted.push(key);
      records.delete(key);
    },
    async close() {
      closeCount += 1;
    },
  };
  const hub: StorageHub = {
    backend: {
      get(name: string) {
        assert.equal(name, 'json');
        return {
          kv: {
            async open(descriptor: KvDescriptor) {
              opened.push(descriptor);
              return unit;
            },
          },
        };
      },
    },
  };
  return { hub, opened, records, deleted, closed: () => closeCount > 0, closeCount: () => closeCount };
}

test('the KV store opens the documented descriptor and drives the unit surface', async () => {
  const backend = fakeBackend();
  const store = new CordisKvRequestStore(backend.hub);
  assert.equal(await store.read(REQUEST_ID), null);
  assert.deepEqual(backend.opened, [REQUEST_STORE_DESCRIPTOR]);
  assert.deepEqual(REQUEST_STORE_DESCRIPTOR, {
    name: 'rovewire_connection',
    version: 1,
    tables: ['requests'],
    hasGlobal: false,
  });

  await store.write(binding({ state: 'running', cursor: 'c3' }));
  assert.deepEqual(await store.read(REQUEST_ID), binding({ state: 'running', cursor: 'c3' }));

  await store.remove(REQUEST_ID);
  assert.deepEqual(backend.deleted, [REQUEST_ID]);
  assert.equal(await store.read(REQUEST_ID), null);

  await store.close();
  await store.close();
  assert.equal(backend.closeCount(), 1);
  await assert.rejects(store.read(REQUEST_ID), (error: unknown) => error instanceof StorageError && error.code === 'store_closed');
});

test('the KV store rejects a corrupt row it reads', async () => {
  const backend = fakeBackend();
  backend.records.set(REQUEST_ID, { requestId: REQUEST_ID, workerId: 'nope', inputDigest: INPUT_DIGEST, state: 'running' });
  const store = new CordisKvRequestStore(backend.hub);
  await assert.rejects(
    store.read(REQUEST_ID),
    (error: unknown) => error instanceof StorageError && error.code === 'binding_invalid' && error.field === 'workerId',
  );
  await store.close();
});

test('the KV store reports a missing backend instead of failing obscurely', async () => {
  const hub: StorageHub = { backend: { get: () => undefined } };
  const store = new CordisKvRequestStore(hub);
  await assert.rejects(store.read(REQUEST_ID), (error: unknown) => error instanceof StorageError && error.code === 'store_unavailable');
  const noFacet: StorageHub = { backend: { get: () => ({}) } };
  const second = new CordisKvRequestStore(noFacet);
  await assert.rejects(second.read(REQUEST_ID), (error: unknown) => error instanceof StorageError && error.code === 'store_unavailable');
});

test('the KV store is not touched until it is used', async () => {
  const backend = fakeBackend();
  const store = new CordisKvRequestStore(backend.hub);
  assert.equal(backend.opened.length, 0);
  await store.close();
  assert.equal(backend.opened.length, 0);
  assert.equal(backend.closeCount(), 0);
});
test('the real host registry shape is honoured: get throws for an unknown backend', async () => {
  // The device's storage hub throws StorageError('backend-not-found'); it does
  // not return undefined, so the store must not rely on a falsy result.
  const hub: StorageHub = {
    backend: {
      get() {
        throw new Error("storage backend 'json' is not registered (registered: none)");
      },
    },
  };
  const store = new CordisKvRequestStore(hub);
  await assert.rejects(
    store.read(REQUEST_ID),
    (error: unknown) =>
      error instanceof StorageError &&
      error.code === 'store_unavailable' &&
      /not registered/.test(error.message),
  );
  await store.close();
});

test('the real host single-live-handle rule is reported as store_unavailable', async () => {
  const hub: StorageHub = {
    backend: {
      get: () => ({
        kv: {
          async open() {
            throw new Error("unit 'rovewire_connection' is already open; a unit has exactly one live handle");
          },
        },
      }),
    },
  };
  const store = new CordisKvRequestStore(hub);
  await assert.rejects(
    store.read(REQUEST_ID),
    (error: unknown) =>
      error instanceof StorageError &&
      error.code === 'store_unavailable' &&
      /live handle/.test(error.message),
  );
  await store.close();
});

test('any other unit open failure is an IO failure of the medium', async () => {
  const hub: StorageHub = {
    backend: {
      get: () => ({
        kv: {
          async open() {
            throw new Error('malformed-medium: unit is not valid JSON');
          },
        },
      }),
    },
  };
  const store = new CordisKvRequestStore(hub);
  await assert.rejects(
    store.read(REQUEST_ID),
    (error: unknown) =>
      error instanceof StorageError &&
      error.code === 'store_io' &&
      /malformed-medium/.test(error.message),
  );
  await store.close();
});

test('a unit that rejects after close surfaces as store_io, not as a lost row', async () => {
  let closed = false;
  const hub: StorageHub = {
    backend: {
      get: () => ({
        kv: {
          async open() {
            return {
              async loadAll() {
                if (closed) throw new Error("unit 'rovewire_connection' is closed");
                return { tables: { requests: {} }, global: null };
              },
              async putRecord() {},
              async deleteRecord() {},
              async close() {
                closed = true;
              },
            } satisfies KvUnit;
          },
        },
      }),
    },
  };
  const store = new CordisKvRequestStore(hub);
  assert.equal(await store.read(REQUEST_ID), null);
  await store.close();
  const reopened = new CordisKvRequestStore(hub);
  await assert.rejects(
    reopened.read(REQUEST_ID),
    (error: unknown) => error instanceof StorageError && error.code === 'store_io',
  );
  await reopened.close();
});

test('an empty snapshot without a table reads as an absent record', async () => {
  const hub: StorageHub = {
    backend: {
      get: () => ({
        kv: {
          async open() {
            return {
              async loadAll() {
                return { tables: {} } satisfies { tables: Record<string, Record<string, unknown>> };
              },
              async putRecord() {},
              async deleteRecord() {},
              async close() {},
            } satisfies KvUnit;
          },
        },
      }),
    },
  };
  const store = new CordisKvRequestStore(hub);
  assert.equal(await store.read(REQUEST_ID), null);
  await store.close();
});
