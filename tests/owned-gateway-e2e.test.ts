import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';

import { detailId } from '../src/conversation-view.js';
import { GatewayTransport } from '../src/gateway-transport.js';
import { GATEWAY_CAPABILITIES, GATEWAY_PROTOCOL, GATEWAY_PROTOCOL_VERSIONS, type SessionLogEntry } from '../src/gateway-wire.js';
import { MemoryReplicaStore, SessionReplica } from '../src/session-replica.js';
import { repositoryRoot } from './support/paths.js';

const target = join(repositoryRoot(), '.test-dist', 'rust-gateway-target', 'debug');
const bridge = join(target, 'rovewire-gateway-bridge');
const options = {
  skip: process.env.ROVEWIRE_RUN_OWNED_E2E !== '1' && 'build the Rust Gateway and set ROVEWIRE_RUN_OWNED_E2E=1',
  timeout: 40_000,
};
const profileJson = JSON.stringify({
  schema: 'roverire.agent-profile.v1',
  software: 'dsh-lab',
  permissions: { workspace_write: false, network: false, approval_policy: 'never' },
});
const negotiation = { protocol: GATEWAY_PROTOCOL, versions: GATEWAY_PROTOCOL_VERSIONS, capabilities: GATEWAY_CAPABILITIES };

function owned(t: TestContext, binary: string, gated = false) {
  assert.equal(process.platform, 'linux', 'the owned fixture is built for Linux/WSL');
  const directory = mkdtempSync(join(repositoryRoot(), '.test-dist', 'owned-gateway-e2e-'));
  const release = (): void => writeFileSync(join(directory, 'release'), '');
  const transportOptions = {
    gatewayCommand: bridge,
    gatewayArgs: [join(target, binary), join(directory, 'gateway.json'), join(directory, 'requester.json')],
    ...(gated ? { env: { ROVEWIRE_OWNED_TEST_GATE: directory } } : {}),
  };
  const pids: number[] = [];
  const transports: GatewayTransport[] = [];
  t.after(async () => {
    try {
      release();
      await Promise.all(transports.map((transport) => transport.close()));
      for (const pid of pids) await assertReaped(pid);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const identity = execFileSync(bridge, ['prepare', directory, 'fixture'], { encoding: 'utf8' }).trim();
  function open(): GatewayTransport {
    const transport = new GatewayTransport({
      ...transportOptions, identity,
      onDiagnostic: (line) => {
        const announced = /^Owned Gateway pid=(\d+)$/.exec(line);
        if (announced !== null) pids.push(Number(announced[1]));
        if (line.startsWith('Error:')) t.diagnostic(line);
      },
    });
    transports.push(transport);
    return transport;
  }
  return { directory, identity, transport: open(), open, pids, release };
}

async function assertReaped(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!existsSync('/proc/' + pid)) return;
    await delay(10);
  }
  assert.fail('process ' + pid + ' was not reaped: ' + readFileSync('/proc/' + pid + '/status', 'utf8'));
}

async function waitForAdmission(directory: string): Promise<string> {
  const admitted = join(directory, 'admitted');
  for (let attempt = 0; attempt < 500 && !existsSync(admitted); attempt += 1) await delay(10);
  return readFileSync(admitted, 'utf8');
}

async function createSession(transport: GatewayTransport) {
  return await transport.createSession({ requestId: 'create', workspaceId: 'fixture', profileJson });
}

async function assertOwnedPids(transport: GatewayTransport, pids: readonly number[]): Promise<[number, number]> {
  // Readiness and the PID announcement arrive over independent pipes.
  for (let attempt = 0; attempt < 100 && pids.length === 0; attempt += 1) await delay(10);
  const gateway = pids[0];
  const pid = transport.pid;
  assert.ok(pid !== undefined && gateway !== undefined);
  assert.notEqual(pid, gateway);
  assert.match(readFileSync('/proc/' + gateway + '/status', 'utf8'), new RegExp('^PPid:\\s+' + pid + '$', 'm'));
  return [pid, gateway];
}

test('owned bridge interoperates with the stock rovewire-gateway executable', options, async (t) => {
  const { transport, identity, pids } = owned(t, 'rovewire-gateway');
  const hello = await transport.negotiate(negotiation);
  assert.equal(hello.requesterId, identity);
  assert.deepEqual(hello.capabilities, ['native_api', 'session_pull']);
  const children = await assertOwnedPids(transport, pids);
  const { session_id: sessionId } = await createSession(transport);
  assert.equal((await transport.lookup({ requestId: 'create' })).kind, 'session_created');
  await assert.rejects(
    transport.submitTurn({ requestId: 'stock-turn', sessionId, prompt: 'stock CLI has no executor' }),
    { code: 'gateway_unavailable' },
  );
  assert.equal((await transport.lookup({ requestId: 'stock-turn' })).kind, 'not_found');
  await transport.close();
  for (const pid of children) await assertReaped(pid);
  t.diagnostic('stock bridge and Gateway reaped: ' + children.join(', '));
});

test('real-owned Gateway, SQLite and HostAdapter execute the seven Native APIs', options, async (t) => {
  const { transport, identity, pids } = owned(t, 'rovewire-gateway-fixture');
  const hello = await transport.negotiate(negotiation);
  assert.equal(hello.requesterId, identity);
  assert.deepEqual(hello.capabilities, ['native_api', 'session_pull']);
  const children = await assertOwnedPids(transport, pids);
  const session = await createSession(transport);
  assert.equal(session.owner, identity);
  const sessionId = session.session_id;
  const prompts = ['first inventory request', 'second inventory request'];
  const taskIds: string[] = [];
  for (const [index, prompt] of prompts.entries()) {
    const outcome = await transport.submitTurn({ requestId: 'turn-' + index, sessionId, prompt });
    assert.equal(outcome.state, 'completed');
    assert.ok(outcome.attempt_id);
    taskIds.push(outcome.task_id);
  }
  assert.equal(new Set(taskIds).size, 2);

  const pulled: SessionLogEntry[] = [];
  let cursor = 0;
  for (;;) {
    const batch = await transport.eventsAfter({ sessionId, savedCursor: cursor, maxEntries: 3 });
    if (batch.entries.length === 0) {
      assert.equal(batch.latestCursor, cursor);
      break;
    }
    assert.ok(pulled.length < 40);
    for (const entry of batch.entries) {
      assert.equal(entry.session_cursor, ++cursor);
      pulled.push(entry);
    }
    await transport.ackCursor({ sessionId, cursor });
  }
  assert.deepEqual(pulled.filter((entry) => entry.event_kind === 'user_input').map((entry) => entry.payload),
    prompts.map((text) => ({ text })));

  const pages: SessionLogEntry[] = [];
  let afterCursor = 0;
  let pageCount = 0;
  for (;;) {
    const page = await transport.getSessionSnapshot({ sessionId, afterCursor, maxEntries: 2 });
    pages.push(...page.log);
    assert.equal(page.snapshotCursor, cursor);
    assert.deepEqual(page.tasks.map((task) => task.state), ['completed', 'completed']);
    afterCursor = page.nextCursor;
    pageCount += 1;
    if (!page.hasMore) break;
    assert.ok(pageCount <= cursor);
  }
  assert.ok(pageCount > 1);
  assert.deepEqual(pages, pulled);

  const ref = pulled.map(detailId).find((id) => id !== undefined);
  assert.ok(ref?.startsWith('sha256/'));
  assert.ok(ref !== undefined);
  const { content } = await transport.getDetail({ sessionId, detailRef: ref });
  assert.match(content, /alpha\.txt/);
  assert.equal(createHash('sha256').update(content).digest('hex'), ref.slice('sha256/'.length));
  const replica = new SessionReplica({ store: new MemoryReplicaStore(), transport });
  const sha256 = ref.slice('sha256/'.length);
  assert.deepEqual(await replica.detail(sessionId, { id: ref, sha256 }), { state: 'verified', content, sha256 });

  const lookup = await transport.lookup({ requestId: 'turn-1' });
  assert.equal(lookup.kind, 'task');
  assert.equal(lookup.record?.task_id, taskIds[1]);
  assert.equal(lookup.record?.state, 'completed');
  await transport.close();
  for (const pid of children) await assertReaped(pid);
  t.diagnostic('real Core cursor=' + cursor + ', snapshot pages=' + pageCount + ', reaped=' + children.join(', '));
});

test('disconnect drops the reply while admitted Core work drains and is recoverable on reconnect', options, async (t) => {
  const { directory, transport, pids, release } = owned(t, 'rovewire-gateway-fixture', true);
  const { session_id: sessionId } = await createSession(transport);
  const children = await assertOwnedPids(transport, pids);
  const submission = transport.submitTurn({ requestId: 'held-turn', sessionId, prompt: 'disconnect after admission' });
  const dropped = assert.rejects(submission, { code: 'disconnected' });
  void dropped.catch(() => {});
  const attemptId = await waitForAdmission(directory);
  const disconnecting = transport.disconnect();
  try {
    await dropped;
    assert.equal(transport.state, 'disconnected');
    assert.ok(existsSync('/proc/' + children[1]), 'the Gateway is still draining the admitted turn');
  } finally {
    release();
    await disconnecting;
  }
  for (const pid of children) await assertReaped(pid);
  const recovered = await transport.lookup({ requestId: 'held-turn' });
  assert.equal(recovered.kind, 'task');
  assert.equal(recovered.record?.state, 'completed');
  const snapshot = await transport.getSessionSnapshot({ sessionId });
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0]?.attempts.length, 1);
  assert.equal(snapshot.tasks[0]?.attempts[0]?.attempt_id, attemptId);
  assert.equal(snapshot.tasks[0]?.attempts[0]?.outcome, 'completed');
  await transport.close();
  t.diagnostic('admitted attempt completed under the same attempt ID after the stdio link closed');
});

test('a timed-out native reply cannot be consumed by the next stdio caller', options, async (t) => {
  const { directory, transport, pids, release } = owned(t, 'rovewire-gateway-fixture', true);
  const { session_id: sessionId } = await createSession(transport);
  const children = await assertOwnedPids(transport, pids);
  const timedOut = assert.rejects(
    transport.submitTurn({ requestId: 'slow-turn', sessionId, prompt: 'deferred reply' }, { timeoutMs: 500 }),
    { code: 'timeout' },
  );
  void timedOut.catch(() => {});
  await waitForAdmission(directory);
  await timedOut;
  const lookup = transport.lookup({ requestId: 'slow-turn' });
  release();
  assert.equal((await lookup).record?.state, 'completed');
  await transport.close();
  for (const pid of children) await assertReaped(pid);
});
