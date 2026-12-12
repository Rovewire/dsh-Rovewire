import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { inject } from '../src/dsh-host.js';
import { DshInteractions } from '../src/dsh-interactions.js';
import { control, controlState, type Services } from '../src/dsh-controls.js';
import type { LocalExchange } from '../src/session-exchange.js';

function installedPackage(name: string) {
  const controller = createRequire(join(process.env.ROVEWIRE_TEST_DSH_CONTROLLER!, 'index.js'));
  return import(pathToFileURL(controller.resolve('@deepseek-ai/' + name)).href);
}

async function forkFixture(t: TestContext) {
  const session = await installedPackage('dsh-session');
  if (typeof session.Session?.create === 'function') {
    const source = session.Session.create('source');
    return {
      source,
      async fork(at: number) {
        const seed = session.buildForkSeed(source.snapshotEvents(), at);
        return session.Session.create('child', seed, { ...source.header, id: 'child', isSeeded: true }, at + 1);
      },
    };
  }

  // DSH 0.3 separates the event log from the live Session. Use the host's
  // fork operation so it owns the inherited prefix and seed marker.
  const { Context } = await installedPackage('cordis');
  const { Session } = await installedPackage('dsh-session-store');
  const { PersistedSessionDataService } = await installedPackage('dsh-session-data-persisted');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(PersistedSessionDataService);
  const data = await ctx.get('sessionData').create('source');
  t.after(() => data.close());
  return {
    source: Session.fromData(data, { mode: 'create' }),
    async fork(at: number) {
      const child = await data.fork('child', { at });
      t.after(() => child.close());
      return Session.fromData(child, { mode: 'create' });
    },
  };
}

test('installed DSH Session persists a plan and produces an independent full-head fork seed', {
  skip: !process.env.ROVEWIRE_TEST_DSH_CONTROLLER,
}, async t => {
  const { source, fork } = await forkFixture(t);
  source.append('turn/start', { turn: 1 });
  const ac = new AbortController();
  const x: LocalExchange = { method: 'host_exchange', revision: 2, request_id: 'request', op: 'state.read',
    body: { control_grants: ['plan.update', 'session.clone'] },
    target: { binding_id: 'binding', session_id: 'source', workspace_id: 'workspace' } };
  const agent = { session: source, status: 'running' };
  let child: typeof source;
  const host: Services = {
    agents: { get: id => id === 'source' ? agent : undefined },
    sessionController: {
      prompt: async () => assert.fail('unexpected prompt'),
      fork: async input => {
        assert.deepEqual(input, { sessionId: 'source', atSeq: source.seq - 1, allowMigration: false });
        child = await fork(input.atSeq);
        return { sessionId: child.id };
      },
    },
  };
  const state = () => controlState(host, x, source.snapshotEvents(), ac.signal);
  const run = (op: string, body: Record<string, unknown>) =>
    control(host, { ...x, op, body }, source.snapshotEvents(), ac.signal, ac.signal, 'req');
  const { plan, head } = await state();
  const change = { revision: plan!.revision, plan: { plan_id: plan!.plan_id, items: [{ text: 'Check', state: 'pending' }] } };
  await run('plan.update', change);
  assert.deepEqual((await state()).plan!.items, change.plan.items);
  await assert.rejects(run('plan.update', change), /stale_revision/);
  await assert.rejects(run('session.clone', { anchor: head }), /stale_revision/);
  const original = source.snapshotEvents();
  await run('session.clone', { anchor: (await state()).head });
  assert.equal(child.inheritedEventCount, original.length);
  assert.deepEqual(child.snapshotEvents().slice(0, original.length), original);
  assert.equal(child.snapshotEvents()[original.length].type, 'session/end-seed');
  child.append('todo/write', { todos: [] });
  assert.deepEqual(source.snapshotEvents(), original);
});

test('installed Cordis resolves executor dependencies and routes a live approval through the waterfall', {
  skip: !process.env.ROVEWIRE_TEST_DSH_CONTROLLER,
}, async () => {
  const { Context, Inject } = await installedPackage('cordis');
  assert.deepEqual(Object.keys(Inject.resolve(inject)).sort(), ['sessionController','sessionQuery','workspaceRegistry']);
  const ctx = new Context();
  const agent = { session: { id: 'source' } };
  const dialogs = new DshInteractions(id => id === 'source' ? agent : undefined);
  const x: LocalExchange = { method: 'host_exchange', revision: 2, request_id: 'request', op: 'state.read',
    body: {}, target: { binding_id: 'binding', session_id: 'source', workspace_id: 'workspace' } };
  const off = ctx.on('approval/request', dialogs.listen('approval'));
  const ask = () => ctx.waterfall('approval/request', { agent, toolName: 'test' }, async () => 'native');
  try {
    assert.equal(await ask(), 'native');
    dialogs.read('peer', x);
    const response = ask();
    const item = dialogs.read('peer', x)[0]!;
    dialogs.respond('peer', { ...x, op: 'interaction.respond', body: {
      interaction_id: item.interaction_id, revision: item.revision, decision: 'reject',
    } });
    assert.equal(await response, 'rejected');
  } finally { off(); dialogs.close(); await ctx.fiber.dispose(); }
});
