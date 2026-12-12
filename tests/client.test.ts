/**
 * Client semantics against a scripted transport.
 *
 * The transport is replaced by an in-memory script so the local bookkeeping
 * rules — write-ahead bindings, cursor persistence, cancel intent, artifact
 * checkpoints — can be asserted exactly, including what the store looked like
 * at the moment the peer was asked.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ClientError,
  DEFAULT_CAPABILITIES,
  DefaultPeerClient,
  sha256Hex,
} from '../src/client.js';
import { formatLookupOutput } from '../src/receipts.js';
import { FileRequestStore, MemoryRequestStore, StorageError, type RequestBinding } from '../src/storage.js';
import type { JsonValue } from '../src/json.js';
import type {
  ArtifactChunk,
  CancelAck,
  ConnectionTransport,
  EventStream,
  FetchArtifactInput,
  LookupAck,
  LookupInput,
  NegotiateAck,
  NegotiateInput,
  PeerEvent,
  ResumeInput,
  SubmitAck,
  SubmitInput,
} from '../src/transport.js';

const REQUEST_ID = 'f'.repeat(32);
const OTHER_ID = '0'.repeat(32);
const WORKER_ID = 'b'.repeat(64);
const INPUT_DIGEST = 'c'.repeat(64);
const TASK_ID = '12345678-1234-1234-1234-123456789abc';
const OTHER_TASK_ID = '11111111-1111-1111-1111-111111111111';
const REQUESTER = 'a1'.repeat(32);

type Handler = (body: Record<string, unknown>) => unknown | Promise<unknown>;

class ScriptedTransport implements ConnectionTransport {
  readonly calls: string[] = [];
  readonly handlers = new Map<string, Handler>();
  readonly running = true;
  streamEvents: PeerEvent[] = [];

  on(op: string, handler: Handler): this {
    this.handlers.set(op, handler);
    return this;
  }

  async request(op: string, body: Record<string, JsonValue>): Promise<JsonValue> {
    return (await this.#call(op, body)) as JsonValue;
  }

  async negotiate(input: NegotiateInput): Promise<NegotiateAck> {
    return (await this.#call('negotiate', {
      protocol: input.protocol,
      versions: [...input.versions],
      capabilities: [...input.capabilities],
    })) as NegotiateAck;
  }

  async submit(input: SubmitInput): Promise<SubmitAck> {
    return (await this.#call('submit', {
      requestId: input.requestId,
      workerId: input.workerId,
      inputDigest: input.inputDigest,
      capability: input.capability,
    })) as SubmitAck;
  }

  async lookupReceipt(input: LookupInput): Promise<LookupAck> {
    return (await this.#call('lookup_receipt', {
      requestId: input.requestId,
      workerId: input.workerId,
    })) as LookupAck;
  }

  async resumeEvents(input: ResumeInput): Promise<EventStream> {
    await this.#call('resume_events', {
      requestId: input.requestId,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    const events = [...this.streamEvents];
    return {
      frameId: 'stream-1',
      async close(): Promise<void> {},
      [Symbol.asyncIterator]: async function* iterate(): AsyncIterator<PeerEvent> {
        for (const event of events) yield event;
      },
    };
  }

  async fetchArtifact(input: FetchArtifactInput): Promise<ArtifactChunk> {
    return (await this.#call('fetch_artifact', {
      requestId: input.requestId,
      artifactId: input.artifactId,
      offset: input.offset,
      digest: input.digest,
    })) as ArtifactChunk;
  }

  async cancel(input: { requestId: string; reason?: string }): Promise<CancelAck> {
    return (await this.#call('cancel', {
      requestId: input.requestId,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    })) as CancelAck;
  }

  diagnostics(): readonly string[] {
    return [];
  }

  async close(): Promise<void> {}

  async #call(op: string, body: Record<string, unknown>): Promise<unknown> {
    this.calls.push(op);
    const handler = this.handlers.get(op);
    if (handler === undefined) throw new Error(`No scripted handler for '${op}'`);
    return await handler(body);
  }
}

function binding(overrides: Partial<RequestBinding> = {}): RequestBinding {
  return { requestId: REQUEST_ID, workerId: WORKER_ID, inputDigest: INPUT_DIGEST, state: 'running', ...overrides };
}

function negotiationAck(capabilities: readonly string[] = DEFAULT_CAPABILITIES, requesterId = REQUESTER): NegotiateAck {
  return { protocol: 'rovewire.r0', version: 1, capabilities: [...capabilities], requesterId };
}

function submitAck(requestId: string, cursor = 'c0'): SubmitAck {
  return { requestId, taskId: TASK_ID, cursor };
}

function artifactBytes(total: number): Buffer {
  const bytes = Buffer.alloc(total);
  for (let index = 0; index < total; index += 1) bytes[index] = (index * 31 + 7) & 0xff;
  return bytes;
}

function chunkAt(bytes: Buffer, offset: number, size = 1000): ArtifactChunk {
  const slice = bytes.subarray(offset, Math.min(offset + size, bytes.length));
  return {
    offset,
    length: slice.length,
    totalBytes: bytes.length,
    sha256: sha256Hex(bytes),
    chunkDigest: sha256Hex(slice),
    chunkBase64: slice.toString('base64'),
  };
}

function clientWith(transport: ConnectionTransport, store: MemoryRequestStore | FileRequestStore): DefaultPeerClient {
  return new DefaultPeerClient({
    transport,
    store,
    capabilities: [...DEFAULT_CAPABILITIES, 'fixture.report'],
  });
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-client-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('submit writes the pending binding before the peer sees the request', async () => {
  const store = new MemoryRequestStore();
  const transport = new ScriptedTransport();
  const observed: RequestBinding[] = [];
  transport.on('negotiate', () => negotiationAck([...DEFAULT_CAPABILITIES, 'fixture.report']));
  transport.on('submit', async (body) => {
    const seen = await store.read(String(body.requestId));
    if (seen !== null) observed.push(seen);
    return submitAck(String(body.requestId));
  });
  const client = clientWith(transport, store);

  const result = await client.submit({ workerId: WORKER_ID, inputDigest: INPUT_DIGEST, capability: 'fixture.report' });

  assert.equal(observed.length, 1);
  const seen = observed[0];
  assert.ok(seen);
  assert.equal(seen.state, 'pending');
  assert.equal(seen.workerId, WORKER_ID);
  assert.equal(seen.inputDigest, INPUT_DIGEST);
  assert.equal(result.binding.state, 'running');
  assert.equal(result.binding.cursor, 'c0');
  assert.equal((await store.read(result.requestId))?.state, 'running');
  assert.deepEqual(transport.calls, ['negotiate', 'submit']);
  const restarted = clientWith(transport, store);
  transport.on('lookup_receipt', () => ({
    receipt: formatLookupOutput(REQUESTER, { state: 'exited', taskId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', exitCode: 0 }),
  }));
  await assert.rejects(restarted.recover(result.requestId), { code: 'client_protocol_violation' });
  assert.deepEqual(await store.read(result.requestId), result.binding);
  assert.equal(result.binding.taskId, TASK_ID);
});

const submission = {
  requestId: REQUEST_ID, workerId: WORKER_ID, inputDigest: INPUT_DIGEST, capability: 'fixture.report',
};

function submissionTransport(): ScriptedTransport {
  return new ScriptedTransport().on('negotiate', () => negotiationAck([...DEFAULT_CAPABILITIES, submission.capability]));
}

test('a different worker or input cannot reuse a request ID, even after restart', async () => {
  await withTempDir(async dir => {
    const path = join(dir, 'bindings.json');
    const original = binding({ taskId: TASK_ID, state: 'exited', cursor: 'c9' });
    const store = new FileRequestStore(path);
    await store.write(original);
    await store.close();

    const transport = submissionTransport().on('submit', () => submitAck(REQUEST_ID));
    const client = clientWith(transport, new FileRequestStore(path));
    for (const change of [{ workerId: 'd'.repeat(64) }, { inputDigest: 'e'.repeat(64) }]) {
      await assert.rejects(client.submit({ ...submission, ...change }), { code: 'client_invalid_input' });
    }
    assert.deepEqual(transport.calls, []);
    assert.deepEqual(await client.store.read(REQUEST_ID), original);
    await client.close();
  });
});

test('a lost retry reply leaves the previously accepted task intact', async () => {
  const store = new MemoryRequestStore();
  const original = binding({ taskId: TASK_ID, state: 'unknown', cursor: 'c8' });
  await store.write(original);
  const transport = submissionTransport().on('submit', async () => {
    assert.deepEqual(await store.read(REQUEST_ID), original);
    throw new Error('reply lost');
  });
  const client = clientWith(transport, store);
  await assert.rejects(client.submit(submission), /reply lost/);
  assert.deepEqual(await store.read(REQUEST_ID), original);
});

test('a matching replay preserves terminal state, cursor, cancellation and artifacts', async () => {
  const store = new MemoryRequestStore();
  const original = binding({
    taskId: TASK_ID, state: 'cancelled', cursor: 'c9',
    cancellation: { requested: true, requestedAt: 1, acknowledged: true, terminalConfirmed: true },
    artifacts: [{ artifactId: 'report', offset: 42, digest: INPUT_DIGEST }],
  });
  await store.write(original);
  const transport = submissionTransport().on('submit', () => submitAck(REQUEST_ID));
  const result = await clientWith(transport, store).submit(submission);
  assert.deepEqual(transport.calls, ['negotiate', 'submit']);
  assert.equal(result.cursor, original.cursor);
  assert.deepEqual(result.binding, original);
  assert.deepEqual(await store.read(REQUEST_ID), original);
});

test('a retry cannot replace the accepted task in the local record', async () => {
  const store = new MemoryRequestStore();
  const original = binding({ taskId: TASK_ID, state: 'exited' });
  await store.write(original);
  const transport = submissionTransport().on('submit', () => ({
    ...submitAck(REQUEST_ID), taskId: '87654321-1234-1234-1234-123456789abc',
  }));
  await assert.rejects(clientWith(transport, store).submit(submission), { code: 'client_protocol_violation' });
  assert.deepEqual(await store.read(REQUEST_ID), original);
});

test('concurrent first submissions reserve the request for one input before sending', async () => {
  const store = new MemoryRequestStore();
  const transport = submissionTransport().on('submit', () => submitAck(REQUEST_ID));
  const client = clientWith(transport, store);
  await client.negotiate();
  const results = await Promise.allSettled([
    client.submit(submission),
    client.submit({ ...submission, inputDigest: 'e'.repeat(64) }),
  ]);
  const accepted = results.find(result => result.status === 'fulfilled');
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(accepted && rejected);
  assert.equal(rejected.reason.code, 'client_invalid_input');
  assert.deepEqual(transport.calls, ['negotiate', 'submit']);
  assert.deepEqual(await store.read(REQUEST_ID), accepted.value.binding);
});

test('a late submission acknowledgement cannot rewind a recovered exit', async () => {
  const store = new MemoryRequestStore();
  const transport = submissionTransport().on('lookup_receipt', () => ({
    receipt: formatLookupOutput(REQUESTER, { state: 'exited', taskId: TASK_ID, exitCode: 0 }),
  }));
  const client = clientWith(transport, store);
  transport.on('submit', async () => {
    await client.recover(REQUEST_ID);
    return submitAck(REQUEST_ID);
  });
  const result = await client.submit(submission);
  assert.deepEqual(result.binding, binding({ state: 'exited', taskId: TASK_ID, cursor: 'c0' }));
  assert.deepEqual(await store.read(REQUEST_ID), result.binding);
});

test('a reply cannot recreate a removed binding or replace a different input', async () => {
  for (const replacement of [null, binding({ inputDigest: 'd'.repeat(64) })]) {
    const store = new MemoryRequestStore();
    const transport = submissionTransport().on('submit', async () => {
      if (replacement) await store.write(replacement);
      else await store.remove(REQUEST_ID);
      return submitAck(REQUEST_ID);
    });
    await assert.rejects(clientWith(transport, store).submit(submission), { code: 'client_protocol_violation' });
    assert.deepEqual(await store.read(REQUEST_ID), replacement);
  }
});

test('matching retries can finish a pending request after the first reply is lost', async () => {
  const store = new MemoryRequestStore();
  const transport = submissionTransport().on('submit', () => { throw new Error('reply lost'); });
  const client = clientWith(transport, store);
  await assert.rejects(client.submit(submission), /reply lost/);
  transport.on('submit', () => submitAck(REQUEST_ID));
  const result = await client.submit(submission);
  assert.deepEqual(result.binding, binding({ taskId: TASK_ID, cursor: 'c0' }));
  assert.deepEqual(await store.read(REQUEST_ID), result.binding);
});

test('a capability the peer never negotiated is refused before anything is stored', async () => {
  const store = new MemoryRequestStore();
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck(['lookup_receipt']));
  const client = clientWith(transport, store);

  await assert.rejects(
    client.submit({ workerId: WORKER_ID, inputDigest: INPUT_DIGEST, capability: 'fixture.report' }),
    (error: unknown) => error instanceof ClientError && error.code === 'client_protocol_violation',
  );
  assert.deepEqual(transport.calls, ['negotiate']);
  assert.equal(await store.read(REQUEST_ID), null);
});

test('lookup and recover never dial the peer for an unknown request', async () => {
  const transport = new ScriptedTransport();
  const client = clientWith(transport, new MemoryRequestStore());

  await assert.rejects(
    client.lookupReceipt(REQUEST_ID),
    (error: unknown) => error instanceof ClientError && error.code === 'client_unknown_request',
  );
  assert.equal(await client.recover(REQUEST_ID), null);
  assert.deepEqual(transport.calls, []);
});

test('recover refuses a corrupt binding before any peer contact', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'store.json');
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        requests: {
          [REQUEST_ID]: { requestId: REQUEST_ID, workerId: 'short', inputDigest: INPUT_DIGEST, state: 'pending' },
        },
      }),
      'utf8',
    );
    const transport = new ScriptedTransport();
    const client = clientWith(transport, new FileRequestStore(path));

    await assert.rejects(
      client.recover(REQUEST_ID),
      (error: unknown) => error instanceof StorageError && error.code === 'binding_invalid',
    );
    assert.deepEqual(transport.calls, []);
    await client.close();
  });
});

test('recover returns the original receipt for a persisted request identity', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding({ cursor: 'c2' }));
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  transport.on('lookup_receipt', (body) => {
    assert.equal(body.workerId, WORKER_ID);
    return { receipt: formatLookupOutput(REQUESTER, { state: 'running', taskId: TASK_ID }) };
  });
  const client = clientWith(transport, store);

  const recovered = await client.recover(REQUEST_ID);
  assert.ok(recovered);
  assert.equal(recovered.receipt.state, 'running');
  assert.equal(recovered.binding.taskId, TASK_ID);
  assert.equal(recovered.binding.cursor, 'c2');
});

test('recovery binds the accepted task after a lost submission reply and a file-store restart', async () => {
  await withTempDir(async dir => {
    const path = join(dir, 'bindings.json');
    const transport = new ScriptedTransport();
    transport.on('negotiate', () => negotiationAck([...DEFAULT_CAPABILITIES, 'fixture.report']));
    transport.on('submit', () => { throw new Error('reply lost'); });
    const original = clientWith(transport, new FileRequestStore(path));
    await assert.rejects(original.submit({
      requestId: REQUEST_ID, workerId: WORKER_ID, inputDigest: INPUT_DIGEST, capability: 'fixture.report',
    }), /reply lost/);
    await original.close();

    const restarted = clientWith(transport, new FileRequestStore(path));
    transport.on('lookup_receipt', () => ({
      receipt: formatLookupOutput(REQUESTER, { state: 'outcome_unknown', taskId: TASK_ID }),
    }));
    const recovered = await restarted.recover(REQUEST_ID);
    assert.deepEqual(recovered?.binding, binding({ state: 'unknown', taskId: TASK_ID }));
    await restarted.close();

    const reopened = clientWith(transport, new FileRequestStore(path));
    transport.on('lookup_receipt', () => ({
      receipt: formatLookupOutput(REQUESTER, { state: 'exited', taskId: OTHER_TASK_ID, exitCode: 0 }),
    }));
    await assert.rejects(reopened.recover(REQUEST_ID), { code: 'client_protocol_violation' });
    assert.deepEqual(await reopened.store.read(REQUEST_ID), recovered.binding);
    assert.equal(transport.calls.filter(op => op === 'submit').length, 1);
    await reopened.close();
  });
});

test('recovery rejects a different task accepted while the receipt was in flight', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding({ state: 'pending' }));
  const accepted = binding({ taskId: TASK_ID, cursor: 'c3' });
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  transport.on('lookup_receipt', async () => {
    await store.write(accepted);
    return { receipt: formatLookupOutput(REQUESTER, { state: 'exited', taskId: OTHER_TASK_ID, exitCode: 0 }) };
  });
  await assert.rejects(clientWith(transport, store).recover(REQUEST_ID), { code: 'client_protocol_violation' });
  assert.deepEqual(await store.read(REQUEST_ID), accepted);
});

test('recovery cannot apply a receipt to a replacement worker or input', async () => {
  for (const replacement of [binding({ workerId: '1'.repeat(64) }), binding({ inputDigest: '2'.repeat(64) })]) {
    const store = new MemoryRequestStore();
    await store.write(binding({ state: 'pending' }));
    const transport = new ScriptedTransport();
    transport.on('negotiate', () => negotiationAck());
    transport.on('lookup_receipt', async () => {
      await store.write(replacement);
      return { receipt: formatLookupOutput(REQUESTER, { state: 'running', taskId: TASK_ID }) };
    });
    await assert.rejects(clientWith(transport, store).recover(REQUEST_ID), { code: 'client_protocol_violation' });
    assert.deepEqual(await store.read(REQUEST_ID), replacement);
  }
});

test('concurrent recovery pins only the first accepted task for a request', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding({ state: 'pending' }));
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  const client = clientWith(transport, store);
  let first = true;
  transport.on('lookup_receipt', () => {
    const taskId = first ? TASK_ID : OTHER_TASK_ID;
    first = false;
    return { receipt: formatLookupOutput(REQUESTER, { state: 'running', taskId }) };
  });
  const results = await Promise.allSettled([client.recover(REQUEST_ID), client.recover(REQUEST_ID)]);
  const accepted = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter(result => result.status === 'rejected');
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.reason.code, 'client_protocol_violation');
  assert.deepEqual(await store.read(REQUEST_ID), binding({ taskId: TASK_ID }));
});

test('recovery retains a cancellation recorded during the receipt lookup', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding({ state: 'running' }));
  const transport = new ScriptedTransport();
  const client = clientWith(transport, store);
  transport.on('negotiate', () => negotiationAck());
  transport.on('cancel', () => ({ requestId: REQUEST_ID, accepted: false, state: 'rejected' }));
  transport.on('lookup_receipt', async () => {
    await client.cancel(REQUEST_ID);
    return { receipt: formatLookupOutput(REQUESTER, { state: 'exited', taskId: TASK_ID, exitCode: 0 }) };
  });

  const recovered = await client.recover(REQUEST_ID);
  assert.equal(recovered?.binding.state, 'exited');
  assert.equal(recovered.binding.cancellation?.requested, true);
  assert.equal(recovered.binding.cancellation.acknowledged, false);
  assert.deepEqual(await store.read(REQUEST_ID), recovered.binding);
});

test('resumeEvents starts from the persisted cursor and persists each advance', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding({ cursor: 'c0' }));
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  let requestedCursor: unknown;
  transport.on('resume_events', (body) => {
    requestedCursor = body.cursor;
    return { accepted: true };
  });
  transport.streamEvents = [
    { cursor: 'c1', name: 'progress', data: { step: 1 } },
    { cursor: 'c2', name: 'progress', data: { step: 2 } },
  ];
  const client = clientWith(transport, store);

  const iterable = await client.resumeEvents(REQUEST_ID);
  const seen: string[] = [];
  for await (const event of iterable) seen.push(event.cursor);

  assert.deepEqual(seen, ['c1', 'c2']);
  assert.equal(requestedCursor, 'c0');
  assert.equal((await store.read(REQUEST_ID))?.cursor, 'c2');
});

test('resumeEvents honours an explicit cursor override', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding({ cursor: 'c0' }));
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  let requestedCursor: unknown;
  transport.on('resume_events', (body) => {
    requestedCursor = body.cursor;
    return { accepted: true };
  });
  const client = clientWith(transport, store);
  await client.resumeEvents(REQUEST_ID, { cursor: 'c4' });
  assert.equal(requestedCursor, 'c4');
});

test('cancel records intent before asking the peer and settles the acknowledgement', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  const transport = new ScriptedTransport();
  const observed: RequestBinding[] = [];
  transport.on('cancel', async (body) => {
    const seen = await store.read(String(body.requestId));
    if (seen !== null) observed.push(seen);
    return { requestId: String(body.requestId), accepted: true, state: 'cancelling' };
  });
  const client = clientWith(transport, store);

  const ack = await client.cancel(REQUEST_ID, { reason: 'user requested' });
  assert.equal(ack.accepted, true);

  assert.equal(observed.length, 1);
  const recorded = observed[0];
  assert.ok(recorded);
  assert.equal(recorded.cancellation?.requested, true);
  assert.equal(recorded.cancellation?.acknowledged, false);
  assert.equal((await store.read(REQUEST_ID))?.cancellation?.acknowledged, true);
});

test('a cancellation acknowledgement for another request cannot settle the local task', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  const transport = new ScriptedTransport();
  transport.on('cancel', () => ({ requestId: OTHER_ID, accepted: true, state: 'cancelled' }));
  const client = clientWith(transport, store);

  await assert.rejects(
    client.cancel(REQUEST_ID),
    (error: unknown) => error instanceof ClientError && error.code === 'client_protocol_violation',
  );
  const pending = await store.read(REQUEST_ID);
  assert.equal(pending?.state, 'running');
  assert.equal(pending?.cancellation?.acknowledged, false);
});

test('a terminal cancel state settles the binding as cancelled', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  transport.on('cancel', (body) => ({ requestId: String(body.requestId), accepted: true, state: 'cancelled_before_acceptance' }));
  const client = clientWith(transport, store);

  const ack = await client.cancel(REQUEST_ID);
  assert.equal(ack.state, 'cancelled_before_acceptance');
  const settled = await store.read(REQUEST_ID);
  assert.equal(settled?.state, 'cancelled');
  assert.equal(settled?.cancellation?.acknowledged, true);
});

test('recovery preserves a terminal acknowledgement across retries and a numeric lookup', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  transport.on('cancel', () => ({ requestId: REQUEST_ID, accepted: true, state: 'cancelled' }));
  transport.on('lookup_receipt', () => ({
    receipt: formatLookupOutput(REQUESTER, { state: 'exited', taskId: TASK_ID, exitCode: 125 }),
  }));
  const client = clientWith(transport, store);
  await client.cancel(REQUEST_ID);
  transport.on('cancel', () => ({ requestId: REQUEST_ID, accepted: false, state: 'rejected' }));
  await client.cancel(REQUEST_ID);
  assert.equal((await clientWith(transport, store).recover(REQUEST_ID))?.binding.state, 'cancelled');
});

test('a non-terminal cancel ack leaves the request running and a non-canonical state is rejected', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  transport.on('cancel', (body) => ({ requestId: String(body.requestId), accepted: true, state: 'cancelling' }));
  const client = clientWith(transport, store);

  await client.cancel(REQUEST_ID);
  assert.equal((await store.read(REQUEST_ID))?.state, 'running');

  const rogue = new ScriptedTransport();
  rogue.on('negotiate', () => negotiationAck());
  rogue.on('cancel', (body) => ({ requestId: String(body.requestId), accepted: true, state: 'killed_130' }));
  const second = clientWith(rogue, store);
  await assert.rejects(
    second.cancel(REQUEST_ID),
    (error: unknown) => error instanceof ClientError && error.code === 'client_protocol_violation',
  );
});

test('recover persists the canonical state and never resubmits', async () => {
  for (const [receipt, expectedState] of [
    [{ state: 'exited' as const, taskId: TASK_ID, exitCode: 125 }, 'exited'],
    [{ state: 'exited' as const, taskId: TASK_ID, exitCode: -9 }, 'exited'],
    [{ state: 'exited' as const, taskId: TASK_ID, exitCode: 0 }, 'exited'],
    [{ state: 'not_found' as const }, 'unknown'],
    [{ state: 'outcome_unknown' as const, taskId: TASK_ID }, 'unknown'],
  ] as const) {
    const store = new MemoryRequestStore();
    await store.write(binding());
    const transport = new ScriptedTransport();
    transport.on('negotiate', () => negotiationAck());
    transport.on('lookup_receipt', () => ({ receipt: formatLookupOutput(REQUESTER, receipt) }));
    const client = clientWith(transport, store);

    const recovered = await client.recover(REQUEST_ID);
    assert.ok(recovered);
    assert.deepEqual(recovered.receipt, receipt);
    assert.equal(recovered.binding.state, expectedState);
    assert.equal(recovered.binding.taskId, receipt.state === 'not_found' ? undefined : TASK_ID);
    assert.deepEqual(await store.read(REQUEST_ID), recovered.binding);
    assert.equal(transport.calls.includes('submit'), false, 'recovery must never submit a new request');
  }
});

test('recover keeps a not_found binding readable for a later lookup', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding({ taskId: TASK_ID, cursor: 'c4' }));
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  transport.on('lookup_receipt', () => ({ receipt: formatLookupOutput(REQUESTER, { state: 'not_found' }) }));
  const client = clientWith(transport, store);

  const first = await client.recover(REQUEST_ID);
  assert.equal(first?.receipt.state, 'not_found');
  const second = await client.recover(REQUEST_ID);
  assert.equal(second?.receipt.state, 'not_found');
  assert.equal(second?.binding.state, 'unknown');
  assert.equal(second?.binding.taskId, TASK_ID);
  assert.equal(second?.binding.cursor, 'c4', 'a lost receipt does not erase local progress');
  assert.equal(transport.calls.filter((op) => op === 'submit').length, 0);
});

test('fetchArtifact verifies the assembled digest and checkpoints completion', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  const bytes = artifactBytes(3000);
  const declared = sha256Hex(bytes);
  const transport = new ScriptedTransport();
  transport.on('fetch_artifact', (body) => chunkAt(bytes, Number(body.offset)));
  const client = clientWith(transport, store);

  const transfer = await client.fetchArtifact({ requestId: REQUEST_ID, artifactId: 'report', digest: declared });

  assert.equal(transfer.verification, 'full');
  assert.equal(transfer.resumedFrom, 0);
  assert.equal(transfer.totalBytes, 3000);
  assert.equal(transfer.sha256, declared);
  assert.equal(Buffer.from(transfer.bytes).equals(bytes), true);
  assert.equal(transfer.chunkDigests.length, 3);
  assert.equal((await store.read(REQUEST_ID))?.artifacts?.[0]?.offset, 3000);
});

test('fetchArtifact re-reads a completed checkpoint instead of asking for an empty chunk', async () => {
  const bytes = artifactBytes(3000);
  const declared = sha256Hex(bytes);
  const store = new MemoryRequestStore();
  await store.write(
    binding({
      artifacts: [{ artifactId: 'report', offset: 3000, digest: declared, totalBytes: 3000 }],
    }),
  );
  const transport = new ScriptedTransport();
  const offsets: number[] = [];
  transport.on('fetch_artifact', (body) => {
    offsets.push(Number(body.offset));
    return chunkAt(bytes, Number(body.offset));
  });
  const client = clientWith(transport, store);

  const transfer = await client.fetchArtifact({ requestId: REQUEST_ID, artifactId: 'report', digest: declared });
  assert.deepEqual(offsets, [0, 1000, 2000]);
  assert.equal(transfer.verification, 'full');
  assert.equal(transfer.resumedFrom, 0);
  assert.equal(transfer.sha256, declared);
  assert.equal(Buffer.from(transfer.bytes).equals(bytes), true);
  assert.equal((await store.read(REQUEST_ID))?.artifacts?.[0]?.offset, 3000);
});

test('fetchArtifact resumes from the persisted offset and reports partial verification', async () => {
  const store = new MemoryRequestStore();
  const bytes = artifactBytes(3000);
  const declared = sha256Hex(bytes);
  await store.write(
    binding({ artifacts: [{ artifactId: 'report', offset: 1000, digest: declared, totalBytes: 3000 }] }),
  );
  const offsets: number[] = [];
  const transport = new ScriptedTransport();
  transport.on('fetch_artifact', (body) => {
    offsets.push(Number(body.offset));
    return chunkAt(bytes, Number(body.offset));
  });
  const client = clientWith(transport, store);

  const transfer = await client.fetchArtifact({ requestId: REQUEST_ID, artifactId: 'report', digest: declared });

  assert.deepEqual(offsets, [1000, 2000]);
  assert.equal(transfer.resumedFrom, 1000);
  assert.equal(transfer.bytes.length, 2000);
  assert.equal(transfer.verification, 'partial');
  assert.equal(transfer.sha256, sha256Hex(bytes.subarray(1000)));
});

test('fetchArtifact rejects a chunk whose digest does not match', async () => {
  const store = new MemoryRequestStore();
  await store.write(binding());
  const bytes = artifactBytes(3000);
  const transport = new ScriptedTransport();
  transport.on('fetch_artifact', (body) => {
    const chunk = chunkAt(bytes, Number(body.offset));
    const tampered = Buffer.from(bytes.subarray(Number(body.offset), Number(body.offset) + chunk.length));
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    return { ...chunk, chunkBase64: tampered.toString('base64') };
  });
  const client = clientWith(transport, store);

  await assert.rejects(
    client.fetchArtifact({ requestId: REQUEST_ID, artifactId: 'report', digest: sha256Hex(bytes) }),
    (error: unknown) => error instanceof ClientError && error.code === 'client_artifact_mismatch',
  );
});

test('fetchArtifact refuses a checkpoint belonging to another digest before dialling', async () => {
  const store = new MemoryRequestStore();
  const bytes = artifactBytes(3000);
  await store.write(
    binding({ artifacts: [{ artifactId: 'report', offset: 1000, digest: '9'.repeat(64), totalBytes: 3000 }] }),
  );
  const transport = new ScriptedTransport();
  const client = clientWith(transport, store);

  await assert.rejects(
    client.fetchArtifact({ requestId: REQUEST_ID, artifactId: 'report', digest: sha256Hex(bytes) }),
    (error: unknown) => error instanceof ClientError && error.code === 'client_artifact_mismatch',
  );
  assert.deepEqual(transport.calls, []);
});

test('negotiation rejects a requester identity that contradicts configuration', async () => {
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck(DEFAULT_CAPABILITIES, 'ff'.repeat(32)));
  const client = new DefaultPeerClient({
    transport,
    store: new MemoryRequestStore(),
    requesterId: REQUESTER,
  });
  await assert.rejects(
    client.negotiate(),
    (error: unknown) => error instanceof ClientError && error.code === 'client_protocol_violation',
  );
});

test('submit rejects an acknowledgement for a different request identity', async () => {
  const transport = new ScriptedTransport();
  transport.on('negotiate', () => negotiationAck());
  transport.on('submit', () => submitAck(OTHER_ID));
  const client = clientWith(transport, new MemoryRequestStore());
  await assert.rejects(
    client.submit({ workerId: WORKER_ID, inputDigest: INPUT_DIGEST, capability: 'fixture.report' }),
    (error: unknown) => error instanceof ClientError && error.code === 'client_protocol_violation',
  );
});

test('a closed client refuses further work', async () => {
  const transport = new ScriptedTransport();
  const client = clientWith(transport, new MemoryRequestStore());
  await client.close();
  await assert.rejects(
    client.negotiate(),
    (error: unknown) => error instanceof ClientError && error.code === 'client_closed',
  );
});
