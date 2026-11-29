/**
 * End-to-end behaviour with a real child process and real files.
 *
 * The scenario is the R0 recovery story: submit, stream part of the event
 * sequence, lose the peer mid-flight, restart, recover the original receipt by
 * `requestId`, resume the stream after the persisted cursor, cancel, and shut
 * down without leaving anything running.
 */
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CAPABILITIES, DefaultPeerClient, sha256Hex } from '../src/client.js';
import { RovewireConnectionService, RovewirePlugin } from '../src/index.js';
import { FileRequestStore, StorageError } from '../src/storage.js';
import { StdioNdjsonTransport, TransportError } from '../src/transport.js';

const MOCK = fileURLToPath(new URL('./fixtures/mock-peer.js', import.meta.url));
const REQUESTER = '3f'.repeat(32);
const WORKER_ID = 'b'.repeat(64);
const INPUT_DIGEST = 'c'.repeat(64);
const CAPABILITIES = [...DEFAULT_CAPABILITIES, 'fixture.report'];

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-e2e-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function until(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition was not met within the timeout');
}

async function waitUntilDead(pid: number): Promise<void> {
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
}

/** Same deterministic bytes the mock probe serves, so the digest is checkable. */
function expectedArtifact(total: number): Buffer {
  const bytes = Buffer.alloc(total);
  for (let index = 0; index < total; index += 1) bytes[index] = (index * 31 + 7) & 0xff;
  return bytes;
}

test('crash, restart, recover by request id, resume by cursor, cancel, dispose', async () => {
  await withTempDir(async (dir) => {
    const statePath = join(dir, 'peer-state.json');
    const storePath = join(dir, 'host-store.json');

    const open = (store: FileRequestStore): { transport: StdioNdjsonTransport; client: DefaultPeerClient } => {
      const transport = new StdioNdjsonTransport({
        command: process.execPath,
        args: [MOCK, '--state', statePath],
        requestTimeoutMs: 5_000,
      });
      return { transport, client: new DefaultPeerClient({ transport, store, capabilities: CAPABILITIES }) };
    };

    // --- session one: negotiate, submit, consume part of the stream -------------
    const storeA = new FileRequestStore(storePath);
    const first = open(storeA);
    const negotiation = await first.client.negotiate();
    assert.equal(negotiation.requesterId, REQUESTER);
    assert.ok(negotiation.capabilities.includes('fixture.report'));

    const submitted = await first.client.submit({
      workerId: WORKER_ID,
      inputDigest: INPUT_DIGEST,
      capability: 'fixture.report',
    });
    assert.match(submitted.requestId, /^[a-f0-9]{32}$/);
    assert.match(submitted.taskId, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);

    const seenBeforeCrash: string[] = [];
    for await (const event of await first.client.resumeEvents(submitted.requestId)) {
      seenBeforeCrash.push(event.cursor);
      if (seenBeforeCrash.length === 2) break;
    }
    assert.deepEqual(seenBeforeCrash, ['c1', 'c2']);
    assert.equal((await storeA.read(submitted.requestId))?.cursor, 'c2');

    // --- the peer dies mid-flight ----------------------------------------------
    await assert.rejects(
      first.transport.request('__crash', {}),
      (error: unknown) => error instanceof TransportError && error.code === 'transport_disconnected',
    );
    assert.equal(first.transport.running, false);
    await first.client.close();
    await assert.rejects(
      storeA.read(submitted.requestId),
      (error: unknown) => error instanceof StorageError && error.code === 'store_closed',
    );

    // --- session two: restart, recover the original receipt --------------------
    const storeB = new FileRequestStore(storePath);
    const second = open(storeB);
    const recovered = await second.client.recover(submitted.requestId);
    assert.ok(recovered);
    assert.equal(recovered.receipt.state, 'running');
    assert.equal(recovered.binding.workerId, WORKER_ID);
    assert.equal(recovered.binding.inputDigest, INPUT_DIGEST);
    assert.equal(recovered.receipt.state === 'running' ? recovered.receipt.taskId : '', submitted.taskId);

    // --- incremental resume continues exactly after the persisted cursor -------
    const seenAfterRestart: string[] = [];
    for await (const event of await second.client.resumeEvents(submitted.requestId)) {
      seenAfterRestart.push(event.cursor);
    }
    assert.deepEqual(seenAfterRestart, ['c3', 'c4', 'c5']);
    assert.equal((await storeB.read(submitted.requestId))?.cursor, 'c5');

    // --- artifact transfer with SHA-256 verification ---------------------------
    const artifact = expectedArtifact(3000);
    const transfer = await second.client.fetchArtifact({
      requestId: submitted.requestId,
      artifactId: 'report',
      digest: sha256Hex(artifact),
    });
    assert.equal(transfer.verification, 'full');
    assert.equal(Buffer.from(transfer.bytes).equals(artifact), true);
    assert.equal(transfer.chunkDigests.length, 3);

    // --- cancellation is recorded and reflected by the peer --------------------
    const ack = await second.client.cancel(submitted.requestId, { reason: 'acceptance test' });
    assert.equal(ack.accepted, true);
    assert.equal((await storeB.read(submitted.requestId))?.cancellation?.acknowledged, true);
    assert.deepEqual(await second.client.lookupReceipt(submitted.requestId), {
      state: 'exited',
      taskId: submitted.taskId,
      exitCode: 130,
    });

    // --- clean dispose: no live child, no open handle --------------------------
    const pid = second.transport.pid;
    assert.ok(pid !== undefined);
    await second.client.close();
    assert.equal(second.transport.running, false);
    await waitUntilDead(pid);
  });
});

test('the Cordis plugin registers ctx.rovewire and releases everything on dispose', async () => {
  await withTempDir(async (dir) => {
    const ctx = new Context();
    const fiber = ctx.plugin(RovewirePlugin, {
      command: process.execPath,
      args: [MOCK, '--state', join(dir, 'peer-state.json')],
      storage: 'file',
      storagePath: join(dir, 'host-store.json'),
      capabilities: CAPABILITIES,
    });
    await fiber;

    const service = ctx.get('rovewire') as RovewireConnectionService;
    assert.ok(service !== undefined);
    assert.equal(service.storeKind, 'file');
    assert.equal(service.connected, false);
    assert.equal(service.pid, undefined);

    const negotiation = await service.client.negotiate();
    assert.equal(negotiation.requesterId, REQUESTER);
    const pid = service.pid;
    assert.ok(pid !== undefined);
    assert.equal(service.connected, true);

    await fiber.dispose();
    assert.equal(service.connected, false);
    assert.equal(service.pid, undefined);
    await waitUntilDead(pid);
    await assert.rejects(
      service.client.store.read('f'.repeat(32)),
      (error: unknown) => error instanceof StorageError && error.code === 'store_closed',
    );
  });
});

test('the plugin refuses an unusable configuration at load time', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin(RovewirePlugin, { command: '' });
  await assert.rejects(Promise.resolve(fiber), (error: unknown) => error instanceof Error && error.name === 'ConfigError');
});
