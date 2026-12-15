import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { repositoryRoot } from './support/paths.js';

const bundle = await readFile(join(repositoryRoot(), 'client.js'), 'utf8');
const bindingFactory = bundle.slice(bundle.indexOf('    function createBinding('), bundle.indexOf('    function unsupported('));
const notice = bundle.slice(bundle.indexOf('    function matchingDraftRevision('), bundle.indexOf('    function RemoteConversation('));

function requester() {
  const pending = new Map<string, string>();
  const state = { draft: 'hello', draftRev: 1, phase: 'plain', attachmentIds: [] as string[], occurrences: [] as string[] };
  const input = {
    state: { getSnapshot: () => state },
    draftSnapshot: { text: 'hello', references: [], quotes: [] as string[] },
    setDraft(text: string) { state.draft = text; state.draftRev++; },
  };
  const ctx = { get: (name: string) => name === 'conversation' && { input: { for: () => input } } };
  const sender = {
    pending: () => [...pending].map(([requestId, prompt]) => ({ requestId, prompt })),
    async submit(prompt: string, id = 'request-' + ++request) {
      pending.set(id, prompt);
      throw new Error('missing receipt for ' + prompt);
    },
    async retry(id: string) {
      assert.ok(pending.delete(id));
      return { status: 'ok', admission: 'accepted' };
    },
  };
  let request = 0;
  const create = runInNewContext(bindingFactory + '\ncreateBinding', {
    createScope: () => ({ ctx }),
    createSnapshotStore: (value: unknown) => ({
      getSnapshot: () => value, set: (next: unknown) => { value = next; },
    }),
    MutableSessionEventSource: class {},
    sessionBindingAdapter: { register: () => () => {} },
    crypto: { randomUUID: () => 'request-' + ++request },
    setTimeout: () => 1, clearTimeout() {}, piFileStagers: new Map(), unsupported() {},
  });
  const binding = create(ctx, { sessionId: 'pc' }, { kind: 'dsh' }, null, () => {}, sender);
  function retryButton() {
    const render = runInNewContext(notice + '\nDraftRetryButton', {
      document: { documentElement: { lang: 'en' } },
      h: (_tag: string, props: object, label: string) => ({ ...props, label }),
      useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    });
    return render({ input, binding, entry: sender.pending()[0] });
  }
  return { binding, pending, state, input, sender, retryButton };
}

test('a confirmed DSH retry dismisses only the matching receipt error', async () => {
  const { binding, pending } = requester();
  await assert.rejects(binding.submit('one'), /missing receipt/);
  await assert.rejects(binding.submit('two'), /missing receipt/);
  assert.deepEqual([...pending.keys()], ['request-1', 'request-2']);
  await binding.retrySubmission('request-1');
  assert.equal(binding.session.getSnapshot().remoteSubmissionError, 'missing receipt for two');
  await binding.retrySubmission('request-2');
  assert.equal(binding.session.getSnapshot().remoteSubmissionError, null);
  assert.equal(pending.size, 0);
});

test('an explicit retry consumes the matching plain draft after acceptance', async () => {
  const { binding, pending, state, retryButton } = requester();
  const { requestId } = binding.session.beginSubmission({});
  await binding.session.prompt([{ type: 'text', text: 'hello' }], undefined, undefined, requestId);
  assert.equal(pending.get(requestId), 'hello');
  const retry = retryButton();
  assert.equal(retry.label, 'Retry this draft');
  const completion = retry.onClick();
  assert.equal(state.draft, 'hello');
  await completion;
  assert.equal(state.draft, '');
  assert.equal(binding.session.getSnapshot().remoteSubmissionError, null);
});

test('restored requests preserve edited, replaced or decorated drafts', async () => {
  for (const change of ['different', 'same text edit', 'attachment', 'reference', 'quote', 'busy', 'released']) {
    const { binding, pending, state, input, retryButton } = requester();
    pending.set('restored', 'hello');
    if (change === 'different') input.setDraft('later');
    if (change === 'attachment') state.attachmentIds.push('file');
    if (change === 'reference') state.occurrences.push('ref');
    if (change === 'quote') input.draftSnapshot.quotes.push('quote');
    if (change === 'busy') state.phase = 'sending';
    const completion = retryButton().onClick();
    if (change === 'same text edit') input.setDraft('hello');
    if (change === 'released') binding.release();
    await completion;
    assert.equal(state.draft, change === 'different' ? 'later' : 'hello', change);
  }
});

test('a retry failure keeps the draft and the saved request', async () => {
  const { pending, sender, state, binding, retryButton } = requester();
  pending.set('restored', 'hello');
  sender.retry = async () => { throw new Error('disconnected'); };
  await retryButton().onClick();
  assert.equal(binding.session.getSnapshot().dshRetryError, 'disconnected');
  assert.equal(pending.get('restored'), 'hello');
  assert.equal(state.draft, 'hello');
});
