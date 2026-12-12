import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { registerRemoteUiRoutes, type RemoteUiWebServer } from '../src/web-host.js';
import { RovewirePlugin, type RemoteUiBridge, type RemoteUiSettingsController, type RovewireConnectionService } from '../src/index.js';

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

test('a default bundle exposes read-only setup status for the lifetime of its web host', async () => {
  const ctx = new Context();
  const routes = new Map<string, Parameters<RemoteUiWebServer['register']>[0]>();
  const server: RemoteUiWebServer = {
    host: '127.0.0.1',
    port: 18471,
    register(route) {
      assert.ok(!routes.has(route.path));
      routes.set(route.path, route);
      return () => { routes.delete(route.path); };
    },
  };
  const release = ctx.provide('webServer', server);
  const fiber = ctx.plugin(RovewirePlugin, {});
  try {
    await fiber;
    const service = ctx.get('rovewire') as RovewireConnectionService;
    assert.equal(service.config.transport, 'stdio');
    const route = routes.get('/rovewire-connect');
    assert.ok(route);
    const host = '127.0.0.1:18471';
    for (const path of ['state', 'check-status']) {
      const result = response();
      await route.handler(request('GET', route.path + '/' + path, { host }), result);
      assert.equal(result.status, 200);
      assert.deepEqual(JSON.parse(result.body), { status: 'ok', gateway: 'unconfigured', linked: false, canStart: false });
    }
    const foreign = response();
    await route.handler(request('GET', route.path + '/state', { host: 'evil.example:18471' }), foreign);
    assert.equal(foreign.status, 403);
    const action = response();
    await route.handler(request('POST', route.path + '/action', {
      host, origin: 'http://' + host, 'content-type': 'application/json',
    }, '{"type":"launch"}'), action);
    assert.equal(action.status, 404);
    assert.equal(service.pid, undefined);
  } finally {
    await fiber.dispose();
    release();
  }
  assert.equal(routes.size, 0);
});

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
