/**
 * GatewayTransport contract: native calls, link lifecycle, bounds, and the
 * ConnectionTransport adapter.
 *
 * The attached cases run against an in-process scripted Gateway, so the exact
 * frames and the exact moment of failure are observable. The owned cases spawn
 * a real child process, because process readiness, exit, and kill behaviour
 * only exist for real.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPeerClient } from '../src/client.js';
import { decodeLookupOutput } from '../src/receipts.js';
import { MemoryRequestStore } from '../src/storage.js';
import { GATEWAY_PROTOCOL, type SessionLogEntry } from '../src/gateway-wire.js';
import {
  GatewayTransport,
  createGatewayTransport,
  dshSubmissionScope,
  isGatewayError,
  receiptForLookup,
  type GatewayTransportOptions,
} from '../src/gateway-transport.js';
import {
  FAKE_DETAIL_REF,
  FAKE_IDENTITY,
  FAKE_SESSION_ID,
  FAKE_TASK_ID,
  FakeCore,
  createAttachedGateway,
} from './fixtures/fake-gateway.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-gateway.js', import.meta.url));

function attachTransport(core: FakeCore, extra: Partial<GatewayTransportOptions> = {}): GatewayTransport {
  return createGatewayTransport({
    attach: createAttachedGateway(core),
    identity: FAKE_IDENTITY,
    requestTimeoutMs: 3_000,
    connectTimeoutMs: 3_000,
    ...extra,
  });
}

function ownedTransport(extra: Partial<GatewayTransportOptions> = {}): GatewayTransport {
  return createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [FIXTURE],
    identity: FAKE_IDENTITY,
    requestTimeoutMs: 5_000,
    connectTimeoutMs: 15_000,
    shutdownTimeoutMs: 2_000,
    ...extra,
  });
}

function seededEntry(cursor: number): SessionLogEntry {
  return {
    schema: 'roverire.session-event.v1',
    session_id: FAKE_SESSION_ID,
    session_cursor: cursor,
    event_kind: 'user_input',
    occurred_at: 1_700_000_000 + cursor,
    payload: { text: 'event ' + String(cursor) },
  };
}

async function waitUntilDead(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('process ' + String(pid) + ' was not reaped');
}

test('negotiates the Hello and reports the accepted capabilities', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  try {
    const session = await transport.connect();
    assert.deepEqual(session.capabilities, ['native_api', 'session_pull']);
    assert.equal(session.identity, FAKE_IDENTITY);
    assert.equal(session.revision, '1');
    assert.equal(core.calls[0]?.method, 'hello');
    assert.equal(transport.running, true);
    assert.equal(transport.owned, false);
  } finally {
    await transport.close();
  }
});

test('uses owned Gateway readiness identities to scope DSH submissions', async () => {
  const peer = 'cd'.repeat(32);
  const transport = createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [FIXTURE],
    env: { FAKE_GATEWAY_REQUESTER: FAKE_IDENTITY, FAKE_GATEWAY_ENDPOINT: peer },
  });
  try {
    assert.equal(dshSubmissionScope(await transport.connect()), FAKE_IDENTITY + '/' + peer);
  } finally {
    await transport.close();
  }
});

test('maps the seven native calls onto their wire requests', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  try {
    const session = await transport.createSession({
      requestId: 'req-create-1',
      workspaceId: 'workspace-1',
      profileJson: '{"model":"x"}',
    });
    assert.equal(session.session_id, FAKE_SESSION_ID);
    const createCall = core.calls.find((call) => call.method === 'create_session');
    assert.equal(createCall?.body.request_id, 'req-create-1');
    assert.equal(createCall?.body.workspace_id, 'workspace-1');
    assert.equal(createCall?.body.profile_json, '{"model":"x"}');

    const replay = await transport.createSession({
      requestId: 'req-create-1',
      workspaceId: 'workspace-1',
      profileJson: '{"model":"x"}',
    });
    assert.equal(replay.session_id, session.session_id);

    const turn = await transport.submitTurn({
      requestId: 'req-turn-1',
      sessionId: FAKE_SESSION_ID,
      prompt: 'Inspect the workspace.',
    });
    assert.match(turn.task_id, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
    assert.equal(turn.state, 'running');

    const batch = await transport.eventsAfter({ sessionId: FAKE_SESSION_ID, savedCursor: 0, maxEntries: 2 });
    assert.equal(batch.entries.length, 1);
    assert.equal(batch.latestCursor, 1);
    assert.deepEqual(transport.outstandingPulls(), [FAKE_SESSION_ID]);
    await transport.ackCursor({ sessionId: FAKE_SESSION_ID, cursor: 1 });
    assert.deepEqual(transport.outstandingPulls(), []);

    const snapshot = await transport.getSessionSnapshot({ sessionId: FAKE_SESSION_ID });
    assert.equal(snapshot.snapshotCursor, 1);
    assert.equal(snapshot.nextCursor, 1);
    assert.equal(snapshot.hasMore, false);
    assert.equal(snapshot.session.session_id, FAKE_SESSION_ID);
    const snapshotCall = core.calls.find((call) => call.method === 'get_session_snapshot');
    assert.equal(snapshotCall?.body.after_cursor, 0);
    assert.equal(snapshotCall?.body.max_entries, 256);

    const detail = await transport.getDetail({ sessionId: FAKE_SESSION_ID, detailRef: FAKE_DETAIL_REF });
    assert.equal(detail.content, 'hello');

    const found = await transport.lookup({ requestId: 'req-turn-1' });
    assert.equal(found.kind, 'task');
    assert.equal(found.record?.task_id, turn.task_id);

    assert.deepEqual(
      core.calls.map((call) => call.method),
      ['hello', 'create_session', 'create_session', 'submit_turn', 'events_after', 'ack_cursor', 'get_session_snapshot', 'get_detail', 'lookup'],
    );
  } finally {
    await transport.close();
  }
});

test('snapshot pages are requested in order with a clamped page size', async () => {
  const core = new FakeCore({ snapshotPageEntries: 2 });
  core.seedSession([seededEntry(1), seededEntry(2), seededEntry(3), seededEntry(4), seededEntry(5)]);
  const transport = attachTransport(core);
  try {
    const first = await transport.getSessionSnapshot({ sessionId: FAKE_SESSION_ID, afterCursor: 0, maxEntries: 10_000 });
    assert.deepEqual(first.log.map((entry) => entry.session_cursor), [1, 2]);
    assert.equal(first.nextCursor, 2);
    assert.equal(first.snapshotCursor, 5);
    assert.equal(first.hasMore, true);
    const firstCall = core.calls.filter((call) => call.method === 'get_session_snapshot').at(-1);
    assert.equal(firstCall?.body.after_cursor, 0);
    assert.equal(firstCall?.body.max_entries, 256);

    const second = await transport.getSessionSnapshot({
      sessionId: FAKE_SESSION_ID,
      afterCursor: first.nextCursor,
      maxEntries: 2,
    });
    assert.deepEqual(second.log.map((entry) => entry.session_cursor), [3, 4]);
    assert.equal(second.hasMore, true);

    const third = await transport.getSessionSnapshot({
      sessionId: FAKE_SESSION_ID,
      afterCursor: second.nextCursor,
      maxEntries: 2,
    });
    assert.deepEqual(third.log.map((entry) => entry.session_cursor), [5]);
    assert.equal(third.hasMore, false);
    assert.equal(third.nextCursor, third.snapshotCursor);
    await assert.rejects(
      transport.getSessionSnapshot({ sessionId: FAKE_SESSION_ID, afterCursor: 99, maxEntries: 2 }),
      (error: unknown) => isGatewayError(error) && error.code === 'stale_cursor',
    );
  } finally {
    await transport.close();
  }
});

test('a nonempty pull holds its slot until the ack covers it', async () => {
  const core = new FakeCore();
  core.seedSession([seededEntry(1), seededEntry(2)]);
  const transport = attachTransport(core);
  try {
    const first = await transport.eventsAfter({ sessionId: FAKE_SESSION_ID, savedCursor: 0, maxEntries: 2 });
    assert.equal(first.entries.length, 2);
    await assert.rejects(
      transport.eventsAfter({ sessionId: FAKE_SESSION_ID, savedCursor: 2, maxEntries: 2 }),
      (error: unknown) => isGatewayError(error) && error.code === 'backpressure',
    );
    await transport.ackCursor({ sessionId: FAKE_SESSION_ID, cursor: 2 });
    assert.deepEqual(transport.outstandingPulls(), []);
    const second = await transport.eventsAfter({ sessionId: FAKE_SESSION_ID, savedCursor: 2, maxEntries: 2 });
    assert.equal(second.entries.length, 0);
    assert.equal(second.latestCursor, 2);
  } finally {
    await transport.close();
  }
});

test('the pull request is clamped and never exceeds the batch cap', async () => {
  const core = new FakeCore();
  core.seedSession(Array.from({ length: 40 }, (_unused, index) => seededEntry(index + 1)));
  const transport = attachTransport(core);
  try {
    const batch = await transport.eventsAfter({ sessionId: FAKE_SESSION_ID, savedCursor: 0, maxEntries: 10_000 });
    assert.equal(batch.entries.length, 40);
    const call = core.calls.find((entry) => entry.method === 'events_after');
    assert.equal(call?.body.max_entries, 256);
  } finally {
    await transport.close();
  }
});

test('wire failures stay distinguishable through the transport', async () => {
  const core = new FakeCore();
  core.seedSession([seededEntry(1)]);
  const transport = attachTransport(core);
  try {
    await transport.connect();
    const required = [
      'authentication',
      'grant_denied',
      'revoked',
      'execution_failed',
      'conflict',
      'gateway_unavailable',
      'stale_cursor',
    ];
    for (const code of required) {
      core.fail('events_after', code);
      await assert.rejects(
        transport.eventsAfter({ sessionId: FAKE_SESSION_ID, savedCursor: 0, maxEntries: 1 }),
        (error: unknown) => {
          assert.ok(isGatewayError(error));
          assert.equal(error.code, code);
          assert.equal(error.method, 'events_after');
          return true;
        },
      );
    }
    await assert.rejects(
      transport.getDetail({ sessionId: FAKE_SESSION_ID, detailRef: 'missing-detail' }),
      (error: unknown) => isGatewayError(error) && error.code === 'not_found',
    );
    const slow = attachTransport(new FakeCore({ delayMs: { lookup: 200 } }));
    try {
      await assert.rejects(
        slow.lookup({ requestId: 'slow-1' }, { timeoutMs: 5 }),
        (error: unknown) => isGatewayError(error) && error.code === 'timeout',
      );
    } finally {
      await slow.close();
    }
  } finally {
    await transport.close();
  }
});

test('connect fails with unsupported_capability when a required name is rejected', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core, { capabilities: ['native_api', 'fixture.extra'] });
  try {
    await assert.rejects(transport.connect(), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'unsupported_capability');
      return true;
    });
    assert.equal(transport.state, 'disconnected');
  } finally {
    await transport.close();
  }
});

test('a dropped link fails the pending call with disconnected and cancels nothing', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  try {
    await transport.createSession({ requestId: 'req-keep-1', workspaceId: 'w', profileJson: '{}' });
    core.dropNext('lookup');
    await assert.rejects(transport.lookup({ requestId: 'req-keep-1' }), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'disconnected');
      return true;
    });
    assert.equal(transport.state, 'disconnected');
    // A disconnect is not a cancellation: Core keeps the record and no cancel
    // method was invented on the wire.
    assert.equal(core.records.has('req-keep-1'), true);
    assert.equal(core.calls.some((call) => call.method === 'cancel'), false);
    const reconnected = await transport.createSession({ requestId: 'req-keep-2', workspaceId: 'w', profileJson: '{}' });
    assert.equal(reconnected.session_id, FAKE_SESSION_ID);
    assert.equal(transport.state, 'ready');
    const recovered = await transport.lookup({ requestId: 'req-keep-1' });
    assert.equal(recovered.kind, 'session_created');
  } finally {
    await transport.close();
  }
});

test('bounded in-flight calls return backpressure instead of queueing forever', async () => {
  const core = new FakeCore({ delayMs: { lookup: 60 } });
  const transport = attachTransport(core, { maxPendingCalls: 1 });
  try {
    await transport.connect();
    const first = transport.lookup({ requestId: 'req-a' });
    await assert.rejects(transport.lookup({ requestId: 'req-b' }), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'backpressure');
      return true;
    });
    await first;
  } finally {
    await transport.close();
  }
});

test('an owned Gateway announces readiness and is reaped on dispose', async () => {
  const transport = ownedTransport();
  const session = await transport.connect();
  const pid = transport.pid;
  assert.equal(transport.owned, true);
  assert.match(session.address ?? '', /^fake:\/\/gateway\//);
  assert.ok(pid !== undefined && pid > 0);
  const created = await transport.createSession({ requestId: 'owned-1', workspaceId: 'w', profileJson: '{}' });
  assert.equal(created.session_id, FAKE_SESSION_ID);
  await transport.close();
  assert.equal(transport.running, false);
  assert.equal(transport.state, 'closed');
  await waitUntilDead(pid);
});

test('a dying owned Gateway fails its pending call explicitly', async () => {
  const transport = ownedTransport({ env: { FAKE_GATEWAY_LOOKUP_DELAY_MS: '4000' } });
  try {
    await transport.connect();
    const pid = transport.pid;
    assert.ok(pid !== undefined);
    const pending = transport.lookup({ requestId: 'slow-1' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    process.kill(pid, 'SIGKILL');
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'disconnected');
      return true;
    });
    assert.equal(transport.state, 'disconnected');
    assert.equal(transport.running, false);
  } finally {
    await transport.close();
  }
});

test('an attached dispose detaches and leaves the external Gateway running', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  await transport.connect();
  await transport.close();
  assert.equal(core.detached, 1);
  assert.equal(transport.owned, false);
  assert.equal(transport.state, 'closed');
  const reply = await core.handle('{"method":"lookup","request_id":"nobody"}');
  assert.match(String(reply), /not_found/);
});

test('the ConnectionTransport adapter reports the negotiated identity', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  try {
    const ack = await transport.negotiate({ protocol: 'rovewire.r0', versions: [1], capabilities: ['native_api'] });
    assert.equal(ack.protocol, GATEWAY_PROTOCOL);
    assert.equal(ack.version, 1);
    assert.deepEqual(ack.capabilities, ['native_api', 'session_pull']);
    assert.equal(ack.requesterId, FAKE_IDENTITY);
    const attached = createAttachedGateway(new FakeCore());
    const anonymous = createGatewayTransport({
      attach: { open: () => attached.open() },
      requestTimeoutMs: 3_000,
      connectTimeoutMs: 3_000,
    });
    try {
      await assert.rejects(anonymous.negotiate({ protocol: 'rovewire.r0', versions: [1], capabilities: [] }), (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.equal(error.code, 'authentication');
        return true;
      });
    } finally {
      await anonymous.close();
    }
  } finally {
    await transport.close();
  }
});

test('the ConnectionTransport adapter maps submit and lookup onto the native calls', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  try {
    const ack = await transport.submit(
      {
        requestId: 'f'.repeat(32),
        workerId: 'b'.repeat(64),
        inputDigest: 'c'.repeat(64),
        capability: 'native_api',
        payload: { session_id: FAKE_SESSION_ID, prompt: 'hello' },
      },
      {},
    );
    assert.equal(ack.taskId.startsWith('00000000-0000-4000-8000-'), true);
    assert.equal(ack.cursor, '0');
    const receipt = await transport.lookupReceipt({ requestId: 'f'.repeat(32), workerId: 'b'.repeat(64) });
    const decoded = decodeLookupOutput(receipt.receipt, FAKE_IDENTITY);
    assert.equal(decoded.state, 'running');
    await assert.rejects(
      transport.submit(
        { requestId: 'e'.repeat(32), workerId: 'b'.repeat(64), inputDigest: 'c'.repeat(64), capability: 'native_api' },
        {},
      ),
      (error: unknown) => isGatewayError(error) && error.code === 'ingress_rejected',
    );
    for (const unsupported of [
      () => transport.cancel({ requestId: 'x'.repeat(32) }),
      () => transport.resumeEvents({ requestId: 'x'.repeat(32) }),
      () =>
        transport.fetchArtifact({ requestId: 'x'.repeat(32), artifactId: 'report', offset: 0, digest: 'a'.repeat(64) }),
    ]) {
      await assert.rejects(unsupported(), (error: unknown) => {
        assert.ok(isGatewayError(error));
        assert.equal(error.code, 'unsupported_capability');
        return true;
      });
    }
  } finally {
    await transport.close();
  }
});

test('receipts project Gateway lookups onto the canonical grammar', () => {
  assert.deepEqual(receiptForLookup({ kind: 'not_found', record: undefined }), { state: 'not_found' });
  assert.deepEqual(receiptForLookup({ kind: 'task', record: { task_id: FAKE_TASK_ID, state: 'completed' } }), {
    state: 'exited',
    taskId: FAKE_TASK_ID,
    exitCode: 0,
  });
  assert.deepEqual(receiptForLookup({ kind: 'task', record: { task_id: FAKE_TASK_ID, state: 'cancelled' } }), {
    state: 'exited',
    taskId: FAKE_TASK_ID,
    exitCode: 125,
  });
  assert.deepEqual(receiptForLookup({ kind: 'task', record: { task_id: FAKE_TASK_ID, state: 'running' } }), {
    state: 'running',
    taskId: FAKE_TASK_ID,
  });
  assert.deepEqual(
    receiptForLookup({ kind: 'task', record: { task_id: FAKE_TASK_ID, state: 'mystery' } }).state,
    'outcome_unknown',
  );
  assert.throws(
    () => receiptForLookup({ kind: 'session_created', record: { session_id: FAKE_SESSION_ID } }),
    (error: unknown) => isGatewayError(error) && error.code === 'protocol_error',
  );
});

test('a cancel recorded during a lookup keeps its intent and never cancels the task', async () => {
  // Equivalent of the PR #12 guarantee under the Gateway transport: a cancel
  // that arrives while a lookup is still in flight must not be lost, and the
  // recovered binding must still say requested=true with the peer's answer.
  const core = new FakeCore({ holdLookup: true });
  const transport = attachTransport(core);
  const store = new MemoryRequestStore();
  const client = createPeerClient({
    transport,
    store,
    capabilities: ['native_api', 'session_pull'],
    requesterId: FAKE_IDENTITY,
  });
  try {
    await client.negotiate();
    const submitted = await client.submit({
      workerId: 'b'.repeat(64),
      inputDigest: 'c'.repeat(64),
      capability: 'native_api',
      payload: { session_id: FAKE_SESSION_ID, prompt: 'Inspect.' },
    });
    const recovering = client.recover(submitted.requestId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await assert.rejects(client.cancel(submitted.requestId), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'unsupported_capability');
      return true;
    });
    const pendingBinding = await store.read(submitted.requestId);
    assert.equal(pendingBinding?.cancellation?.requested, true);
    core.releaseLookup();
    const recovered = await recovering;
    assert.notEqual(recovered, null);
    const binding = await store.read(submitted.requestId);
    assert.equal(binding?.cancellation?.requested, true);
    assert.equal(binding?.cancellation?.acknowledged, false);
    assert.equal(binding?.state, 'running');
    assert.notEqual(binding?.state, 'cancelled');
  } finally {
    await client.close();
  }
});

test('a failed connect against a pipe-holding descendant returns boundedly instead of waiting for close', async () => {
  // The fixture never announces readiness and leaves a grandchild holding the
  // inherited stdio pipes, so the child's `close` event never fires.
  const stuck = fileURLToPath(new URL('./fixtures/stuck-gateway.js', import.meta.url));
  const transport = createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [stuck],
    connectTimeoutMs: 250,
    shutdownTimeoutMs: 300,
  });
  const started = Date.now();
  try {
    await assert.rejects(transport.connect(), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'timeout');
      return true;
    });
    const elapsed = Date.now() - started;
    // connect timeout (250 ms) + failed-connect shutdown grace (500 ms) + margin.
    assert.ok(elapsed < 2_000, 'a failed connect must return boundedly, took ' + String(elapsed) + 'ms');
    assert.equal(transport.state, 'disconnected');
    assert.equal(transport.running, false);
  } finally {
    await transport.close();
  }
});
