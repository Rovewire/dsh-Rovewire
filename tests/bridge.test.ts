/**
 * Relay-probe adapter: argument hygiene and a real TCP hop.
 *
 * The native probe is an ELF64 Android binary that cannot run on a developer
 * machine, so its transport contract is exercised here with a Node twin
 * (`fixtures/stdio-tcp-bridge.ts`) against the same NDJSON peer the other
 * suites use. The compiled probe is validated separately on the device.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createRelayProbeTransport,
  DEFAULT_RELAY_ADDRESS,
  defaultProbePath,
  isRelayAddress,
  relayProbeArgs,
} from '../src/bridge.js';
import { DefaultPeerClient } from '../src/client.js';
import { MemoryRequestStore } from '../src/storage.js';
import { StdioNdjsonTransport, TransportError } from '../src/transport.js';

const MOCK = fileURLToPath(new URL('./fixtures/mock-peer.js', import.meta.url));
const BRIDGE = fileURLToPath(new URL('./fixtures/stdio-tcp-bridge.js', import.meta.url));
const REQUESTER = '3f'.repeat(32);
const WORKER_ID = 'b'.repeat(64);
const INPUT_DIGEST = 'c'.repeat(64);

/** Reserve a loopback port and release it for the fixture to bind. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no ephemeral port');
  return address.port;
}

/** Start the NDJSON peer in TCP mode and resolve once it reports its listener. */
async function startRelayPeer(port: number, statePath: string): Promise<ChildProcessWithoutNullStreams> {
  const child = spawn(process.execPath, [MOCK, '--listen', `127.0.0.1:${port}`, '--state', statePath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.setEncoding('utf8');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('peer did not report its listener')), 5_000);
    child.stderr.on('data', (line: string) => {
      if (line.includes('mock-peer listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return child;
}

test('relay endpoints are validated before they reach the probe', () => {
  assert.equal(isRelayAddress(DEFAULT_RELAY_ADDRESS), true);
  assert.equal(isRelayAddress('127.0.0.1:19301'), true);
  assert.equal(isRelayAddress('worker.internal:8443'), true);
  assert.equal(isRelayAddress('[::1]:19301'), true);
  for (const value of ['', '127.0.0.1', ':19301', '127.0.0.1:0', '127.0.0.1:70000', '127.0.0.1:0301', 'a b:1']) {
    assert.equal(isRelayAddress(value), false, value);
  }
  assert.throws(
    () => relayProbeArgs('127.0.0.1'),
    (error: unknown) => error instanceof TransportError && error.code === 'transport_spawn_failed',
  );
  assert.deepEqual(relayProbeArgs(), ['--relay', DEFAULT_RELAY_ADDRESS]);
  assert.deepEqual(relayProbeArgs('127.0.0.1:19307'), ['--relay', '127.0.0.1:19307']);
});

test('the packaged probe path is the binary the adapter spawns', () => {
  assert.match(defaultProbePath(), /bin[\\/]relay-probe$/);
});

test('a missing probe fails loudly instead of hanging', async () => {
  const transport = createRelayProbeTransport({ probePath: '/nonexistent/relay-probe', relay: '127.0.0.1:19301' });
  const client = new DefaultPeerClient({ transport, store: new MemoryRequestStore() });
  await assert.rejects(
    client.negotiate(),
    (error: unknown) => error instanceof TransportError && error.code === 'transport_spawn_failed',
  );
  await client.close();
});

test('the adapter drives negotiate, submit, and lookup over a real TCP hop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-bridge-'));
  const port = await freePort();
  const relay = `127.0.0.1:${port}`;
  const peer = await startRelayPeer(port, join(dir, 'peer-state.json'));
  try {
    const transport = new StdioNdjsonTransport({
      command: process.execPath,
      args: [BRIDGE, ...relayProbeArgs(relay)],
      requestTimeoutMs: 5_000,
    });
    const client = new DefaultPeerClient({
      transport,
      store: new MemoryRequestStore(),
      capabilities: ['lookup_receipt', 'resume_events', 'fetch_artifact', 'fixture.report'],
    });

    const negotiation = await client.negotiate();
    assert.equal(negotiation.requesterId, REQUESTER);
    const submitted = await client.submit({
      workerId: WORKER_ID,
      inputDigest: INPUT_DIGEST,
      capability: 'fixture.report',
    });
    assert.match(submitted.taskId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(await client.lookupReceipt(submitted.requestId), {
      state: 'running',
      taskId: submitted.taskId,
    });
    assert.equal(transport.running, true);
    await client.close();
    assert.equal(transport.running, false);
  } finally {
    peer.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
