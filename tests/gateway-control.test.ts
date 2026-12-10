/**
 * Read-only control probe tests.
 *
 * A fake loopback server speaks the Gateway's one-line control protocol, so
 * these tests pin the exact bytes the sidebar sends and prove that a missing,
 * stale, or silent lock never turns into a running-Gateway claim.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { probeGatewayControl, readGatewayLock } from '../src/gateway-control.js';

function listen(handler: (line: string) => string | undefined): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const reply = handler(buffer.slice(0, newline));
        if (reply !== undefined) socket.write(reply);
      });
      socket.on('error', () => {});
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no address'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

test('the probe sends exactly the status operation and maps the Gateway reply', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rovewire-control-'));
  const seen: string[] = [];
  const { server, port } = await listen((line) => {
    seen.push(line);
    return JSON.stringify({
      ok: true,
      status: { gateway: 'running', pid: process.pid, instance: 'abc', endpoint: null, config: 'c', pi: 'available', started_at_unix_ms: 1 },
    }) + '\n';
  });
  try {
    writeFileSync(join(directory, 'gateway.lock'), JSON.stringify({
      version: 1, pid: process.pid, control_address: '127.0.0.1:' + String(port), pi_address: '127.0.0.1:43999',
    }));
    const lock = await readGatewayLock(directory);
    assert.equal(lock?.pid, process.pid);
    const status = await probeGatewayControl(directory);
    assert.deepEqual(status, { gateway: 'ready', pid: process.pid, pi: 'connected' });
    assert.deepEqual(seen, ['{"op":"status"}']);
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a disabled Pi layer stays disabled and an absent adapter stays unavailable', async () => {
  for (const [layer, expected] of [['disabled', 'disabled'], ['unavailable', 'unavailable']] as const) {
    const directory = mkdtempSync(join(tmpdir(), 'rovewire-control-'));
    const { server, port } = await listen(() => JSON.stringify({
      ok: true,
      status: { gateway: 'running', pid: 11, instance: 'a', endpoint: null, config: 'c', pi: layer, started_at_unix_ms: 1 },
    }) + '\n');
    try {
      writeFileSync(join(directory, 'gateway.lock'), JSON.stringify({ version: 1, pid: process.pid, control_address: '127.0.0.1:' + String(port) }));
      const status = await probeGatewayControl(directory);
      assert.equal(status?.gateway, 'ready');
      assert.equal(status?.pi, expected);
    } finally {
      server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('a missing lock means stopped; a silent endpoint or malformed reply is "no answer"', async () => {
  const missing = mkdtempSync(join(tmpdir(), 'rovewire-control-'));
  try {
    // A running Gateway publishes the lock before it is reachable and removes
    // it on a graceful stop, so absence is a positive stopped state.
    assert.deepEqual(await probeGatewayControl(missing), { gateway: 'stopped', pid: 0, pi: 'unavailable' });
  } finally {
    rmSync(missing, { recursive: true, force: true });
  }

  const silent = mkdtempSync(join(tmpdir(), 'rovewire-control-'));
  const { server, port } = await listen(() => undefined);
  try {
    writeFileSync(join(silent, 'gateway.lock'), JSON.stringify({ version: 1, pid: process.pid, control_address: '127.0.0.1:' + String(port) }));
    const started = Date.now();
    assert.equal(await probeGatewayControl(silent, 200), undefined);
    assert.ok(Date.now() - started < 1_000, 'a silent endpoint is bounded');
  } finally {
    server.close();
    rmSync(silent, { recursive: true, force: true });
  }

  const malformed = mkdtempSync(join(tmpdir(), 'rovewire-control-'));
  const bad = await listen(() => 'not-json\n');
  try {
    writeFileSync(join(malformed, 'gateway.lock'), JSON.stringify({ version: 1, pid: process.pid, control_address: '127.0.0.1:' + String(bad.port) }));
    assert.equal(await probeGatewayControl(malformed), undefined);
  } finally {
    bad.server.close();
    rmSync(malformed, { recursive: true, force: true });
  }
});

test('a lock whose recorded process is gone reports stopped without touching the endpoint', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rovewire-control-'));
  const seen: string[] = [];
  const { server, port } = await listen((line) => {
    seen.push(line);
    return JSON.stringify({ ok: true, status: { gateway: 'running', pid: 1, instance: 'a', endpoint: null, config: 'c', pi: 'available', started_at_unix_ms: 1 } }) + '\n';
  });
  try {
    // A dead pid: unreachable by definition, and the endpoint is never asked.
    writeFileSync(join(directory, 'gateway.lock'), JSON.stringify({
      version: 1, pid: 0x7fffffff, control_address: '127.0.0.1:' + String(port),
    }));
    const status = await probeGatewayControl(directory);
    assert.deepEqual(status, { gateway: 'stopped', pid: 0x7fffffff, pi: 'unavailable' });
    assert.deepEqual(seen, [], 'a proven-dead instance does not query the control endpoint');
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a control reply slower than the old 400 ms budget still proves the Gateway ready', async () => {
  // The official Gateway answers status only after its own 500 ms adapter
  // reachability probe. Missing that reply would report a running Gateway as
  // stopped exactly when Pi is offline.
  const directory = mkdtempSync(join(tmpdir(), 'rovewire-control-'));
  const { createServer } = await import('node:net');
  const server = createServer((socket) => {
    setTimeout(() => {
      socket.end(JSON.stringify({
        ok: true,
        status: { gateway: 'running', pid: process.pid, instance: 'a', endpoint: null, config: 'c', pi: 'unavailable', started_at_unix_ms: 1 },
      }) + '\n');
    }, 520);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no address');
    writeFileSync(join(directory, 'gateway.lock'), JSON.stringify({
      version: 1, pid: process.pid, control_address: '127.0.0.1:' + String(address.port),
    }));
    const status = await probeGatewayControl(directory);
    assert.deepEqual(status, { gateway: 'ready', pid: process.pid, pi: 'unavailable' });
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
