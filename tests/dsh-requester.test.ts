import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { DshRequesterUi } from '../src/dsh-requester.js';
import { GatewayError } from '../src/gateway-wire.js';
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


type BrowserAction = (type: string, fields: Record<string, unknown>) => Promise<object>;
type BrowserMutation = (type: string, target: string[], fields: Record<string, unknown>, preferredId?: string) => Promise<object>;

async function browserMutation(path: string, send: BrowserAction): Promise<BrowserMutation> {
  const source = await readFile(path, 'utf8');
  // Expose the shipped bundle's closure for the test, without modifying it.
  const anchor = '    function createRemoteStore(ctx) {';
  assert.equal(source.split(anchor).length, 2);
  let mutation: BrowserMutation | undefined;
  runInNewContext(source.replace(anchor, '    return createDshMutationSender;\n' + anchor), {
    crypto: { randomUUID },
    window: { __ModuleLoader__: { load(module: { factory(require: () => object): (send: BrowserAction) => BrowserMutation }) {
      mutation = module.factory(() => ({}))(send);
    } } },
  });
  assert.ok(mutation);
  return mutation;
}

for (const path of ['client.js', 'scripts/local-lab/client.js']) {
  test(`${path} reuses an unresolved submission ID but not a completed submission ID`, async () => {
    const calls: Record<string, JsonValue>[] = [];
    const accepted = new Set<JsonValue | undefined>();
    const ui = requester(async (request) => {
      calls.push(request);
      assert.equal(request.op, 'submit');
      // Stand-in for a peer with request-ID deduplication; simulate the HTTP
      // reply disappearing after the request was accepted at the peer.
      accepted.add(request.request_id);
      return { accepted: true };
    });
    let drop = true;
    const send = await browserMutation(path, async (type, fields) => {
      const reply = await ui.action({ type, ...fields });
      if (drop) { drop = false; throw new Error('reply lost'); }
      return reply;
    });
    const target = ['pc', 'session-pc'];
    const original = { sessionId: 'session-pc', prompt: 'Send this again intentionally later' };
    const initialId = '01234567-89ab-4cde-8fab-0123456789ab';
    await assert.rejects(send('submit', target, original, initialId), /outcome is unknown/);
    assert.equal(calls.length, 1, 'the client never sends a blind retry');
    await assert.rejects(send('submit', target, { ...original, prompt: 'different' }, randomUUID()), /previous remote request/i);
    await send('submit', target, original, randomUUID());
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(calls[0]?.request_id, '0123456789ab4cde8fab0123456789ab');
    assert.equal(accepted.size, 1);
    await send('submit', target, original, randomUUID());
    assert.equal(accepted.size, 2, 'a distinct submission may intentionally have identical text');
  });
}

test('mutation IDs are rejected before contacting DSH when missing or malformed', async () => {
  let dispatched = false;
  const ui = requester(async () => { dispatched = true; return { accepted: true }; });
  await assert.rejects(ui.action({ type: 'submit', sessionId: 'session-pc', prompt: 'x' }), /stable DSH mutation request ID/);
  await assert.rejects(ui.action({ type: 'submit', sessionId: 'session-pc', prompt: 'x', requestId: 'not-an-id' }), /stable DSH mutation request ID/);
  assert.equal(dispatched, false);
});

test('a later access denial cannot clear an unresolved submission ID, but an admission denial can', async () => {
  const ids: JsonValue[] = [];
  const ui = requester(async (request) => {
    ids.push(request.request_id ?? null);
    if (ids.length === 1) throw new GatewayError('timeout', 'reply lost');
    if (ids.length === 2) throw new GatewayError('revoked', 'access denied');
    if (ids.length === 3) return { accepted: false };
    return { accepted: true };
  });
  const send = await browserMutation('client.js', (type, fields) => ui.action({ type, ...fields }));
  const target = ['pc', 'session-pc'];
  const fields = { sessionId: 'session-pc', prompt: 'retry this' };
  await assert.rejects(send('submit', target, fields, randomUUID()), /outcome is unknown.*reply lost/);
  await assert.rejects(send('submit', target, fields, randomUUID()), /outcome is unknown.*access denied/);
  await assert.rejects(send('submit', target, fields, randomUUID()), /DSH did not accept the instruction/);
  assert.equal(new Set(ids).size, 1);
  await send('submit', target, fields, randomUUID());
  assert.equal(new Set(ids).size, 2);
});
