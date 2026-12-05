/**
 * End-to-end behaviour with a real child process and real files.
 *
 * The scenario is the R0 recovery story: submit, stream part of the event
 * sequence, lose the peer mid-flight, restart, recover the original receipt by
 * `requestId`, resume the stream after the persisted cursor, cancel, and shut
 * down without leaving anything running.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { Context } from '@deepseek-ai/cordis';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

    const open = (
      store: FileRequestStore,
      peerState: string = statePath,
      env?: Record<string, string>,
    ): { transport: StdioNdjsonTransport; client: DefaultPeerClient } => {
      const transport = new StdioNdjsonTransport({
        command: process.execPath,
        args: [MOCK, '--state', peerState],
        requestTimeoutMs: 5_000,
        ...(env === undefined ? {} : { env }),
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
    assert.equal(ack.state, 'cancelling');
    assert.equal((await storeB.read(submitted.requestId))?.cancellation?.acknowledged, true);
    // The canonical cooperative-stop status is 125; 130 is never produced.
    assert.deepEqual(await second.client.lookupReceipt(submitted.requestId), {
      state: 'exited',
      taskId: submitted.taskId,
      exitCode: 125,
    });

    // --- clean dispose: no live child, no open handle --------------------------
    const pid = second.transport.pid;
    assert.ok(pid !== undefined);
    await second.client.close();
    assert.equal(second.transport.running, false);
    await waitUntilDead(pid);
  });
});

test('a numeric receipt recovers as exited, and a lost receipt stays unknown without a resubmit', async () => {
  await withTempDir(async (dir) => {
    const storePath = join(dir, 'host-store.json');
    const statePath = join(dir, 'peer-state.json');

    const storeA = new FileRequestStore(storePath);
    const first = new StdioNdjsonTransport({
      command: process.execPath,
      args: [MOCK, '--state', statePath],
      requestTimeoutMs: 5_000,
    });
    const clientA = new DefaultPeerClient({ transport: first, store: storeA, capabilities: CAPABILITIES });
    const submitted = await clientA.submit({
      workerId: WORKER_ID,
      inputDigest: INPUT_DIGEST,
      capability: 'fixture.report',
    });
    await clientA.cancel(submitted.requestId, { reason: 'cooperative stop' });
    await clientA.close();

    // Same peer, new host: the receipt records exit without identifying its cause.
    const storeB = new FileRequestStore(storePath);
    const secondTransport = new StdioNdjsonTransport({
      command: process.execPath,
      args: [MOCK, '--state', statePath],
      requestTimeoutMs: 5_000,
    });
    const clientB = new DefaultPeerClient({ transport: secondTransport, store: storeB, capabilities: CAPABILITIES });
    try {
      const recovered = await clientB.recover(submitted.requestId);
      assert.ok(recovered);
      assert.deepEqual(recovered.receipt, { state: 'exited', taskId: submitted.taskId, exitCode: 125 });
      assert.equal(recovered.binding.state, 'exited');
      assert.equal((await storeB.read(submitted.requestId))?.state, 'exited');
    } finally {
      await clientB.close();
    }

    // A peer that lost its receipts answers not_found; the host keeps the
    // binding, marks it unknown, and never resubmits under the same identity.
    const lostStatePath = join(dir, 'empty-peer-state.json');
    const storeC = new FileRequestStore(storePath);
    const thirdTransport = new StdioNdjsonTransport({
      command: process.execPath,
      args: [MOCK, '--state', lostStatePath],
      requestTimeoutMs: 5_000,
    });
    const clientC = new DefaultPeerClient({ transport: thirdTransport, store: storeC, capabilities: CAPABILITIES });
    try {
      const lost = await clientC.recover(submitted.requestId);
      assert.equal(lost?.receipt.state, 'not_found');
      assert.equal(lost?.binding.state, 'unknown');
      assert.equal((await storeC.read(submitted.requestId))?.state, 'unknown');
      const again = await clientC.recover(submitted.requestId);
      assert.equal(again?.receipt.state, 'not_found');
      // The peer only writes its state document when it accepts a request, so
      // an absent document is the fixture's proof that recovery never submitted.
      await assert.rejects(
        readFile(lostStatePath, 'utf8'),
        (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
      );
    } finally {
      await clientC.close();
    }
  });
});

test('a signal exit preserves its numeric status after a cancellation request', async () => {
  await withTempDir(async (dir) => {
    const store = new FileRequestStore(join(dir, 'host-store.json'));
    const transport = new StdioNdjsonTransport({
      command: process.execPath,
      args: [MOCK, '--state', join(dir, 'peer-state.json')],
      env: { MOCK_PEER_CANCEL_EXIT: '-9' },
      requestTimeoutMs: 5_000,
    });
    const client = new DefaultPeerClient({ transport, store, capabilities: CAPABILITIES });
    const submitted = await client.submit({
      workerId: WORKER_ID,
      inputDigest: INPUT_DIGEST,
      capability: 'fixture.report',
    });
    await client.cancel(submitted.requestId, { reason: 'SIGKILL' });
    const recovered = await client.recover(submitted.requestId);
    assert.deepEqual(recovered?.receipt, { state: 'exited', taskId: submitted.taskId, exitCode: -9 });
    assert.equal(recovered?.binding.state, 'exited');
    await client.close();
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

test('disposing the plugin rejects an in-flight negotiation and reaps a stubborn peer', {
  timeout: 10_000,
  skip: process.platform === 'win32' && 'requires POSIX signal handling',
}, async () => {
  await withTempDir(async dir => {
    const ready = join(dir, 'request-received');
    const ctx = new Context();
    const fiber = ctx.plugin(RovewirePlugin, {
      command: 'sh',
      args: ['-c', 'trap "" TERM; IFS= read -r request || exit 2; touch "$1" || exit 3; exec sleep 15', 'peer', ready],
      storage: 'memory',
    });
    try {
      await fiber;
      const service = ctx.get('rovewire') as RovewireConnectionService;
      const pending = assert.rejects(service.client.negotiate(), (error: unknown) =>
        error instanceof TransportError && error.code === 'transport_closed');
      await until(() => existsSync(ready));
      const pid = service.pid;
      assert.ok(pid !== undefined);
      await fiber.dispose();
      await pending;
      assert.equal(service.connected, false);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      await fiber.dispose();
    }
  });
});

test('bundle activation registers the service without starting a peer', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin(RovewirePlugin, {});
  await fiber;
  try {
    const service = ctx.get('rovewire') as RovewireConnectionService;
    assert.equal(service.config.command, fileURLToPath(new URL('../bin/relay-probe', import.meta.url)));
    assert.equal(service.pid, undefined);
  } finally {
    await fiber.dispose();
  }
});

test('the plugin refuses an unusable configuration at load time', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin(RovewirePlugin, { command: '' });
  await assert.rejects(Promise.resolve(fiber), (error: unknown) => error instanceof Error && error.name === 'ConfigError');
});
