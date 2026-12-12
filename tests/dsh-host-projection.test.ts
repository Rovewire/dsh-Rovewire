import { projectDsh } from '../src/dsh-exchange.js';
import { deepStrictEqual, equal, match, doesNotMatch } from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/dsh-host.js';

const token = 'a'.repeat(64);
type FixtureEvent = { seq: number; time?: number; type: string; data: unknown };
type WireEvent = { seq: number; type: string; data: unknown };
type ReadResult = { status: 'ok'; body: { events: WireEvent[]; cursor: number; more: boolean; running: boolean } }
  | { status: 'error'; body: { code: string } };

function user(seq: number): FixtureEvent {
  return { seq, time: 123, type: 'user/message', data: {
    id: 'user-' + seq, role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'question ' + seq, extra: 'private-property' }],
    extra: 'private-property',
  } };
}

function assistant(seq: number): FixtureEvent {
  return { seq, type: 'assistant/message', data: {
    turn: 1, step: 1, stream: [{ text: 'private-stream' }], message: {
      id: 'assistant-' + seq, role: 'assistant', source: { kind: 'model', provider: 'private-provider', token: 'private-token' },
      content: [{ type: 'reasoning', text: 'private-reasoning' }, { type: 'text', text: 'answer' },
        { type: 'tool-call', id: 'call-1', name: 'shell', arguments: 'private-arguments' }],
    },
  } };
}

function hidden(seq: number, type = 'context.injected'): FixtureEvent {
  return { seq, type, data: { context: 'private-context' } };
}

function internalUser(seq: number, kind: string): FixtureEvent {
  return { seq, type: 'user/message', data: {
    id: 'internal-' + seq, role: 'user', source: { kind },
    content: [{ type: 'text', text: 'private-' + kind }],
  } };
}

async function startHost(events: FixtureEvent[], prompts: object[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-host-test-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const address = reserve.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const { port } = address;
  await new Promise<void>((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
  let cleanup: (() => void) | undefined;
  const ctx = {
    fiber: { effect: (start: () => () => void) => { cleanup = start(); } },
    workspaceRegistry: { list: () => [{ id: 'ws', path: 'workspace', sessionIds: ['test'] }], get: () => ({ id: 'ws', path: 'workspace', sessionIds: ['test'] }) },
    sessionQuery: { observeSession: async () => ({ header: {}, events, [Symbol.dispose]() {} }) },
    sessionController: {
      observeEvent: async function* () { yield { type: 'ready' }; },
      state: async () => ({ running: false }),
      prompt: async (payload: object) => { prompts.push(payload); return { accepted: true }; },
      wait: async () => ({ reason: 'input-required', state: { running: true, pendingInput: ['question'] } }),
    },
    logger: () => ({ warn() {} }),
  } as unknown as Context;
  try { await apply(ctx, { tokenFile, port }); }
  catch (error) { cleanup?.(); await rm(dir, { recursive: true, force: true }); throw error; }
  return {
    async read(after?: number, request?: object): Promise<ReadResult> {
      const frame = Buffer.from(JSON.stringify({ token, peer: 'b'.repeat(64),
        request: request ?? { op: 'read', session_id: 'test', after } }));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(frame.length);
      const socket = connect({ port, host: '127.0.0.1' });
      socket.end(Buffer.concat([length, frame]));
      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(chunk as Buffer);
      const reply = Buffer.concat(chunks);
      equal(reply.readUInt32BE(), reply.length - 4);
      return JSON.parse(reply.subarray(4).toString()) as ReadResult;
    },
    async close() { cleanup?.(); await rm(dir, { recursive: true, force: true }); },
  };
}

test('the authenticated DSH host sends only explicitly projected presentation fields', async t => {
  const events: FixtureEvent[] = [hidden(0), user(1), hidden(2, 'unknown/private'), assistant(3), {
    seq: 4, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'shell', arguments: 'private-command' },
  }, {
    seq: 5, type: 'tool/result', data: { turn: 1, step: 1, message: {
      id: 'result-1', toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'private-tool-output' }],
    } },
  }, hidden(6, 'approval/request'), internalUser(7, 'runtime-context'),
  internalUser(8, 'skill-catalog'), internalUser(9, 'time-context'), internalUser(10, 'future-source'),
  { seq: 11, type: 'user/message', data: { ...user(11).data as object, source: undefined } }];
  const original = structuredClone(events);
  const host = await startHost(events);
  t.after(host.close);
  const result = await host.read();
  equal(result.status, 'ok');
  if (result.status !== 'ok') return;
  const { events: projected, cursor, more } = result.body;
  deepStrictEqual(projected.map(x => [x.seq, x.type]), [[0, 'user/message'], [1, 'assistant/message'], [2, 'tool/call'], [3, 'tool/result']]);
  equal(cursor, 3);
  equal(more, false);
  const wire = JSON.stringify(result);
  match(wire, /question 1/);
  match(wire, /answer/);
  doesNotMatch(wire, /private-|context.injected|unknown\/private/);
  deepStrictEqual(events, original);
  deepStrictEqual(await host.read(3), { status: 'ok', body: { events: [], cursor: 3, more: false, running: false } });
});

test('the projected DSH cursor stays contiguous across multiple pages and an all-private log', async t => {
  const events = [hidden(0), hidden(1)];
  const host = await startHost(events);
  t.after(host.close);
  deepStrictEqual(await host.read(), { status: 'ok', body: { events: [], cursor: -1, more: false, running: false } });
  for (let i = 0; i < 129; i++) events.push(user(i * 2 + 2), hidden(i * 2 + 3));
  const one = await host.read();
  if (one.status !== 'ok') throw new Error(one.body.code);
  deepStrictEqual(one.body.events.map(x => x.seq), Array.from({ length: 128 }, (_, i) => i));
  equal(one.body.cursor, 127);
  equal(one.body.more, true);
  const two = await host.read(127);
  if (two.status !== 'ok') throw new Error(two.body.code);
  deepStrictEqual(two.body.events.map(x => x.seq), [128]);
  equal(two.body.cursor, 128);
  equal(two.body.more, false);
  deepStrictEqual(await host.read(128), { status: 'ok', body: { events: [], cursor: 128, more: false, running: false } });
  events.push(internalUser(260, 'time-context'), hidden(261, 'approval/request'), user(262), assistant(263));
  const live = await host.read(128);
  if (live.status !== 'ok') throw new Error(live.body.code);
  deepStrictEqual(live.body.events.map(x => [x.seq, x.type]), [[129, 'user/message'], [130, 'assistant/message']]);
  equal(live.body.cursor, 130);
  equal(live.body.more, false);
  doesNotMatch(JSON.stringify(live), /private-time-context|approval\/request/);
});

test('R2 authenticated history isolates private sources and preserves pure media', async t => {
  const image = { ...user(4).data as object, content: [{ type: 'image', data: 'private-bytes' }] };
  const host = await startHost([user(0), hidden(1), internalUser(2, 'runtime-context'), assistant(3),
    { type: 'user/message', seq: 4, data: image }]);
  t.after(host.close);
  const pull = async (after: string) => (await host.read(undefined, { op: 'host_exchange', exchange: {
    method: 'host_exchange', revision: 2, request_id: '8cc5afc1-2244-4fe8-b33f-200eb4071da1',
    op: 'sync.pull', target: { workspace_id: 'ws', session_id: 'test', binding_id: 'bound' }, body: { after, limit: 2 }
  } })) as unknown as { body: { result: { records: WireEvent[]; next: string; has_more: boolean } } };
  const first = (await pull('0')).body.result;
  equal(first.records.length, 2);
  equal(first.has_more, true);
  const second = (await pull(first.next)).body.result;
  equal(second.has_more, true);
  const third = (await pull(second.next)).body.result;
  equal(third.has_more, false);
  const wire = JSON.stringify([...first.records, ...second.records, ...third.records]);
  match(wire, /resource.changed/);
  match(wire, /gap.recorded/);
  doesNotMatch(wire, /private-|runtime-context/);
  equal((await pull(third.next)).body.result.records.length, 0);
});

test('R2 DSH keeps interleaved media, deduplicates prompts and returns passive wait reasons', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  const call = (op: string, body: object) => host.read(undefined, { op: 'host_exchange', exchange: {
    method: 'host_exchange', revision: 2, request_id: 'c10d87c0-dd80-4336-a691-4049c23e419e',
    op, target: { workspace_id: 'ws', session_id: 'test', binding_id: 'bound' }, body,
  } });
  const content = [{ type: 'text', text: 'before' },
    { type: 'image', media_type: 'image/png', data: 'eA==' }, { type: 'text', text: 'after' }];
  for (let n = 0; n < 2; n++) {
    const result = await call('message.submit', { client_message_id: 'echo', mode: 'queue', content, client_time_zone: 'UTC' });
    equal(result.status, 'ok');
    match(JSON.stringify(result), /queued/);
  }
  equal(prompts.length, 1);
  deepStrictEqual((prompts[0] as { content: object[] }).content, [
    content[0], { type: 'image', mediaType: 'image/png', data: 'eA==' }, content[2],
  ]);
  match(JSON.stringify(await call('state.wait', { timeout_ms: 15 })), /input_required/);
});

test('R2 DSH links nested tools and exposes only historical approval state', () => {
  const event = (seq: number, type: string, data: object) => projectDsh('binding', { seq, type, data });
  const call = { rootCallId: 'root', parentCallId: 'parent', subCallId: 'child', name: 'echo' };
  const start = event(1, 'tool/ptc-dispatch-start', { ...call, arguments: 'private' });
  const result = event(2, 'tool/ptc-dispatch', { ...call, isError: true, content: 'private' });
  equal(start[0]!.entity_id, (result[0]!.payload as Record<string, unknown>).call_id);
  const asked = event(3, 'approval/asked', { id: 'private-id', reason: 'private', callId: 'child' });
  const decided = event(4, 'approval/decided', { id: 'private-id', outcome: 'private' });
  equal(asked[0]!.entity_id, decided[0]!.entity_id);
  const raw = JSON.stringify([start, result, asked, decided,
    event(5, 'compaction/summary', { compactionId: 'private', summary: 'private', rawOutput: 'private',
      shadowedTokenCount: 12, usage: { inputTokens: 0 } }),
    event(6, 'request/context', { contextWindow: 4096, systemPromptUpdate: 'private' }),
    event(7, 'job/settled', { jobId: 'private', status: 'done', detail: 'private' }),
    event(8, 'llm/retry', { retryId: 'private', retry: 1, delayMs: 0, failure: 'private' })]);
  doesNotMatch(raw, /private/);
  match(raw, /"actionable":false/);
  match(raw, /"delay_ms":"0"/);
  match(raw, /"input":"0"/);
  match(raw, /"context_window":"4096"/);
  match(raw, /"shadowed_tokens":"12"/);
});

test('DSH plain text deduplicates in either route order and separates steering', async t => {
  const prompts: object[] = [];
  const host = await startHost([], prompts);
  t.after(host.close);
  for (const [order, request_id] of ['aa112233-4455-4677-8899-aabbccddeeff', 'bb112233-4455-4677-8899-aabbccddeeff'].entries()) {
    const legacy = () => host.read(undefined, {
      op: 'submit', request_id: request_id.replaceAll('-', ''), session_id: 'test', prompt: 'same'
    });
    const exchange = (mode = 'queue') => host.read(undefined, { op: 'host_exchange', exchange: {
      method: 'host_exchange', revision: 2, request_id, op: 'message.submit',
      target: { workspace_id: 'ws', session_id: 'test', binding_id: 'bound' },
      body: { mode, client_message_id: 'echo', content: [{ id: 't', type: 'text', text: 'same' }] }
    } });
    equal((await (order ? exchange() : legacy())).status, 'ok');
    equal((await (order ? legacy() : exchange())).status, 'ok');
    match(JSON.stringify(await exchange('steer')), /conflict/);
    equal(prompts.length, order + 1);
  }
});
