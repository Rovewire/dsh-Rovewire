import assert from 'node:assert/strict';
import test from 'node:test';
import { registerRemoteUiRoutes, type RemoteUiWebServer } from '../src/web-host.js';
import type { RemoteUiBridge, RemoteUiSettingsController } from '../src/index.js';

function request(method: string, url: string, headers: Record<string, string>, body = '') {
  return {
    method, url, headers,
    async *[Symbol.asyncIterator]() { if (body !== '') yield Buffer.from(body); },
  };
}

function response() {
  return {
    status: 0,
    headers: {} as Record<string, string>,
    body: '',
    writeHead(status: number, headers: Record<string, string>) { this.status = status; this.headers = headers; },
    end(body?: string) { this.body = body ?? ''; },
  };
}

test('the remote UI route rejects foreign hosts, missing origins, and oversized bodies', async () => {
  let handler: ((request: unknown, response: unknown) => Promise<void> | void) | undefined;
  const server: RemoteUiWebServer = { host: '127.0.0.1', port: 18471,
    register(route) { handler = route.handler as typeof handler; return () => {}; } };
  const calls: string[] = [];
  const bridge = {
    async state() { calls.push('state'); return { sessions: [] }; },
    async createSession(selection: unknown, options: { confirmed?: boolean }) {
      calls.push('create');
      return { status: 'ok', selection, confirmed: options.confirmed === true };
    },
  } as unknown as RemoteUiBridge;
  const settings = { async read() { return { mode: 'whitelist' }; } } as unknown as RemoteUiSettingsController;
  registerRemoteUiRoutes(server, bridge, settings);
  assert.ok(handler);

  const health = response();
  await handler!(request('GET', '/rovewire-connect/health', { host: '127.0.0.1:18471' }), health);
  assert.equal(health.status, 200);
  assert.match(health.body, /"ready":true/);

  const foreign = response();
  await handler!(request('GET', '/rovewire-connect/state', { host: 'evil.example:18471' }), foreign);
  assert.equal(foreign.status, 403);

  const noOrigin = response();
  await handler!(request('POST', '/rovewire-connect/action',
    { host: '127.0.0.1:18471', 'content-type': 'application/json' }, '{"type":"state"}'), noOrigin);
  assert.equal(noOrigin.status, 403);

  const ok = response();
  await handler!(request('POST', '/rovewire-connect/action',
    { host: '127.0.0.1:18471', origin: 'http://127.0.0.1:18471', 'content-type': 'application/json' },
    '{"type":"state"}'), ok);
  assert.equal(ok.status, 200);
  assert.match(ok.body, /"status":"ok"/);
  assert.deepEqual(calls, ['state']);

  const created = response();
  await handler!(request('POST', '/rovewire-connect/action',
    { host: '127.0.0.1:18471', origin: 'http://127.0.0.1:18471', 'content-type': 'application/json' },
    '{"type":"create","selection":{"deviceId":"d"},"confirmed":true}'), created);
  assert.equal(created.status, 200);
  assert.match(created.body, /"confirmed":true/);

  const oversized = response();
  await handler!(request('POST', '/rovewire-connect/action',
    { host: '127.0.0.1:18471', origin: 'http://127.0.0.1:18471', 'content-type': 'application/json' },
    'x'.repeat(33 * 1024)), oversized);
  assert.equal(oversized.status, 400);

  const missing = response();
  await handler!(request('GET', '/elsewhere', { host: '127.0.0.1:18471' }), missing);
  assert.equal(missing.status, 404);
});
