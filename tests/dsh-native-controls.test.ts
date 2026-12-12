import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inject } from '../src/dsh-host.js';
import { DshInteractions } from '../src/dsh-interactions.js';
import { control, controlState, type Services } from '../src/dsh-controls.js';
import type { LocalExchange } from '../src/session-exchange.js';

test('installed DSH Session persists a plan and produces an independent full-head fork seed', {
  skip: !process.env.ROVEWIRE_TEST_DSH_CONTROLLER,
}, async () => {
  const base = process.env.ROVEWIRE_TEST_DSH_CONTROLLER!;
  const { Session, buildForkSeed } = await import(pathToFileURL(join(base, '../../../dsh-session/lib/types/index.js')).href);
  const source = Session.create('source');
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
        const seed = buildForkSeed(source.snapshotEvents(), source.seq - 1);
        child = Session.create('child', seed, { ...source.header, id: 'child', isSeeded: true }, source.seq);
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
  assert.deepEqual(source.snapshotEvents(), original);
  assert.equal(child.snapshotEvents()[original.length].type, 'session/end-seed');
});

test('installed Cordis resolves executor dependencies and routes a live approval through the waterfall', {
  skip: !process.env.ROVEWIRE_TEST_DSH_CONTROLLER,
}, async () => {
  const base = process.env.ROVEWIRE_TEST_DSH_CONTROLLER!;
  const { Context, Inject } = await import(pathToFileURL(join(base, '../../../cordis/lib/index.js')).href);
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
  } finally { off(); dialogs.close(); }
});
