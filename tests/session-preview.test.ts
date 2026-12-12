import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionPreview } from '../src/session-preview.js';

const baseline = { epoch: 'epoch', revision: '10', active: [
  { message_id: 'm', stream_id: 's', next_index: 2, blocks: [{ id: 'p', type: 'text', text: '' }] },
] };
const frames = ['A', 'B'].map((text, i) => ({ stream_id: 's', message_id: 'm', block_id: 'p',
  kind: 'content.delta', epoch: 'epoch', revision: String(i + 11), index: i + 2, payload: { type: 'text', text } }));
const page = { frames, next: '12', epoch: 'epoch' };

test('live replay, stale baseline, commit before or after deltas and hole repair', () => {
  const view = new SessionPreview();
  view.baseline(baseline);
  assert.throws(() => view.apply({ ...page, frames: frames.slice(1) }));
  view.apply(page);
  view.apply(page);
  view.baseline(baseline);
  assert.equal(view.drafts()[0]?.text, 'AB');
  view.commit('m');
  assert.deepEqual(view.drafts(), []);
  const early = new SessionPreview();
  early.commit('m');
  early.baseline(baseline);
  early.apply(page);
  assert.deepEqual(early.drafts(), []);
  assert.throws(() => early.apply({ ...page, epoch: 'other' }));
});
