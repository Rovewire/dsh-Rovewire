/**
 * Stdio NDJSON transport against a real child process.
 *
 * These tests exercise the properties that only show up with actual pipes:
 * responses split across writes, several frames arriving in one write,
 * malformed lines, stderr that must never be parsed as a frame, timeouts,
 * aborts, and a peer that dies or is shut down.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FrameError, StdioNdjsonTransport, TransportError } from '../src/transport.js';

const MOCK = fileURLToPath(new URL('./fixtures/mock-peer.js', import.meta.url));
const REQUESTER = '3f'.repeat(32);

function transportFor(options: Partial<ConstructorParameters<typeof StdioNdjsonTransport>[0]> = {}): StdioNdjsonTransport {
  return new StdioNdjsonTransport({
    command: process.execPath,
    args: [MOCK],
    requestTimeoutMs: 5_000,
    ...options,
  });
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

test('negotiate reports the host identity and only offered capabilities', async () => {
  const transport = transportFor();
  try {
    const ack = await transport.negotiate({
      protocol: 'rovewire.r0',
      versions: [1],
      capabilities: ['lookup_receipt', 'fixture.report', 'never_offered_by_the_probe'],
    });
    assert.equal(ack.protocol, 'rovewire.r0');
    assert.equal(ack.version, 1);
    assert.equal(ack.requesterId, REQUESTER);
    assert.deepEqual(ack.capabilities, ['lookup_receipt', 'fixture.report']);
  } finally {
    await transport.close();
  }
});

test('a response split across two writes is reassembled', async () => {
  const transport = transportFor();
  try {
    assert.deepEqual(await transport.request('__split', {}), { split: true });
  } finally {
    await transport.close();
  }
});

test('a multi-frame burst does not desynchronize the stream', async () => {
  const transport = transportFor();
  try {
    assert.deepEqual(await transport.request('__burst', {}), { burst: true });
    assert.deepEqual(await transport.request('__echo', { ping: 1 }), { body: { ping: 1 } });
  } finally {
    await transport.close();
  }
});

test('garbage on stdout is discarded without failing an unrelated call', async () => {
  const transport = transportFor();
  try {
    assert.deepEqual(await transport.request('__garbage', {}), { survived: true });
    assert.ok(transport.diagnostics().some((line) => line.includes('discarded malformed frame')));
    assert.deepEqual(await transport.request('__echo', {}), { body: {} });
  } finally {
    await transport.close();
  }
});

test('a malformed response fails exactly the call it claimed', async () => {
  const transport = transportFor();
  try {
    await assert.rejects(
      transport.request('__bad_response', {}),
      (error: unknown) => error instanceof FrameError && error.code === 'frame_malformed',
    );
    assert.deepEqual(await transport.request('__echo', {}), { body: {} });
  } finally {
    await transport.close();
  }
});

test('stderr is captured as diagnostics and never parsed as a frame', async () => {
  const transport = transportFor();
  try {
    assert.deepEqual(await transport.request('__stderr', {}), { noisy: true });
    await until(() => transport.diagnostics().includes('probe: diagnostic one'));
    const diagnostics = transport.diagnostics();
    assert.ok(diagnostics.includes('probe: diagnostic one'));
    assert.ok(diagnostics.includes('probe: diagnostic two'));
    assert.ok(!diagnostics.some((line) => line.includes('"type"')));
  } finally {
    await transport.close();
  }
});

test('a request that is never answered times out', async () => {
  const transport = new StdioNdjsonTransport({
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    requestTimeoutMs: 200,
  });
  try {
    await assert.rejects(
      transport.request('ping', {}),
      (error: unknown) => error instanceof TransportError && error.code === 'transport_timeout',
    );
  } finally {
    await transport.close();
  }
});

test('an aborted request is rejected without leaving a pending call behind', async () => {
  const transport = new StdioNdjsonTransport({
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    requestTimeoutMs: 5_000,
  });
  const controller = new AbortController();
  try {
    const pending = transport.request('ping', {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof TransportError && error.code === 'transport_aborted',
    );
  } finally {
    await transport.close();
  }
});

test('a peer crash fails pending calls and refuses further work', async () => {
  const transport = transportFor();
  await assert.rejects(
    transport.request('__crash', {}),
    (error: unknown) => error instanceof TransportError && error.code === 'transport_disconnected',
  );
  assert.equal(transport.running, false);
  await assert.rejects(
    transport.request('__echo', {}),
    (error: unknown) => error instanceof TransportError && error.code === 'transport_disconnected',
  );
  await transport.close();
});

test('close terminates the child process and leaves no orphan behind', async () => {
  const transport = transportFor();
  await transport.negotiate({ protocol: 'rovewire.r0', versions: [1], capabilities: ['lookup_receipt'] });
  const pid = transport.pid;
  assert.equal(typeof pid, 'number');
  assert.ok(pid !== undefined);
  assert.equal(transport.running, true);

  await transport.close();
  assert.equal(transport.running, false);
  await waitUntilDead(pid);
});

test('closing an unused transport spawns nothing', async () => {
  const transport = transportFor();
  assert.equal(transport.pid, undefined);
  await transport.close();
  assert.equal(transport.running, false);
});
