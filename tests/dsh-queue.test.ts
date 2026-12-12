import assert from 'node:assert/strict';
import test from 'node:test';
import { readQueue, updateQueue, type QueueController } from '../src/dsh-queue.js';
import type { LocalExchange, Row } from '../src/session-exchange.js';

const signal = new AbortController().signal;
const pending = { id: 'local-id', rpcId: 'private-request', placement: 'queued', content: [{ type: 'text', text: 'before' }] };
const sample = { running: true, queue: [pending] };
const view = readQueue('binding', sample);
const x: LocalExchange = {
  method: 'host_exchange', revision: 2, request_id: 'a', op: 'queue.update',
  target: { session_id: 'session', workspace_id: 'ws', binding_id: 'binding' },
  if_match: { head: view.queue_proof, entity_revision: '2' },
  body: { action: 'remove', item_id: (view.queue as Row[])[0]!.queue_id }
};

test('queue scopes aliases, distinguishes offline from empty, and never forwards hidden content', () => {
  assert.notDeepEqual(readQueue('other', sample), view);
  assert.deepEqual(readQueue('binding', { running: false, queue: null }), { queue: null });
  const hidden = readQueue('binding', { running: true, queue: [
    { ...pending, rpcId: undefined }, { ...pending, placement: 'context' },
    { ...pending, content: [{ type: 'image', data: 'private' }] }
  ] });
  assert.deepEqual(hidden.queue, []);
  assert.doesNotMatch(JSON.stringify(view), /local-id|private-request/);
  assert.throws(() => readQueue('binding', { running: true, queue: [pending, pending] }), /adaptation_incomplete/);
});

test('the last local precondition detects edits and protects against concurrent mutations', async () => {
  let writes = 0;
  const controller: QueueController = {
    state: async () => ({ running: true, queue: [{ ...pending, content: [{ type: 'text', text: 'changed' }] }] }),
    updateQueue: async () => { writes++; return { accepted: true }; }
  };
  await assert.rejects(updateQueue(controller, x, signal), /stale_revision/);
  assert.equal(writes, 0);
  controller.state = async () => sample;
  const results = await Promise.allSettled([updateQueue(controller, x, signal), updateQueue(controller, x, signal)]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
  assert.equal(writes, 1);
  controller.updateQueue = async () => { throw { code: 'session/queue-item-not-found' }; };
  await assert.rejects(updateQueue(controller, x, signal), /stale_revision/);
  controller.updateQueue = async () => { throw new Error('after effect'); };
  await assert.rejects(updateQueue(controller, x, signal), /outcome_unknown/);
});
