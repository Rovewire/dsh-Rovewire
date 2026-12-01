import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import {
  AGENT_PROFILE_SCHEMA, Config, ConfigError, FULL_ACCESS_WARNING, READ_ONLY_PRESET, RovewirePlugin,
  createRovewirePlugin, resolveConfig, SESSION_EVENT_SCHEMA,
  type Config as PluginConfig, type NewSessionScreen, type RovewireConnectHost, type RovewireConnectionService,
} from '../src/index.js';
import {
  createAttachedGateway, FAKE_ATTEMPT_ID, FAKE_DETAIL_REF, FAKE_DETAIL_SHA256, FAKE_SESSION_ID, FakeCore,
} from './fixtures/fake-gateway.js';

const DEVICE = {
  id: 'device',
  workspaces: [{ id: 'explicit' }, { id: 'wide', mode: 'unrestricted' as const }],
};
const SELECTION = { deviceId: DEVICE.id, workspaceId: 'explicit', presetId: READ_ONLY_PRESET.id };
const WIDE_SELECTION = { ...SELECTION, workspaceId: 'wide' };

class ScriptedGateway extends FakeCore {
  dropAfterCommit: 'create_session' | 'submit_turn' | undefined;
  queued = false;

  override async handle(text: string): Promise<string | null> {
    const reply = await super.handle(text);
    const { method, request_id } = JSON.parse(text) as { method?: string; request_id: string };
    if (method !== undefined && method === this.dropAfterCommit) {
      this.dropAfterCommit = undefined;
      this.droppedStream = true;
      return null;
    }
    if (method === 'submit_turn' && this.queued && reply !== null) {
      const record = this.records.get(request_id)!.record;
      record.state = 'queued';
      record.attempt_id = null;
      return JSON.stringify({ status: 'ok', body: { method, data: record } });
    }
    return reply;
  }

  completeTurn(detailId: string): void {
    const session = this.sessions.get(this.sessionId)!;
    const task = session.tasks.at(-1)!;
    const attempt = task.attempts[0]!;
    const events = [
      ['reasoning_text', { text: 'Published reasoning summary' }],
      ['step_state', { state: 'running' }],
      ['tool_call', { name: 'unknown_tool', operation: 'inspect', status: 'completed',
        summary: { target: '<b>literal text</b>' }, detail_ref: detailId }],
      ['host.event', { optional: true, host: 'test.dsh', event: 'extension.summary', summary: {} }],
      ['host.event', { optional: true, host: 'test.dsh', event: 'unknown', render_hint: 'omit', summary: {} }],
      ['step_state', { state: 'completed' }],
      ['agent_output', { text: 'Turn completed' }],
      ['attempt_state', { outcome: 'completed' }],
      ['task_state', { state: 'completed' }],
    ] as const;
    for (const [event_kind, payload] of events) {
      session.log.push({
        schema: SESSION_EVENT_SCHEMA,
        session_id: this.sessionId,
        session_cursor: session.log.length + 1,
        event_kind, payload, occurred_at: 1_700_000_000,
        task_id: task.task_id, attempt_id: attempt.attempt_id, step_id: FAKE_ATTEMPT_ID,
      });
    }
    session.tasks = session.tasks.map((entry) => entry === task
      ? { ...entry, state: 'completed', attempts: [{ ...attempt, outcome: 'completed' }] }
      : entry);
  }
}

class MockHost implements RovewireConnectHost {
  entry: Parameters<RovewireConnectHost['registerNavigation']>[0] | undefined;
  confirmed = false;
  notices: Parameters<RovewireConnectHost['confirmFullAccess']>[0][] = [];

  registerNavigation(entry: NonNullable<MockHost['entry']>) {
    assert.equal(this.entry, undefined);
    this.entry = entry;
    return () => { this.entry = undefined; };
  }

  async confirmFullAccess(notice: MockHost['notices'][number]) {
    this.notices.push(notice);
    return this.confirmed;
  }
}

async function boot(core: ScriptedGateway, host: MockHost, extra?: Partial<PluginConfig>) {
  const ctx = new Context();
  const plugin = createRovewirePlugin({ attach: createAttachedGateway(core), connect: host });
  const fiber = ctx.plugin(plugin, { transport: 'gateway', gatewayMode: 'attached',
    storage: 'memory', device: DEVICE, ...extra });
  await fiber;
  const service = ctx.get('rovewire') as RovewireConnectionService;
  return { fiber, service };
}

test('bundle schema preserves defaults and rejects invalid device, profile, and Gateway combinations', async () => {
  const defaults = resolveConfig(Config({}));
  assert.equal(defaults.transport, 'stdio');
  assert.deepEqual(defaults.capabilities, ['lookup_receipt', 'resume_events', 'fetch_artifact']);
  assert.equal(defaults.workspaceExposure.mode, 'whitelist');
  assert.deepEqual(defaults.workspaceExposure.directories, []);
  assert.deepEqual(defaults.permissionPresets, [READ_ONLY_PRESET]);
  assert.throws(() => resolveConfig({ transport: 'gateway', gatewayMode: 'attached', gatewayCommand: 'other' }), ConfigError);
  assert.throws(() => resolveConfig({ device: { ...DEVICE, workspaces: [DEVICE.workspaces[0], DEVICE.workspaces[0]] } }), ConfigError);
  assert.throws(() => resolveConfig({ workspaceExposure: { directories: [{ id: 'a', directory: 'relative' }] } }), ConfigError);
  const preset = { ...READ_ONLY_PRESET, profile: { ...READ_ONLY_PRESET.profile, unknownRequired: true } };
  assert.throws(() => resolveConfig(Config({ permissionPresets: [preset] })), /supported roverire/);

  const ctx = new Context();
  const fiber = ctx.plugin(RovewirePlugin, { transport: 'gateway', gatewayMode: 'attached', storage: 'memory' });
  await assert.rejects(Promise.resolve(fiber), /requires an authenticated Gateway attachment adapter/);
  assert.equal(ctx.reflect.get('rovewire', false), undefined);
});

test('Cordis disable/remove reaps owned Gateway and only detaches shared Gateway', async () => {
  const ctx = new Context();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gateway.js', import.meta.url));
  const config: PluginConfig = { transport: 'gateway', gatewayCommand: process.execPath,
    gatewayArgs: [fixture], storage: 'memory' };
  const owned = ctx.plugin(RovewirePlugin, config);
  await owned;
  try {
    const service = ctx.get('rovewire') as RovewireConnectionService;
    assert.equal(service.pid, undefined);
    await service.gateway!.connect();
    const pid = service.pid;
    assert.ok(pid);
    await owned.dispose();
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(ctx.reflect.get('rovewire', false), undefined);
  } finally {
    await owned.dispose();
  }

  const core = new ScriptedGateway();
  const host = new MockHost();
  const active = await boot(core, host);
  const sharedPlugin = createRovewirePlugin({ attach: createAttachedGateway(core), connect: host });
  try {
    assert.equal(active.service.pid, undefined);
    await active.service.gateway!.connect();
    await active.fiber.dispose();
    assert.equal(host.entry, undefined);
    assert.equal(core.detached, 1);
    assert.equal(await core.handle(JSON.stringify({
      method: 'lookup', request_id: 'unbound',
    })) !== null, true);

    const reenabled = ctx.plugin(sharedPlugin, { transport: 'gateway', gatewayMode: 'attached', storage: 'memory' });
    await reenabled;
    assert.ok(host.entry);
    await reenabled.dispose();
    assert.equal(host.entry, undefined);
    assert.equal(ctx.reflect.get('rovewire', false), undefined);
    assert.equal(core.detached, 1, 'unused activation never opened a Gateway link');
  } finally {
    await active.fiber.dispose();
  }
});

test('Connect creates only a Session and presents two serial turns with lazy, verified offline detail', async (t) => {
  const core = new ScriptedGateway();
  const host = new MockHost();
  const { fiber } = await boot(core, host);
  t.after(() => fiber.dispose());
  assert.equal(core.calls.length, 0);
  assert.equal(host.entry?.label, 'Rovewire Connect');
  const screen = host.entry!.open();
  assert.deepEqual(screen.device?.workspaces.map((workspace) => workspace.id), ['explicit', 'wide']);
  const conversation = await screen.create(SELECTION);
  assert.equal(conversation.sessionId, FAKE_SESSION_ID);
  assert.deepEqual(core.calls.map(({ method }) => method), ['hello', 'create_session']);
  assert.equal(core.sessions.get(FAKE_SESSION_ID)?.tasks.length, 0);
  assert.equal(core.sessions.get(FAKE_SESSION_ID)?.log.length, 0);
  const creation = core.calls[1]!.body;
  assert.deepEqual(Object.keys(creation).sort(), ['method', 'profile_json', 'request_id', 'workspace_id']);
  assert.deepEqual(JSON.parse(String(creation.profile_json)), READ_ONLY_PRESET.profile);

  const first = conversation.submit('first');
  await assert.rejects(conversation.submit('concurrent'), { code: 'backpressure' });
  await first;
  assert.equal(conversation.canSubmit, false);
  core.completeTurn(FAKE_DETAIL_REF);
  await conversation.refresh();
  assert.equal(conversation.canSubmit, true);
  await conversation.submit('second');
  core.completeTurn('not-cached');
  await conversation.refresh();
  const view = await conversation.read();
  assert.equal(view.confirmedCursor, 20);
  assert.equal(view.tasks.length, 2);
  assert.deepEqual(view.tasks.map((task) => task.state), ['completed', 'completed']);
  assert.deepEqual(view.rows.flatMap((row) => row.kind === 'user' ? [row.text] : []), ['first', 'second']);
  for (const kind of ['reasoning', 'agent', 'task', 'attempt', 'step', 'tool', 'host']) {
    assert.equal(view.rows.some((row) => row.kind === kind), true, kind);
  }
  assert.equal(view.rows.filter(({ kind }) => kind === 'host').length, 2);
  const [firstTool, secondTool] = view.rows.filter(({ kind }) => kind === 'tool');
  assert.ok(firstTool?.kind === 'tool' && secondTool?.kind === 'tool');
  assert.equal(firstTool.name, 'unknown_tool');
  assert.equal(firstTool.operation, 'inspect');
  assert.equal(firstTool.status, 'completed');
  assert.equal(firstTool.summary, '{"target":"<b>literal text</b>"}');
  assert.equal(firstTool.hasDetail, true);
  assert.equal(core.calls.some(({ method }) => method === 'get_detail'), false);
  await assert.rejects(conversation.expandDetail(1), { code: 'invalid_input' });
  assert.deepEqual(await conversation.expandDetail(firstTool.cursor),
    { state: 'verified', content: 'hello', sha256: FAKE_DETAIL_SHA256 });

  const count = core.calls.length;
  core.fail('get_detail', 'disconnected');
  assert.deepEqual(await conversation.read(), view);
  assert.equal((await conversation.expandDetail(firstTool.cursor)).state, 'verified');
  assert.equal(core.calls.length, count);
  assert.deepEqual(await conversation.expandDetail(secondTool.cursor),
    { state: 'reconnect_required', message: 'reconnect required' });
  assert.equal((await conversation.read()).confirmedCursor, view.confirmedCursor);
  const submits = core.calls.filter(({ method }) => method === 'submit_turn');
  assert.equal(submits.length, 2);
  assert.notEqual(submits[0]!.body.request_id, submits[1]!.body.request_id);
});

test('lost replies recover only by original Request ID and queued state keeps the composer locked', async (t) => {
  const core = new ScriptedGateway();
  const host = new MockHost();
  const { fiber } = await boot(core, host);
  t.after(() => fiber.dispose());
  const screen: NewSessionScreen = host.entry!.open();
  core.dropAfterCommit = 'create_session';
  await assert.rejects(screen.create(SELECTION), { code: 'disconnected' });
  await assert.rejects(screen.create(SELECTION), { code: 'backpressure' });
  const conversation = await screen.recoverCreation();
  assert.ok(conversation);
  core.dropAfterCommit = 'submit_turn';
  await assert.rejects(conversation.submit('kept request'), { code: 'disconnected' });
  await assert.rejects(conversation.submit('duplicate'), { code: 'backpressure' });
  assert.equal((await conversation.recoverTurn())?.state, 'running');
  assert.equal(conversation.canSubmit, false);
  core.completeTurn(FAKE_DETAIL_REF);
  await conversation.refresh();
  core.queued = true;
  assert.equal((await conversation.submit('queued')).state, 'queued');
  await assert.rejects(conversation.submit('new request'), { code: 'backpressure' });

  const create = core.calls.filter(({ method }) => method === 'create_session');
  const submit = core.calls.filter(({ method }) => method === 'submit_turn');
  const lookup = core.calls.filter(({ method }) => method === 'lookup');
  assert.equal(create.length, 1);
  assert.equal(submit.length, 2);
  assert.deepEqual(lookup.map(({ body }) => body.request_id), [create[0]!.body.request_id, submit[0]!.body.request_id]);
});

test('requester rejects unknown selection, missing Full Access consent, and profile escalation before RPC', async (t) => {
  const core = new ScriptedGateway();
  const host = new MockHost();
  const readWrite = { ...READ_ONLY_PRESET, id: 'read-write',
    profile: { ...READ_ONLY_PRESET.profile, permissions: { ...READ_ONLY_PRESET.profile.permissions, workspace_write: true } } };
  const { fiber } = await boot(core, host, { permissionPresets: [READ_ONLY_PRESET, readWrite] });
  t.after(() => fiber.dispose());
  const screen = host.entry!.open();
  await assert.rejects(screen.create({ ...SELECTION, workspaceId: 'implicit' }), { code: 'grant_denied' });
  await assert.rejects(screen.create({ ...SELECTION, presetId: 'read-write' }), { code: 'grant_denied' });
  await assert.rejects(screen.create(WIDE_SELECTION), { code: 'grant_denied' });
  assert.equal(core.calls.length, 0);
  assert.deepEqual(host.notices, [{ scope: 'create-session', workspaceId: 'wide', deviceId: 'device',
    warning: FULL_ACCESS_WARNING }]);
  host.confirmed = true;
  core.fail('create_session', 'grant_denied');
  await assert.rejects(screen.create(WIDE_SELECTION), { code: 'grant_denied' });
  assert.equal(core.sessions.size, 0, 'executor remains authoritative after requester consent');
  await screen.create(WIDE_SELECTION);
  assert.equal(core.sessions.size, 1);
});

test('executor exposure is explicit, requires enforcement and confirms Full Access separately', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const selected = join(dir, 'selected');
  await mkdir(selected);
  const profile = READ_ONLY_PRESET.profile;
  const core = new ScriptedGateway();
  const host = new MockHost();
  const active = await boot(core, host, { workspaceExposure: { directories: [{ id: 'selected', directory: selected }] } });
  t.after(() => active.fiber.dispose());
  let checks = 0;
  const policy = { canEnforce: async () => { checks += 1; return true; } };
  await assert.rejects(active.service.authorizeWorkspace('other', profile, policy), { code: 'grant_denied' });
  await assert.rejects(active.service.authorizeWorkspace('selected', { ...profile,
    permissions: { ...profile.permissions, approval_policy: 'on_request' } }, policy), { code: 'grant_denied' });
  await assert.rejects(active.service.authorizeWorkspace('selected', { schema: AGENT_PROFILE_SCHEMA,
    software: 'dsh', permissions: { ...profile.permissions, network: true } }, policy), { code: 'grant_denied' });
  assert.equal(checks, 0);
  await assert.rejects(active.service.authorizeWorkspace('selected', profile, { canEnforce: async () => false }),
    /cannot enforce/);
  assert.equal((await active.service.authorizeWorkspace('selected', profile, policy)).directory, selected);

  const wide = await boot(new ScriptedGateway(), new MockHost(), { workspaceExposure: {
    mode: 'unrestricted', directories: [{ id: 'selected', directory: selected }],
  } });
  t.after(() => wide.fiber.dispose());
  await assert.rejects(wide.service.authorizeWorkspace('selected', profile, policy), /explicit confirmation/);
  assert.equal((await wide.service.authorizeWorkspace('selected', profile, {
    ...policy,
    confirmFullAccess: async (notice) => {
      assert.equal(notice.warning, FULL_ACCESS_WARNING);
      assert.equal(notice.scope, 'expose-workspace');
      return true;
    },
  })).mode, 'unrestricted');
});

test('the lifecycle adapter does zero work for ordinary local and mismatched session events', async () => {
  const core = new ScriptedGateway();
  const { fiber, service } = await boot(core, new MockHost());
  let ingress = 0;
  let projection = 0;
  const publish = async () => { projection += 1; ingress += 1; await service.gateway!.connect(); };
  try {
    const binding = { requestId: 'explicit-remote-request', sessionId: FAKE_SESSION_ID };
    const release = service.lifecycle.bind(binding);
    assert.equal(await service.lifecycle.forward(undefined, publish), false);
    assert.equal(await service.lifecycle.forward({ sessionId: binding.sessionId }, publish), false);
    assert.equal(await service.lifecycle.forward({ ...binding, requestId: 'native-local-id' }, publish), false);
    assert.equal(await service.lifecycle.forward({ ...binding, sessionId: FAKE_ATTEMPT_ID }, publish), false);
    assert.deepEqual([projection, ingress, core.calls.length], [0, 0, 0]);
    assert.equal(await service.lifecycle.forward(binding, publish), true);
    release();
    assert.equal(await service.lifecycle.forward(binding, publish), false);
    assert.deepEqual([projection, ingress, core.calls.length], [1, 1, 1]);
    service.lifecycle.bind(binding);
    release(); // A stale disposer cannot revoke the new binding.
    await fiber.dispose();
    assert.equal(await service.lifecycle.forward(binding, publish), false);
    assert.deepEqual([projection, ingress, core.calls.length], [1, 1, 1]);
  } finally {
    await fiber.dispose();
  }
});
