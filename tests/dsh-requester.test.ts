import assert from 'node:assert/strict';
import test from 'node:test';
import { DshRequesterUi } from '../src/dsh-requester.js';
import type { GatewayTransport } from '../src/gateway-transport.js';
import type { RemoteUiSettingsController } from '../src/remote-ui.js';
import type { JsonValue } from '../src/json.js';

function requester(call: (request: Record<string, JsonValue>) => Promise<JsonValue>) {
  const transport = { dshSession: call } as GatewayTransport;
  const settings = { read: async () => ({}) } as RemoteUiSettingsController;
  return new DshRequesterUi(transport, undefined, settings);
}

test('a disclosed DSH session is opened through the Gateway without a creation grant', async () => {
  const calls: Record<string, JsonValue>[] = [];
  const ui = requester(async (request) => {
    calls.push(request);
    if (request.op === 'catalog') {
      return { workspaces: [{ id: 'pc-workspace', path: '/pc/workspace', can_create: false }],
        sessions: [{ id: 'session-pc', workspace_id: 'pc-workspace', title: 'PC history' }] };
    }
    return { events: [{ seq: 0, type: 'user/message', data: 'P2 retained history' }], cursor: 0, more: false, running: false };
  });
  const state = await ui.state();
  assert.equal(state.device.workspaces[0]?.canCreate, false);
  assert.equal(state.sessions[0]?.title, 'PC history');
  assert.deepEqual(await ui.action({ type: 'open', sessionId: 'session-pc' }), {
    status: 'ok', summary: state.sessions[0], permission: null,
    view: { kind: 'dsh', events: [{ seq: 0, type: 'user/message', data: 'P2 retained history' }], cursor: 0, running: false, more: false },
  });
  assert.deepEqual(calls.at(-1), { op: 'read', session_id: 'session-pc' });
  await assert.rejects(ui.action({ type: 'add-directory', directory: '/pc/new' }), /unavailable/);
  assert.equal(calls.length, 3);
});

test('the requester rejects gaps and cannot recover a catalog from local records', async () => {
  const ui = requester(async () => ({ events: [{ seq: 2, type: 'user/message' }], cursor: 2, more: false, running: false }));
  await assert.rejects(ui.action({ type: 'sync', sessionId: 'session-pc', after: 0 }), /invalid event sequence/);
  await assert.rejects(ui.state(), /Expected a DSH array/);
});
