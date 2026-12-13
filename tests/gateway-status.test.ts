/**
 * Sidebar stopped state, layered Gateway/Pi status, and read-only probing.
 *
 * These tests pin the three properties the sidebar depends on:
 * - a stopped Gateway renders only the explanation and the two action buttons;
 * - Gateway and Pi readiness stay separate levels;
 * - a status check never spawns a process while a launch goes through the same
 *   configured command entry point.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GatewayStatusChecker,
  gatewayCommandLine,
  gatewayStatusLabel,
  PiStatusRegistry,
  piStateForHostStatus,
  type GatewayStatusSnapshot,
} from '../src/gateway-status.js';
import { ThreeColumnModel, type ThreeColumnPorts, type GatewayStatusView } from '../src/three-column.js';
import { createGatewayTransport } from '../src/gateway-transport.js';
import { HostSessionRequester } from '../src/host-session.js';
import { HostSessionRequesterUi } from '../src/host-session-ui.js';
import { MemoryReplicaStore, SessionReplica } from '../src/session-replica.js';
import { ScriptedHostGateway } from './support/scripted-host-gateway.js';
import { registerRemoteUiRoutes, type RemoteUiWebServer } from '../src/web-host.js';
import type { RemoteUiBridge, RemoteUiSettingsController } from '../src/index.js';
import { READ_ONLY_PRESET, type RemoteSessionSummary } from '../src/index.js';

const COUNTER = fileURLToPath(new URL('./fixtures/spawn-counter-gateway.js', import.meta.url));

const STOPPED: GatewayStatusView = { gateway: 'stopped', pi: 'unavailable', command: 'gateway-bridge --config gateway.json', canStart: true };

const SUMMARY: RemoteSessionSummary = {
  sessionId: 'remote-1', deviceId: 'device', workspaceId: 'workspace', presetId: READ_ONLY_PRESET.id,
  title: 'Remote session', createdAt: 1, updatedAt: 1, confirmedCursor: 0, pending: false,
};

function ports(status: GatewayStatusView, calls: string[] = []): ThreeColumnPorts {
  return {
    expandRightPanel() {},
    focusRightTab() {},
    selectRemoteMainPanel() {},
    returnToLocalMainPanel() {},
    async checkStatus() { calls.push('check-status'); return status; },
    async startGateway() { calls.push('start'); return status; },
    async listSessions() { calls.push('list'); throw new Error('a stopped Gateway must not list sessions'); },
    async createSession() { throw new Error('unused'); },
    async openSession() { throw new Error('unused'); },
    async syncSession() { throw new Error('unused'); },
    async setPermission() { throw new Error('unused'); },
  };
}

test('the stopped snapshot keeps only the launch command and no stale rows', async () => {
  const calls: string[] = [];
  const model = new ThreeColumnModel(ports(STOPPED, calls));
  // Seed rows as if a previous Gateway session had been open.
  model.applyState({
    device: { id: 'old-device', label: 'Old', workspaces: [] }, presets: [], settings: {} as never,
    sessions: [SUMMARY],
  });
  assert.equal(model.getSnapshot().sessions.length, 1);
  await model.refresh();
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.gateway, 'stopped');
  assert.equal(snapshot.canStart, true);
  assert.equal(snapshot.command, STOPPED.command);
  assert.deepEqual(snapshot.sessions, []);
  assert.equal(calls.includes('list'), false, 'refresh must not list sessions while stopped');
  assert.deepEqual(calls, ['check-status']);
});

test('a ready Gateway with an unconnected Pi keeps the two layers distinct', async () => {
  const ready: GatewayStatusView = { gateway: 'ready', pi: 'unavailable', command: 'gateway-bridge', canStart: false };
  const model = new ThreeColumnModel(ports(ready));
  await model.checkStatus();
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.gateway, 'ready');
  assert.equal(snapshot.pi, 'unavailable');
  assert.equal(gatewayStatusLabel({ gateway: 'ready', pi: 'unavailable', command: null, canStart: false, linked: true }),
    'Gateway 已就绪 · Pi 适配器未连接');
  assert.equal(gatewayStatusLabel({ gateway: 'ready', pi: 'connected', command: null, canStart: false, linked: true }),
    'Gateway 已就绪 · Pi 适配器已连接');
  assert.equal(gatewayStatusLabel({ gateway: 'stopped', pi: 'unavailable', command: null, canStart: false, linked: false }),
    'Gateway 已停止');
});

test('a disabled host adapter is reported as disabled rather than offline', () => {
  assert.equal(piStateForHostStatus({ kind: 'disabled', hostRef: 'h' }), 'disabled');
  assert.equal(piStateForHostStatus({ kind: 'unavailable' }), 'unavailable');
  assert.equal(piStateForHostStatus({ kind: 'ready' }), 'connected');
  const registry = new PiStatusRegistry();
  assert.equal(registry.get(), 'unavailable');
  registry.record({ kind: 'ready' });
  assert.equal(registry.get(), 'connected');
});

test('the display command quotes arguments without executing anything', () => {
  assert.equal(gatewayCommandLine(undefined), null);
  assert.equal(gatewayCommandLine('  '), null);
  assert.equal(gatewayCommandLine('gateway-bridge', ['--config', 'gateway.json']),
    'gateway-bridge --config gateway.json');
  assert.equal(gatewayCommandLine('C:\\Program Files\\Rovewire\\gateway.exe', ['--config', 'a b.json']),
    '"C:\\Program Files\\Rovewire\\gateway.exe" --config "a b.json"');
});

test('check-status returns structured layers within one second and never spawns', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rovewire-status-'));
  const counter = join(directory, 'spawns.log');
  const transport = createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [COUNTER],
    env: { SPAWN_COUNTER_FILE: counter },
    connectTimeoutMs: 500,
    shutdownTimeoutMs: 300,
  });
  try {
    const checker = new GatewayStatusChecker({
      transport,
      gatewayMode: 'owned',
      gatewayCommand: process.execPath,
      gatewayArgs: [COUNTER],
      hostSessions: true,
      registryPath: join(directory, 'missing-status.json'),
      probe: async () => ({ gateway: 'stopped', pi: 'unavailable' }),
    }, async () => { await transport.connect().catch(() => undefined); });
    const started = Date.now();
    const status = await checker.check();
    assert.ok(Date.now() - started < 1_000, 'a status check must answer inside the 1 s budget');
    assert.deepEqual({ gateway: status.gateway, pi: status.pi, canStart: status.canStart }, {
      gateway: 'stopped', pi: 'unavailable', canStart: true,
    });
    assert.match(status.command ?? '', /spawn-counter-gateway/);
    assert.equal(existsSync(counter), false, 'a read-only status check must not spawn the configured command');
    assert.equal(transport.pid, undefined, 'the transport still owns no child after a status check');
    // A real launch through the same configured entry point does spawn once.
    await checker.start();
    assert.equal(existsSync(counter), true, 'the configured command is the one the launch path uses');
    assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1);
  } finally {
    await transport.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a ready registry plus a live link reports an unconnected Pi distinctly', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rovewire-registry-'));
  try {
    const registryPath = join(directory, 'status.json');
    writeFileSync(registryPath, JSON.stringify({ version: 1, gateway: 'ready', pid: process.pid, pi: 'unavailable' }));
    const checker = new GatewayStatusChecker({
      transport: { running: true, state: 'ready' },
      gatewayMode: 'owned', gatewayCommand: 'gateway-bridge', hostSessions: true, registryPath,
    });
    const status = await checker.check();
    assert.equal(status.gateway, 'ready');
    assert.equal(status.pi, 'unavailable');
    assert.equal(status.canStart, false, 'a running Gateway is not launched again');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a stale registry pid is treated as a stopped Gateway', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rovewire-stale-'));
  try {
    const registryPath = join(directory, 'status.json');
    // 2^31-1 is not a live pid on any supported platform.
    writeFileSync(registryPath, JSON.stringify({ version: 1, gateway: 'ready', pid: 2_147_483_647, pi: 'connected' }));
    const checker = new GatewayStatusChecker({
      transport: { running: false, state: 'idle' }, gatewayMode: 'owned', gatewayCommand: 'gateway-bridge', hostSessions: true, registryPath,
    });
    const status = await checker.check();
    assert.equal(status.gateway, 'stopped');
    assert.equal(status.canStart, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function routeHarness(status: GatewayStatusSnapshot) {
  let handler: ((request: unknown, response: unknown) => Promise<void> | void) | undefined;
  const server: RemoteUiWebServer = { host: '127.0.0.1', port: 18491,
    register(route) { handler = route.handler as typeof handler; return () => {}; } };
  let stateCalls = 0;
  const bridge = {
    async state() { stateCalls += 1; return { sessions: [SUMMARY] }; },
  } as unknown as RemoteUiBridge;
  const settings = { async read() { return { gatewayMode: 'owned' }; } } as unknown as RemoteUiSettingsController;
  const provider = { check: async () => status, start: async () => status };
  registerRemoteUiRoutes(server, bridge, settings, undefined, undefined, provider);
  return { handler: handler!, stateCalls: () => stateCalls };
}

function request(method: string, url: string, headers: Record<string, string>, body = '') {
  return { method, url, headers, async *[Symbol.asyncIterator]() { if (body !== '') yield Buffer.from(body); } };
}

function response() {
  return {
    status: 0, body: '',
    writeHead(status: number) { this.status = status; },
    end(body?: string) { this.body = body ?? ''; },
  };
}

test('the state route answers 200 with layered fields and no session list while stopped', async () => {
  const harness = routeHarness({ gateway: 'stopped', pi: 'unavailable', command: 'gateway-bridge', canStart: true, linked: false });
  const reply = response();
  await harness.handler(request('GET', '/rovewire-connect/state', { host: '127.0.0.1:18491' }), reply);
  assert.equal(reply.status, 200);
  const body = JSON.parse(reply.body) as Record<string, unknown>;
  assert.equal(body.gateway, 'stopped');
  assert.equal(body.pi, 'unavailable');
  assert.equal(body.command, 'gateway-bridge');
  assert.equal(body.canStart, true);
  assert.deepEqual(body.sessions, []);
  assert.equal(harness.stateCalls(), 0, 'a stopped Gateway must not reach the panel provider');
});

test('the launch action reports canStart false and a copyable command in a browser', async () => {
  const harness = routeHarness({ gateway: 'stopped', pi: 'unavailable', command: 'gateway-bridge --config gateway.json', canStart: true, linked: false });
  const reply = response();
  await harness.handler(request('POST', '/rovewire-connect/action',
    { host: '127.0.0.1:18491', origin: 'http://127.0.0.1:18491', 'content-type': 'application/json' },
    '{"type":"launch"}'), reply);
  assert.equal(reply.status, 200);
  const body = JSON.parse(reply.body) as Record<string, unknown>;
  assert.equal(body.canStart, false);
  assert.equal(body.command, 'gateway-bridge --config gateway.json');
  assert.match(String(body.message), /cannot start a local process/);
});

test('the check-status route is read-only and returns the layered fields', async () => {
  const harness = routeHarness({ gateway: 'ready', pi: 'unavailable', command: 'gateway-bridge', canStart: false, linked: false });
  const reply = response();
  await harness.handler(request('GET', '/rovewire-connect/check-status', { host: '127.0.0.1:18491' }), reply);
  assert.equal(reply.status, 200);
  const body = JSON.parse(reply.body) as Record<string, unknown>;
  assert.equal(body.gateway, 'ready');
  assert.equal(body.pi, 'unavailable');
  assert.equal(harness.stateCalls(), 0, 'check-status never asks the panel provider for state');
});

test('a slow linked projection cannot push /state past its one second budget', async () => {
  let handler: ((request: unknown, response: unknown) => Promise<void> | void) | undefined;
  const server: RemoteUiWebServer = { host: '127.0.0.1', port: 18492,
    register(route) { handler = route.handler as typeof handler; return () => {}; } };
  const never = new Promise<never>(() => {});
  const bridge = { state: async () => await never } as unknown as RemoteUiBridge;
  const settings = { async read() { return {}; } } as unknown as RemoteUiSettingsController;
  // Pi connected so the slow projection is actually attempted; an offline Pi
  // now short-circuits with an explicit layer report instead.
  const status = { check: async () => ({ gateway: 'ready' as const, pi: 'connected' as const, command: 'gateway-bridge', canStart: false, linked: true }) };
  registerRemoteUiRoutes(server, bridge, settings, undefined, undefined, status);
  const reply = response();
  const started = Date.now();
  await handler!(request('GET', '/rovewire-connect/state', { host: '127.0.0.1:18492' }), reply);
  assert.ok(Date.now() - started < 1_200, 'the bounded route stays near the one second budget');
  assert.equal(reply.status, 200);
  const body = JSON.parse(reply.body) as Record<string, unknown>;
  assert.equal(body.stateDetail, 'pending');
  assert.equal(body.gateway, 'ready');
});

test('the displayed start command prefers the official terminal entry over the internal bridge', async () => {
  const checker = new GatewayStatusChecker({
    gatewayMode: 'owned',
    gatewayCommand: 'C:/Rovewire/rovewire-gateway.exe',
    gatewayArgs: ['bridge', '--config', 'gateway.json'],
    startCommand: 'C:/Rovewire/rovewire-gateway.exe',
    startArgs: ['start'],
    probe: async () => ({ gateway: 'stopped', pi: 'unavailable' }),
  });
  const status = await checker.check();
  assert.equal(status.command, 'C:/Rovewire/rovewire-gateway.exe start',
    'the copyable command is the official start entry, not the internal bridge');
});

test('a ready Gateway is only attachable when the bridge is attach-only', async () => {
  const base = {
    gatewayMode: 'owned' as const,
    gatewayCommand: 'gateway.exe',
    gatewayArgs: ['bridge'],
    probe: async () => ({ gateway: 'ready' as const, pi: 'unavailable' as const }),
  };
  const owned = await new GatewayStatusChecker(base).check();
  assert.equal(owned.canAttach, false, 'an owned bridge must stay store-only in a status read');
  const attached = await new GatewayStatusChecker({ ...base, attachOnReady: true }).check();
  assert.equal(attached.canAttach, true);
  assert.equal(attached.linked, false);
});

test('a ready attach-only Gateway reports attach required and never opens the link inside /state', async () => {
  let attachCalls = 0;
  const harness = routeHarness({ gateway: 'ready', pi: 'unavailable', command: 'gateway.exe start', canStart: false, linked: false, canAttach: true });
  const withAttach = {
    check: async () => ({ gateway: 'ready' as const, pi: 'unavailable' as const, command: 'gateway.exe start', canStart: false, linked: attachCalls > 0, canAttach: true }),
    attach: async () => { attachCalls += 1; },
  };
  let handler: ((request: unknown, response: unknown) => Promise<void> | void) | undefined;
  const server: RemoteUiWebServer = { host: '127.0.0.1', port: 18493,
    register(route) { handler = route.handler as typeof handler; return () => {}; } };
  const bridge = { state: async () => ({ sessions: [SUMMARY] }) } as unknown as RemoteUiBridge;
  const settings = { async read() { return {}; } } as unknown as RemoteUiSettingsController;
  registerRemoteUiRoutes(server, bridge, settings, undefined, undefined, withAttach);

  const first = response();
  await handler!(request('GET', '/rovewire-connect/state', { host: '127.0.0.1:18493' }), first);
  const body = JSON.parse(first.body) as Record<string, unknown>;
  assert.equal(body.attach, 'required', 'the first read asks the panel for the explicit attach');
  assert.equal(body.linked, false);
  assert.deepEqual(body.sessions, [], 'the read never renders an empty list as if it were the real one');
  assert.equal(attachCalls, 0, '/state must not perform the cold attach inside its read budget');

  const attached = response();
  await handler!(request('POST', '/rovewire-connect/action',
    { host: '127.0.0.1:18493', origin: 'http://127.0.0.1:18493', 'content-type': 'application/json' },
    '{"type":"attach"}'), attached);
  assert.equal(attached.status, 200);
  assert.equal(attachCalls, 1);
  assert.equal((JSON.parse(attached.body) as Record<string, unknown>).attached, true);

  const after = response();
  await handler!(request('GET', '/rovewire-connect/state', { host: '127.0.0.1:18493' }), after);
  const live = JSON.parse(after.body) as Record<string, unknown>;
  assert.equal(live.attach, 'ready');
  assert.equal(live.linked, true);
});

test('concurrent attach requests share one bridge connect', async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const checker = new GatewayStatusChecker({
    gatewayMode: 'owned', gatewayCommand: 'gateway.exe', gatewayArgs: ['bridge'], attachOnReady: true,
    transport: { running: false, state: 'idle' },
    probe: async () => ({ gateway: 'ready', pi: 'unavailable' }),
  }, async () => {}, false, async () => {
    calls += 1;
    await new Promise<void>((resolve) => { release = resolve; });
  });
  const one = checker.attach();
  const two = checker.attach();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1, 'a second panel request joins the in-flight attach');
  release?.();
  await Promise.all([one, two]);
});

test('a control probe proving the instance dead overrides a stale live link', async () => {
  const detaches: string[] = [];
  let linkRunning = true;
  const checker = new GatewayStatusChecker({
    gatewayMode: 'owned',
    gatewayCommand: 'gateway.exe',
    gatewayArgs: ['bridge'],
    hostSessions: true,
    // The bundled bridge has not noticed yet: its stdio link is still "ready".
    transport: { get running() { return linkRunning; }, state: 'ready' },
    probe: async () => ({ gateway: 'stopped', pi: 'unavailable' }),
    piProbe: () => 'connected',
    detach: async () => { detaches.push('detach'); linkRunning = false; },
  });
  const status = await checker.check();
  assert.equal(status.gateway, 'stopped');
  assert.equal(status.pi, 'unavailable');
  assert.equal(status.linked, false, 'a dead Gateway is not a live link');
  assert.equal(status.canStart, true);
  assert.deepEqual(detaches, ['detach'], 'the stale link is released once');
});

test('a control probe that cannot answer leaves a ready link alone', async () => {
  let detaches = 0;
  const checker = new GatewayStatusChecker({
    gatewayMode: 'owned', gatewayCommand: 'gateway.exe', gatewayArgs: ['bridge'], hostSessions: true,
    transport: { running: true, state: 'ready' },
    probe: async () => ({}),
    detach: async () => { detaches += 1; },
  });
  const status = await checker.check();
  assert.equal(status.gateway, 'ready');
  assert.equal(detaches, 0, 'an inconclusive probe never tears down a live link');
});

test('a ready Gateway with Pi unavailable skips the host projection and names the missing layer', async () => {
  let handler: ((request: unknown, response: unknown) => Promise<void> | void) | undefined;
  const server: RemoteUiWebServer = { host: '127.0.0.1', port: 18494,
    register(route) { handler = route.handler as typeof handler; return () => {}; } };
  let stateCalls = 0;
  const bridge = { async state() { stateCalls += 1; return { sessions: [] }; } } as unknown as RemoteUiBridge;
  const settings = { async read() { return {}; } } as unknown as RemoteUiSettingsController;
  const status = { check: async () => ({
    gateway: 'ready' as const, pi: 'unavailable' as const, command: 'gateway.exe start',
    canStart: false, linked: true, canAttach: false,
  }) };
  registerRemoteUiRoutes(server, bridge, settings, undefined, undefined, status);
  const reply = response();
  const started = Date.now();
  await handler!(request('GET', '/rovewire-connect/state', { host: '127.0.0.1:18494' }), reply);
  const body = JSON.parse(reply.body) as Record<string, unknown>;
  assert.equal(body.gateway, 'ready');
  assert.equal(body.pi, 'unavailable');
  assert.equal(body.piOffline, 'unavailable');
  assert.deepEqual(body.sessions, []);
  assert.equal(body.stateDetail, undefined, 'no budget-expired projection fallback');
  assert.equal(stateCalls, 0, 'a known-offline adapter does not pay for a failing projection');
  assert.ok(Date.now() - started < 1_000, 'the bounded read still answers fast');
});

function linkedPanel(options: { hostSessions?: boolean; registryPath?: string } = {}) {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'retained', workspaceId: 'pi-workspace', title: 'Retained', history: [] });
  const transport = createGatewayTransport({
    attach: { ...gateway.attach(), identity: 'a'.repeat(64), address: 'b'.repeat(64) },
    hostSessions: true,
  });
  const replica = new SessionReplica({ store: new MemoryReplicaStore(), transport });
  const requester = new HostSessionRequester(transport, replica);
  const settings = { async read() { return {}; } } as unknown as RemoteUiSettingsController;
  const cache = new PiStatusRegistry();
  const panel = new HostSessionRequesterUi(requester, settings, cache);
  let control: Partial<GatewayStatusSnapshot> = {};
  const checker = new GatewayStatusChecker({
    hostSessions: true, transport, ...options,
    piProbe: () => cache.get(),
    probe: async () => control,
  });
  let handler: Parameters<RemoteUiWebServer['register']>[0]['handler'] | undefined;
  const server: RemoteUiWebServer = { host: '127.0.0.1', port: 18491,
    register(route) { handler = route.handler; return () => {}; } };
  const bridge = { async state() { return { sessions: [] }; } } as unknown as RemoteUiBridge;
  registerRemoteUiRoutes(server, bridge, settings, undefined, panel, checker);
  async function read(path = 'state') {
    const reply = response();
    await handler!(request('GET', '/rovewire-connect/' + path, { host: '127.0.0.1:18491' }), reply);
    assert.equal(reply.status, 200);
    return JSON.parse(reply.body) as Record<string, unknown>;
  }
  return { gateway, transport, cache, read, report(value: Partial<GatewayStatusSnapshot>) { control = value; } };
}

test('a linked panel discovers Pi on the first catalog read and refreshes its cached status', async (t) => {
  const { gateway, transport, read } = linkedPanel();
  t.after(() => transport.close());
  await transport.connect();
  assert.equal((await read('check-status')).pi, 'unavailable');
  assert.equal(gateway.hostDescribeCalls, 0);
  const first = await read();
  assert.equal(first.pi, 'connected');
  assert.equal(first.hostSessions, true);
  assert.deepEqual(first.hostStatus, { kind: 'ready' });
  assert.equal((first.sessions as unknown[]).length, 1);
  assert.equal((await read('check-status')).pi, 'connected');
  assert.equal(gateway.hostCatalogCalls, 1);
  gateway.setHosts([]);
  const empty = await read();
  assert.equal(empty.pi, 'unavailable');
  assert.deepEqual(empty.sessions, []);
  gateway.setHosts([{ hostRef: 'instance-1:adapter', displayName: 'Pi', operations: ['catalog'] }]);
  assert.equal((await read()).pi, 'connected');
  assert.equal(gateway.hellos, 1);
});

test('a negative control reply, a disabled panel and a missing link never probe the catalog', async (t) => {
  const disabled = linkedPanel({ hostSessions: false });
  t.after(() => disabled.transport.close());
  await disabled.transport.connect();
  assert.equal((await disabled.read()).piOffline, 'disabled');
  assert.equal(disabled.gateway.hostDescribeCalls, 0);

  const { gateway, transport, cache, read, report } = linkedPanel();
  t.after(() => transport.close());
  report({ gateway: 'ready' });
  assert.equal((await read()).linked, false);
  assert.equal(gateway.hellos, 0);
  await transport.connect();
  cache.record({ kind: 'ready' });
  report({ gateway: 'ready', pi: 'unavailable' });
  assert.equal((await read()).piOffline, 'unavailable');
  report({ gateway: 'stopped' });
  assert.equal((await read()).gateway, 'stopped');
  assert.equal(gateway.hostDescribeCalls, 0);
});

test('an explicit registry result takes precedence over cached Pi state on a linked panel', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rovewire-pi-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const registryPath = join(directory, 'status.json');
  const { gateway, transport, cache, read } = linkedPanel({ registryPath });
  t.after(() => transport.close());
  await transport.connect();
  cache.record({ kind: 'ready' });
  writeFileSync(registryPath, JSON.stringify({ gateway: 'ready', pi: 'unavailable' }));
  assert.equal((await read()).piOffline, 'unavailable');
  assert.equal(gateway.hostDescribeCalls, 0);
  cache.record({ kind: 'unavailable' });
  writeFileSync(registryPath, JSON.stringify({ gateway: 'ready' }));
  assert.equal((await read()).pi, 'connected');
  assert.equal(gateway.hostCatalogCalls, 1);
});

test('a disconnected link between describe and catalog never triggers another Hello', async (t) => {
  const { gateway, transport, cache, read } = linkedPanel();
  t.after(() => transport.close());
  await transport.connect();
  cache.record({ kind: 'ready' });
  const describe = transport.hostDescribe.bind(transport);
  transport.hostDescribe = async (options) => {
    const result = await describe(options);
    await transport.disconnect();
    return result;
  };
  const state = await read();
  assert.equal(gateway.hostDescribeCalls, 1);
  assert.equal(gateway.hellos, 1);
  assert.equal(gateway.hostCatalogCalls, 0);
  assert.deepEqual(state.sessions, []);
});

test('a replacement link cannot serve the second half of a status read', async (t) => {
  const { gateway, transport, read } = linkedPanel();
  t.after(() => transport.close());
  await transport.connect();
  const describe = transport.hostDescribe.bind(transport);
  transport.hostDescribe = async (options) => {
    const result = await describe(options);
    await transport.disconnect();
    await transport.connect();
    return result;
  };
  const state = await read();
  assert.equal(gateway.hellos, 2);
  assert.equal(gateway.hostDescribeCalls, 1);
  assert.equal(gateway.hostCatalogCalls, 0);
  assert.equal(state.pi, 'unavailable');
  assert.deepEqual(state.sessions, []);
});
