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

async function startHost(events: FixtureEvent[]) {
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
    sessionQuery: { observeSession: async () => ({ header: {}, events, [Symbol.dispose]() {} }) },
    sessionController: {
      observeEvent: async function* () { yield { type: 'ready' }; },
      state: async () => ({ running: false }),
    },
    logger: () => ({ warn() {} }),
  } as unknown as Context;
  try { await apply(ctx, { tokenFile, port }); }
  catch (error) { cleanup?.(); await rm(dir, { recursive: true, force: true }); throw error; }
  return {
    async read(after?: number): Promise<ReadResult> {
      const frame = Buffer.from(JSON.stringify({ token, peer: 'b'.repeat(64),
        request: { op: 'read', session_id: 'test', after } }));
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
