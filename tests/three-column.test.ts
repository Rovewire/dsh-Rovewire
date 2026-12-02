import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import {
  AGENT_PROFILE_SCHEMA, FULL_ACCESS_WARNING, READ_ONLY_PRESET,
  createRovewirePlugin, type AgentPermissionPreset, type RovewireConnectionService,
} from '../src/index.js';
import { createAttachedGateway, FAKE_ATTEMPT_ID, FAKE_DETAIL_REF, FAKE_SESSION_ID, FakeCore } from './fixtures/fake-gateway.js';

const DEVICE = {
  id: 'device',
  label: 'Fixture device',
  workspaces: [
    { id: 'explicit', label: 'Explicit', ceiling: { software: 'dsh', workspaceWrite: true, network: true } },
    { id: 'wide', label: 'Wide', mode: 'unrestricted' as const, ceiling: { software: 'dsh', workspaceWrite: true, network: true } },
  ],
};
const FULL_ACCESS: AgentPermissionPreset = {
  id: 'full-access',
  label: 'Full access',
  profile: {
    schema: AGENT_PROFILE_SCHEMA,
    software: 'dsh',
    permissions: { workspace_write: true, network: true, approval_policy: 'never' },
  },
};

class ScriptedGateway extends FakeCore {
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
        schema: 'roverire.session-event.v1',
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

class Host {
  entry: unknown;
  registerNavigation(entry: unknown) {
    this.entry = entry;
    return () => { this.entry = undefined; };
  }
  async confirmFullAccess() { return true; }
}

async function boot(core: FakeCore, dir: string) {
  const ctx = new Context();
  const plugin = createRovewirePlugin({ attach: createAttachedGateway(core), connect: new Host() });
  const fiber = ctx.plugin(plugin, {
    transport: 'gateway', gatewayMode: 'attached', storage: 'memory',
    device: DEVICE, permissionPresets: [READ_ONLY_PRESET, FULL_ACCESS], replicaPath: dir,
  });
  await fiber;
  const service = ctx.get('rovewire') as RovewireConnectionService;
  return { fiber, service };
}

test('remote UI creates, opens, and catches up one session through events_after only', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-three-column-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const core = new ScriptedGateway();
  const { fiber, service } = await boot(core, dir);
  t.after(() => fiber.dispose());
  const ui = service.ui!;

  const created = await ui.createSession({ deviceId: DEVICE.id, workspaceId: 'explicit', presetId: READ_ONLY_PRESET.id });
  assert.equal(created.status, 'ok');
  if (created.status !== 'ok') return;
  assert.equal(created.summary.sessionId, FAKE_SESSION_ID);
  assert.equal(created.view.rows.length, 0);
  assert.equal(created.permission.mode, 'standard');

  const listed = await ui.listSessions();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.title, 'New remote session');

  const beforeOpen = core.calls.length;
  const opened = await ui.openSession(FAKE_SESSION_ID);
  assert.equal(opened.status, 'ok');
  assert.equal(core.calls.length, beforeOpen, 'opening a cached session never touches the Gateway');

  const submitted = await ui.submit(FAKE_SESSION_ID, 'hello');
  assert.equal(submitted.status, 'ok');
  if (submitted.status !== 'ok') return;
  assert.deepEqual(submitted.view.rows.filter((row) => row.kind === 'user').map((row) => row.kind === 'user' ? row.text : ''), ['hello']);
  core.completeTurn(FAKE_DETAIL_REF);
  const synced = await ui.syncSession(FAKE_SESSION_ID);
  assert.equal(synced.status, 'ok');
  if (synced.status !== 'ok') return;
  assert.equal(synced.view.confirmedCursor, 10);
  assert.equal(synced.view.rows.some((row) => row.kind === 'tool' && row.hasDetail), true);
  const afterBatches = core.calls.filter((call) => call.method === 'events_after');
  assert.ok(afterBatches.length >= 2);
  assert.equal(afterBatches[0]?.body.saved_cursor, 0);
  assert.ok(Number(afterBatches.at(-1)?.body.saved_cursor) >= 1, 'later catch-up resumes from the saved cursor');
  assert.equal(core.calls.some((call) => call.method === 'get_session_snapshot'), false, 'no full history resend on catch-up');

  const tool = synced.view.rows.find((row) => row.kind === 'tool');
  assert.ok(tool && tool.kind === 'tool');
  const detail = await ui.detail(FAKE_SESSION_ID, tool.cursor);
  assert.equal(detail.status, 'ok');
});

test('catalog and replica survive a restart and open without Gateway traffic', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const core = new ScriptedGateway();
  const first = await boot(core, dir);
  const ui = first.service.ui!;
  const created = await ui.createSession({ deviceId: DEVICE.id, workspaceId: 'explicit', presetId: READ_ONLY_PRESET.id });
  assert.equal(created.status, 'ok');
  await first.fiber.dispose();

  const second = await boot(core, dir);
  t.after(() => second.fiber.dispose());
  const callsBefore = core.calls.length;
  const listed = await second.service.ui!.listSessions();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.sessionId, FAKE_SESSION_ID);
  const opened = await second.service.ui!.openSession(FAKE_SESSION_ID);
  assert.equal(opened.status, 'ok');
  assert.equal(core.calls.length, callsBefore, 'list/open are local-only');
});

test('settings enforce explicit unrestricted confirmation, directory validation, and persistence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-settings-'));
  const exposed = await mkdtemp(join(tmpdir(), 'rovewire-exposed-'));
  t.after(() => Promise.all([rm(dir, { recursive: true, force: true }), rm(exposed, { recursive: true, force: true })]));
  const core = new ScriptedGateway();
  const first = await boot(core, dir);
  t.after(() => first.fiber.dispose());
  const settings = first.service.uiSettings!;
  assert.equal((await settings.read()).workspaceExposure.mode, 'whitelist');

  const denied = await settings.update({ workspaceExposure: { mode: 'unrestricted', directories: [] } });
  assert.equal(denied.status, 'confirmation_required');
  assert.equal(denied.status === 'confirmation_required' ? denied.warning : '', FULL_ACCESS_WARNING);
  const allowed = await settings.update({ workspaceExposure: { mode: 'unrestricted', directories: [] } }, { confirmed: true });
  assert.equal(allowed.status, 'ok');

  const added = await settings.addDirectory(exposed, 'Exposed fixture');
  assert.equal(added.status, 'ok');
  const entry = added.status === 'ok' ? added.settings.workspaceExposure.directories[0] : undefined;
  assert.ok(entry);
  assert.equal(entry?.directory, exposed);
  const removed = await settings.removeDirectory(entry!.id);
  assert.equal(removed.workspaceExposure.directories.length, 0);

  await first.fiber.dispose();
  const second = await boot(core, dir);
  t.after(() => second.fiber.dispose());
  const reloaded = await second.service.uiSettings!.read();
  assert.equal(reloaded.workspaceExposure.mode, 'unrestricted');
  assert.equal(reloaded.replicaPath, dir);
});

test('permission presets always confirm before Full Access and project the composer mode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-permission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const core = new ScriptedGateway();
  const { fiber, service } = await boot(core, dir);
  t.after(() => fiber.dispose());
  const ui = service.ui!;
  const created = await ui.createSession({ deviceId: DEVICE.id, workspaceId: 'explicit', presetId: READ_ONLY_PRESET.id });
  assert.equal(created.status, 'ok');
  const sessionId = created.status === 'ok' ? created.summary.sessionId : FAKE_SESSION_ID;

  const denied = await ui.setPermission(sessionId, FULL_ACCESS.id);
  assert.equal(denied.status, 'confirmation_required');
  const allowed = await ui.setPermission(sessionId, FULL_ACCESS.id, { confirmed: true });
  assert.equal(allowed.status, 'ok');
  assert.equal(allowed.status === 'ok' ? allowed.permission.mode : '', 'full-access');
  const standard = await ui.setPermission(sessionId, READ_ONLY_PRESET.id);
  assert.equal(standard.status, 'ok');
  assert.equal(standard.status === 'ok' ? standard.permission.mode : '', 'standard');

  const fullCreate = await ui.createSession({ deviceId: DEVICE.id, workspaceId: 'explicit', presetId: FULL_ACCESS.id });
  assert.equal(fullCreate.status, 'confirmation_required');
});
