import assert from 'node:assert/strict';
import test from 'node:test';
import { READ_ONLY_PRESET, type RemoteConversationState, type RemotePermissionState, type RemoteSessionSummary, type RemoteUiResult } from '../src/index.js';
import { ThreeColumnModel, type ThreeColumnPorts } from '../src/three-column.js';

const SUMMARY: RemoteSessionSummary = {
  sessionId: 'remote-1', deviceId: 'device', workspaceId: 'workspace', presetId: READ_ONLY_PRESET.id,
  title: 'Remote session', createdAt: 1, updatedAt: 1, confirmedCursor: 0, pending: false,
};
const PERMISSION: RemotePermissionState = {
  currentPresetId: READ_ONLY_PRESET.id, mode: 'standard', label: 'Standard mode',
  presets: [READ_ONLY_PRESET], fullAccessWarning: 'warn', locked: false,
};
const CONVERSATION: RemoteConversationState = {
  summary: SUMMARY,
  view: { confirmedCursor: 0, rows: [], tasks: [] },
  permission: PERMISSION,
  caughtUp: false,
  inserted: 0,
};

function ok<T>(value: T): RemoteUiResult<T> { return { status: 'ok', ...value }; }

function ports(): ThreeColumnPorts & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    expandRightPanel() { calls.push('expand'); },
    focusRightTab() { calls.push('focus-tab'); },
    selectRemoteMainPanel() { calls.push('remote-main'); },
    returnToLocalMainPanel() { calls.push('local-main'); },
    async checkStatus() {
      calls.push('check-status');
      return { gateway: 'ready' as const, pi: 'connected' as const, command: 'gateway-bridge', canStart: false };
    },
    async startGateway() { calls.push('start'); return { gateway: 'ready' as const, pi: 'connected' as const, command: 'gateway-bridge', canStart: false }; },
    async listSessions() { return [SUMMARY]; },
    async createSession() { return ok({ ...CONVERSATION, summary: { ...SUMMARY, title: 'New remote session' } }); },
    async openSession() { return ok(CONVERSATION); },
    async syncSession() { return ok({ ...CONVERSATION, caughtUp: true }); },
    async setPermission(_sessionId: string, presetId: string) {
      return ok({ permission: { ...PERMISSION, currentPresetId: presetId, mode: 'standard' as const } });
    },
  };
}

test('footer entry expands the right column, focuses Rovewire, and gear collapses independently', () => {
  const fake = ports();
  const model = new ThreeColumnModel(fake);
  model.openFromSidebar();
  assert.deepEqual(fake.calls, ['expand', 'focus-tab']);
  assert.equal(model.getSnapshot().rightPanelOpen, true);
  assert.equal(model.getSnapshot().activeRightTab, 'rovewire');
  assert.equal(model.getSnapshot().panel, 'devices');
  model.toggleSettings();
  assert.equal(model.getSnapshot().settingsOpen, true);
  assert.equal(model.getSnapshot().panel, 'devices');
  model.toggleSettings();
  assert.equal(model.getSnapshot().settingsOpen, false);
  model.selectSection('workspaces');
  assert.equal(model.getSnapshot().panel, 'workspaces');
});

test('remote selection moves the middle column and hides only the model seat; local selection restores it', async () => {
  const fake = ports();
  const model = new ThreeColumnModel(fake);
  await model.refresh();
  assert.equal(model.getSnapshot().sessions.length, 1);
  const opened = await model.selectRemote('remote-1', { sync: false });
  assert.equal(opened.status, 'ok');
  assert.equal(model.getSnapshot().mode, 'remote');
  assert.equal(model.getSnapshot().remoteBadgeVisible, true);
  assert.equal(model.getSnapshot().composer.modelSelectorVisible, false);
  assert.equal(model.getSnapshot().composer.modelLoadingVisible, false);
  assert.equal(model.getSnapshot().composer.permissionSlotVisible, true);
  assert.equal(fake.calls.includes('remote-main'), true);
  model.localSessionSelected();
  assert.equal(model.getSnapshot().mode, 'local');
  assert.equal(model.getSnapshot().remoteBadgeVisible, false);
  assert.equal(model.getSnapshot().composer.modelSelectorVisible, true);
  assert.equal(model.getSnapshot().composer.modelLoadingVisible, true);
  assert.equal(fake.calls.includes('local-main'), true);
});

test('new remote session opens an empty replica transcript and permission state follows remote kernel', async () => {
  const fake = ports();
  const model = new ThreeColumnModel(fake);
  const created = await model.create({ deviceId: 'device', workspaceId: 'workspace', presetId: READ_ONLY_PRESET.id });
  assert.equal(created.status, 'ok');
  assert.equal(model.getSnapshot().activeSessionId, 'remote-1');
  assert.equal(model.getSnapshot().mode, 'remote');
  assert.equal(model.getSnapshot().composer.permissionMode, 'standard');
  const changed = await model.setPermission('read-only');
  assert.equal(changed.status, 'ok');
  assert.equal(model.getSnapshot().composer.permissionMode, 'standard');
});

test('a new local draft supersedes either remote selection before a panel exists', async () => {
  for (const op of ['create', 'open']) {
    const fake = ports();
    const model = new ThreeColumnModel(fake);
    const pending = op === 'create' ? model.create({}) : model.selectRemote('remote-1');
    model.localSessionSelected();
    await pending;
    assert.equal(model.getSnapshot().mode, 'local');
    assert.equal(model.getSnapshot().activeSessionId, undefined);
    assert.ok(!fake.calls.includes('remote-main'));
  }
});

test('a retired sync cannot restore the session or permissions after a local switch', async () => {
  const fake = ports();
  let model: ThreeColumnModel;
  model = new ThreeColumnModel({
    ...fake,
    async syncSession(id) {
      model.localSessionSelected();
      return fake.syncSession(id);
    },
  });
  await model.selectRemote('remote-1');
  assert.equal(model.getSnapshot().activeSessionId, undefined);
  assert.equal(model.getSnapshot().permission, undefined);
});

test('a late permission response cannot change a local draft', async () => {
  const model = new ThreeColumnModel(ports());
  await model.selectRemote('remote-1');
  const change = model.setPermission('previous-only');
  model.localSessionSelected();
  await change;
  assert.equal(model.getSnapshot().permission, undefined);
});
