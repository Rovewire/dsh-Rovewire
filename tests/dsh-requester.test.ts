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

const identity = 'a'.repeat(64);
const address = 'b'.repeat(64);
const scope = identity + '/' + address;

function requester(call: (request: Record<string, JsonValue>) => Promise<JsonValue>) {
  const transport = {
    connect: async () => ({ identity, address }),
    dshSession: async (request: Record<string, JsonValue>, expected?: string) => {
      if (expected !== undefined) assert.equal(expected, scope);
      return call(request);
    },
  } as GatewayTransport;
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
    status: 'ok', summary: state.sessions[0], permission: null, submissionScope: scope,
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
type Sender = {
  pending(): { requestId: string; prompt: string }[];
  submit(prompt: string): Promise<object>;
  retry(id: string): Promise<object>;
};
type Bind = (scope: string | undefined, session: string) => Sender;

function storage() {
  const entries = new Map<string, string>();
  return {
    get length() { return entries.size; },
    key: (i: number) => [...entries.keys()][i] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
  };
}

async function browserMutation(path: string, send: BrowserAction, saved: ReturnType<typeof storage>): Promise<Bind> {
  const source = await readFile(path, 'utf8');
  const anchor = '    function createRemoteStore(ctx) {';
  assert.equal(source.split(anchor).length, 2);
  let bind: Bind | undefined;
  type Factory = (send: BrowserAction, getStorage: () => ReturnType<typeof storage>) => Bind;
  runInNewContext(source.replace(anchor, '    return createDshMutationSender;\n' + anchor), {
    crypto: { randomUUID },
    window: { __ModuleLoader__: { load(module: { factory(require: () => object): Factory }) {
      bind = module.factory(() => ({}))(send, () => saved);
    } } },
  });
  assert.ok(bind);
  return bind;
}

for (const path of ['client.js', 'scripts/local-lab/client.js']) {
  test(`${path} restores an explicit submission across sender reconstruction`, async () => {
    const saved = storage();
    const calls: Record<string, JsonValue>[] = [];
    const accepted = new Set<JsonValue | undefined>();
    const ui = requester(async request => {
      assert.equal(request.op, 'submit');
      assert.equal(saved.length, 1, 'persist the intent before any wire request');
      calls.push(request);
      accepted.add(request.request_id);
      return { accepted: true };
    });
    let drop = true;
    const send: BrowserAction = async (type, fields) => {
      const reply = await ui.action({ type, ...fields });
      if (drop) { drop = false; throw new Error('reply lost'); }
      return reply;
    };
    const original = (await browserMutation(path, send, saved))(scope, 'session-pc');
    const prompt = 'Send this again intentionally later';
    await assert.rejects(original.submit(prompt), /outcome is unknown/);
    const rebuilt = await browserMutation(path, send, saved);
    const session = rebuilt(scope, 'session-pc');
    assert.equal(calls.length, 1, 'recovery never dispatches a request');
    const recovered = session.pending()[0]!;
    assert.equal(recovered.prompt, prompt);
    assert.equal(rebuilt(scope, 'another-session').pending().length, 0);
    assert.equal(rebuilt(identity + '/' + 'c'.repeat(64), 'session-pc').pending().length, 0);
    assert.equal(rebuilt('c'.repeat(64) + '/' + address, 'session-pc').pending().length, 0);
    await session.retry(recovered.requestId);
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(calls[0]?.request_id, recovered.requestId.replaceAll('-', ''));
    assert.equal(accepted.size, 1);
    assert.equal(session.pending().length, 0);
    await session.submit(prompt);
    await session.submit(prompt);
    assert.equal(accepted.size, 3, 'two fresh sends get distinct IDs with identical text');
  });
}

test('mutation IDs are rejected before contacting DSH when missing or malformed', async () => {
  let dispatched = false;
  const ui = requester(async () => { dispatched = true; return { accepted: true }; });
  await assert.rejects(ui.action({ type: 'submit', sessionId: 'session-pc', prompt: 'x' }), /stable DSH mutation request ID/);
  await assert.rejects(ui.action({ type: 'submit', sessionId: 'session-pc', prompt: 'x', requestId: 'not-an-id' }), /stable DSH mutation request ID/);
  assert.equal(dispatched, false);
});

test('only a native admission verdict resolves a saved submission', async () => {
  const ids: JsonValue[] = [];
  const ui = requester(async request => {
    ids.push(request.request_id ?? null);
    if (ids.length === 1) throw new GatewayError('timeout', 'reply lost');
    if (ids.length === 2) throw new GatewayError('revoked', 'access denied');
    if (ids.length === 3) throw new GatewayError('ingress_rejected', 'link refused');
    if (ids.length === 4) return { accepted: false };
    return { accepted: true };
  });
  const saved = storage();
  const bind = await browserMutation('client.js', (type, fields) => ui.action({ type, ...fields }), saved);
  const sender = bind(scope, 'session-pc');
  await assert.rejects(sender.submit('retry this'), /outcome is unknown.*reply lost/);
  const id = sender.pending()[0]!.requestId;
  await assert.rejects(sender.retry(id), /outcome is unknown.*access denied/);
  await assert.rejects(sender.retry(id), /outcome is unknown.*link refused/);
  await assert.rejects(sender.retry(id), /DSH did not accept the instruction/);
  assert.equal(sender.pending().length, 0);
  assert.equal(new Set(ids).size, 1);
  await assert.rejects(sender.retry(id), /no longer pending/);
  await sender.submit('retry this');
  assert.equal(new Set(ids).size, 2);
});

test('the requester refuses to send when the pending record cannot be persisted', async () => {
  const saved = storage();
  saved.setItem = () => { throw new Error('storage unavailable'); };
  let dispatched = false;
  const bind = await browserMutation('client.js', async () => { dispatched = true; return {}; }, saved);
  await assert.rejects(bind(undefined, 'session-pc').submit('hello'), /identify both devices/);
  await assert.rejects(bind(scope, 'session-pc').submit('hello'), /storage unavailable/);
  assert.equal(dispatched, false);
});
