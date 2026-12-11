/**
 * Host-session panel action bridge tests.
 *
 * These cover the layer between the browser panel and `HostSessionRequester`:
 * the panel must send a profile the Core/host gate actually accepts, and a
 * workspace without the create grant must fail without creating anything.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewayTransport } from '../src/gateway-transport.js';
import { HostSessionRequester } from '../src/host-session.js';
import { HostSessionRequesterUi } from '../src/host-session-ui.js';
import { MemoryReplicaStore, SessionReplica } from '../src/session-replica.js';
import type { RemoteUiSettingsController } from '../src/remote-ui.js';
import { ScriptedHostGateway } from './support/scripted-host-gateway.js';

function harness(gateway: ScriptedHostGateway) {
  const transport = new GatewayTransport({
    attach: { ...gateway.attach(), identity: 'a'.repeat(64), address: 'b'.repeat(64) },
    hostSessions: true,
    connectTimeoutMs: 3000,
    requestTimeoutMs: 3000,
  });
  const replica = new SessionReplica({ store: new MemoryReplicaStore(), transport });
  const requester = new HostSessionRequester(transport, replica, { enabled: true });
  const settings = {
    async read() {
      return {
        gatewayMode: 'owned',
        model: 'deepseek',
        defaultPresetId: 'read-only',
        workspaceExposure: { mode: 'whitelist', directories: [] },
      };
    },
  } as unknown as RemoteUiSettingsController;
  return { ui: new HostSessionRequesterUi(requester, settings), transport };
}

test('panel create sends a host profile the Core gate accepts', async () => {
  const gateway = new ScriptedHostGateway();
  const { ui, transport } = harness(gateway);
  try {
    const state = await ui.state() as Record<string, unknown>;
    assert.equal(state.hostSessions, true);

    const created = await ui.action({
      type: 'create',
      selection: { workspaceId: 'pi-workspace' },
    }) as Record<string, unknown>;
    assert.equal(created.status, 'ok', String(created.message ?? ''));
    assert.equal(typeof created.summary, 'object');
    const view = created.view as Record<string, unknown>;
    assert.equal(view.kind, 'host');
  } finally {
    await transport.close();
  }
});

test('panel create in a workspace without the create grant creates nothing', async () => {
  const gateway = new ScriptedHostGateway();
  const { ui, transport } = harness(gateway);
  try {
    await ui.state();
    const denied = await ui.action({
      type: 'create',
      selection: { workspaceId: 'pi-continue-only' },
    }) as Record<string, unknown>;
    assert.equal(denied.status, 'error');
    assert.equal(denied.code, 'grant_denied');
  } finally {
    await transport.close();
  }
});

test('panel lists each Pi identity once while keeping distinct sessions with the same title', async () => {
  const gateway = new ScriptedHostGateway();
  for (const nativeSessionId of ['pi-one', 'pi-two']) {
    gateway.seed({ nativeSessionId, workspaceId: 'pi-workspace', title: 'Same title', history: [] });
  }
  const { ui, transport } = harness(gateway);
  const catalog = transport.hostCatalog.bind(transport);
  transport.hostCatalog = async (...args) => {
    const result = await catalog(...args);
    return { ...result, sessions: [...result.sessions, result.sessions[0]!] };
  };
  try {
    const { sessions } = await ui.state() as { sessions: { sessionId: string; messageCount: number }[] };
    assert.equal(sessions.length, 2);
    assert.equal(new Set(sessions.map((session) => session.sessionId)).size, 2);
    assert.deepEqual(sessions.map((session) => session.messageCount), [0, 0]);
  } finally {
    await transport.close();
  }
});

test('panel preserves the unknown submission outcome and keeps the conversation open', async () => {
  const gateway = new ScriptedHostGateway();
  const { ui, transport } = harness(gateway);
  try {
    await ui.state();
    const created = await ui.action({ type: 'create', selection: { workspaceId: 'pi-workspace' } }) as {
      summary: { sessionId: string };
      submissionScope: string;
    };
    const sessionId = created.summary.sessionId;
    gateway.failNextSubmit('outcome_unknown');
    const result = await ui.action({
      type: 'submit', sessionId, prompt: 'A lost receipt',
      requestId: 'original-submission', submissionScope: created.submissionScope,
    }) as Record<string, unknown>;
    assert.equal(result.status, 'error');
    assert.equal(result.code, 'outcome_unknown');
    assert.equal(result.settled, false);
    const synced = await ui.action({ type: 'sync', sessionId }) as Record<string, unknown>;
    assert.equal(synced.status, 'ok');
  } finally {
    await transport.close();
  }
});
