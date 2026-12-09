/**
 * TEST-ONLY requester/native-conversation coverage for a Pi-shaped host.
 *
 * The fixture in `tests/support/host-session-fixture.ts` is local and
 * unexported. Nothing here claims the host-session wire/Core capability is
 * approved or that a real Pi host is integrated. These tests drive the
 * production `RovewireConnect`, `SessionReplica`, and `presentConversation`
 * surface over a synthetic, isolated Pi-shaped stream.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GatewayError } from '../src/gateway-wire.js';
import { MemoryReplicaStore, SessionReplica } from '../src/session-replica.js';
import { RovewireConnect } from '../src/rovewire-connect.js';
import {
  coreSessionId, HostSessionGateway, HostSessionReplicaTransport, PI_FIXTURE_DEVICE,
  PI_FIXTURE_PRESET, PiHostSessionFixture, toolRows, visibleText,
} from './support/host-session-fixture.js';

async function existing(host: PiHostSessionFixture, nativeSessionId = 'pi-session-history') {
  const opened = await host.requester().open(nativeSessionId);
  await opened.conversation.refresh();
  return opened;
}

async function created(host: PiHostSessionFixture) {
  const { connect } = host.requester();
  const conversation = await connect.open().create({
    deviceId: PI_FIXTURE_DEVICE.id,
    workspaceId: 'pi-workspace',
    presetId: PI_FIXTURE_PRESET.id,
  });
  await conversation.refresh();
  return conversation;
}

test('a Pi catalog groups by workspace and keeps unregistered sessions separate', async () => {
  const host = new PiHostSessionFixture();
  const groups = host.groupedCatalog();

  assert.deepEqual(groups.map((group) => group.workspace.id), ['pi-workspace', 'pi-readonly', '__unregistered']);
  assert.deepEqual(groups[0]?.sessions.map((session) => session.nativeSessionId), ['pi-session-history']);
  assert.equal(groups[0]?.sessions[0]?.workspaceId, 'pi-workspace');
  assert.equal(groups[0]?.sessions[0]?.title, 'Existing Pi history');
  assert.deepEqual(groups[1]?.sessions.map((session) => session.nativeSessionId), ['pi-session-readonly']);
  assert.equal(groups[1]?.workspace.canCreate, false);
  assert.deepEqual(groups[2]?.sessions.map((session) => session.nativeSessionId), ['pi-session-orphan']);
  assert.equal(groups[2]?.workspace.canCreate, false);

  const state = host.uiState();
  assert.equal(state.hostSessions, true);
  assert.deepEqual(state.device.workspaces.map((workspace) => workspace.id),
    ['pi-workspace', 'pi-readonly', '__unregistered']);
  assert.equal(state.sessions.filter((session) => session.workspaceId === 'pi-workspace').length, 1);
  assert.equal(state.sessions.filter((session) => session.workspaceId === 'pi-readonly').length, 1);
  assert.equal(state.sessions.filter((session) => session.workspaceId === '__unregistered').length, 1);
});

test('history has one unique visible marker and never publishes the private marker', async () => {
  const host = new PiHostSessionFixture();
  const { conversation } = await existing(host);
  const view = await conversation.read();

  assert.equal(view.rows.filter((row) => row.kind === 'user' && row.text === host.historyMarker).length, 1);
  assert.equal(view.rows.filter((row) => row.kind === 'agent' && row.text.includes('Prior Pi answer')).length, 1);
  assert.equal(visibleText(view).includes(host.privateMarker), false);
  assert.equal(view.rows.some((row) => row.kind === 'host'), false);
  assert.equal(view.confirmedCursor, 3);
});

test('authorized create succeeds, denied create changes no inventory', async () => {
  const host = new PiHostSessionFixture();
  const { connect } = host.requester();
  const screen = connect.open();
  const before = host.sessionIds().length;

  const conversation = await screen.create({
    deviceId: PI_FIXTURE_DEVICE.id,
    workspaceId: 'pi-workspace',
    presetId: PI_FIXTURE_PRESET.id,
  });
  assert.ok(conversation.sessionId);
  assert.equal(host.sessionIds().length, before + 1);
  assert.equal((await conversation.read()).rows.length, 0);

  await assert.rejects(
    screen.create({ deviceId: PI_FIXTURE_DEVICE.id, workspaceId: 'pi-readonly', presetId: PI_FIXTURE_PRESET.id }),
    (error: unknown) => error instanceof GatewayError && error.code === 'grant_denied',
  );
  assert.equal(host.sessionIds().length, before + 1);
  assert.equal(host.executions, 0);
});

test('slow text and a running tool are visible before settle, then one final text and one result remain', async () => {
  const host = new PiHostSessionFixture();
  const conversation = await created(host);

  await conversation.submit('slow fixture instruction');
  host.progress('paired', conversation.sessionId);
  const live = host.present(conversation.sessionId, true);
  assert.equal(live.rows.some((row) => row.kind === 'agent' && row.text === 'Draft text visible before settle'), true);
  const running = live.rows.find((row) => row.kind === 'tool');
  assert.ok(running?.kind === 'tool');
  assert.equal(running.status, 'running');
  assert.equal(running.summary, 'Running a side-effect-free fixture command');

  host.settle('paired', conversation.sessionId, 'Final Pi answer');
  await conversation.refresh();
  const settled = await conversation.read();
  assert.deepEqual(settled.rows.flatMap((row) => row.kind === 'agent' ? [row.text] : []), ['Final Pi answer']);
  assert.deepEqual(settled.rows.filter((row) => row.kind === 'tool').map((row) => row.status), ['completed']);
  assert.equal(visibleText(settled).includes('Draft text visible before settle'), false);
  assert.deepEqual(settled.tasks.map((task) => task.state), ['completed']);
});

test('two messages go into one native session with independent turns', async () => {
  const host = new PiHostSessionFixture();
  const conversation = await created(host);
  const opened = host.open('paired', 'pi-session-history');

  await conversation.submit('first message');
  host.settle('paired', conversation.sessionId, 'First final');
  await conversation.refresh();
  await conversation.submit('second message');
  host.settle('paired', conversation.sessionId, 'Second final');
  await conversation.refresh();

  const view = await conversation.read();
  assert.deepEqual(view.rows.flatMap((row) => row.kind === 'user' ? [row.text] : []),
    ['first message', 'second message']);
  assert.deepEqual(view.rows.flatMap((row) => row.kind === 'agent' ? [row.text] : []),
    ['First final', 'Second final']);
  assert.equal(view.tasks.length, 2);
  assert.equal(host.turnRequests().length, 2);
  assert.equal(new Set(host.turnRequests().map((record) => record.requestId)).size, 2);
  assert.notEqual(host.turnRequests()[0]?.taskId, host.turnRequests()[1]?.taskId);
  assert.equal(host.executions, 2);
  assert.equal(host.sessionIds().includes(opened.nativeSessionId), true);
  assert.equal(conversation.workspaceId, 'pi-workspace');
});

test('reconnect starts from zero and cannot duplicate the final text or tool result', async () => {
  const host = new PiHostSessionFixture();
  const conversation = await created(host);
  await conversation.submit('reconnect instruction');
  host.progress('paired', conversation.sessionId);
  host.settle('paired', conversation.sessionId, 'Reconnect final');
  await conversation.refresh();
  const first = await conversation.read();

  const summary = host.catalog().sessions.find((session) => session.sessionId === conversation.sessionId);
  assert.ok(summary);
  const gateway = new HostSessionGateway(host);
  const replica = new SessionReplica({
    store: new MemoryReplicaStore(),
    transport: new HostSessionReplicaTransport(host),
  });
  const reconnected = new RovewireConnect(gateway, replica, PI_FIXTURE_DEVICE, [PI_FIXTURE_PRESET])
    .openExisting(conversation.sessionId, {
      workspaceId: 'pi-workspace', createdAt: summary.createdAt, presetId: PI_FIXTURE_PRESET.id,
    });
  await reconnected.refresh();
  const second = await reconnected.read();

  assert.deepEqual(second.rows, first.rows);
  assert.equal(second.rows.filter((row) => row.kind === 'agent' && row.text === 'Reconnect final').length, 1);
  assert.equal(second.rows.filter((row) => row.kind === 'tool' && row.status === 'completed').length, 1);
  assert.equal(second.confirmedCursor, first.confirmedCursor);
  await reconnected.refresh();
  const third = await reconnected.read();
  assert.equal(third.rows.length, first.rows.length);
  assert.equal(third.confirmedCursor, first.confirmedCursor);
  assert.equal(host.executions, 1);
});

test('detail is verified for the owning session and refused for another session or revoked peer', async () => {
  const host = new PiHostSessionFixture();
  const conversation = await created(host);
  await conversation.submit('detail instruction');
  host.settle('paired', conversation.sessionId, 'Detail final');
  await conversation.refresh();
  const view = await conversation.read();
  const tool = toolRows(view)[0];
  assert.ok(tool?.kind === 'tool' && tool.hasDetail);

  const detail = await conversation.expandDetail(tool.cursor);
  assert.equal(detail.state, 'verified');
  assert.match(detail.content, /fixture tool result/);
  const sha256 = createHash('sha256').update(detail.content).digest('hex');
  assert.equal(detail.sha256, sha256);
  const ref = 'sha256/' + sha256;

  const other = host.open('paired', 'pi-session-history');
  assert.throws(() => host.detail('paired', other.sessionId, ref),
    (error: unknown) => error instanceof GatewayError && error.code === 'not_found');
  assert.throws(() => host.detail('revoked', conversation.sessionId, ref),
    (error: unknown) => error instanceof GatewayError && error.code === 'revoked');

  host.denyRead(conversation.sessionId);
  assert.throws(() => host.detail('paired', conversation.sessionId, ref),
    (error: unknown) => error instanceof GatewayError && error.code === 'grant_denied');
  const deniedReplica = new SessionReplica({
    store: new MemoryReplicaStore(),
    transport: new HostSessionReplicaTransport(host),
  });
  await assert.rejects(deniedReplica.pull(conversation.sessionId));
});

test('a lost receipt recovers by lookup and same-ID retry without a second execution', async () => {
  const host = new PiHostSessionFixture({ dropNextReceipt: true });
  const { conversation } = await existing(host);

  await assert.rejects(conversation.submit('lost receipt instruction'),
    (error: unknown) => error instanceof GatewayError && error.code === 'timeout');
  assert.equal(host.executions, 1);
  const request = host.turnRequests()[0];
  assert.ok(request);

  const recovered = await conversation.recoverTurn();
  assert.equal(recovered?.state, 'running');
  assert.equal(recovered?.task_id, request.taskId);
  assert.equal(host.executions, 1);

  const replay = host.submit('paired', conversation.sessionId, request.requestId, request.prompt);
  assert.equal(replay.task_id, request.taskId);
  assert.equal(replay.attempt_id, request.attemptId);
  assert.equal(host.executions, 1);
  assert.equal(host.deduplicated, 1);

  host.settle('paired', conversation.sessionId, 'Recovered final');
  const lookup = host.lookup('paired', request.requestId);
  assert.equal(lookup.kind, 'task');
  assert.equal(lookup.record?.state, 'completed');
  await conversation.refresh();
  const view = await conversation.read();
  assert.equal(view.rows.filter((row) => row.kind === 'user' && row.text === 'lost receipt instruction').length, 1);
  assert.equal(view.rows.filter((row) => row.kind === 'agent' && row.text === 'Recovered final').length, 1);
});

test('identical text in two submissions creates two requests and two executions', async () => {
  const host = new PiHostSessionFixture();
  const conversation = await created(host);

  await conversation.submit('intentionally identical');
  host.settle('paired', conversation.sessionId, 'First identical final');
  await conversation.refresh();
  await conversation.submit('intentionally identical');
  host.settle('paired', conversation.sessionId, 'Second identical final');
  await conversation.refresh();

  const requests = host.turnRequests();
  assert.equal(requests.length, 2);
  assert.equal(new Set(requests.map((record) => record.requestId)).size, 2);
  assert.equal(new Set(requests.map((record) => record.taskId)).size, 2);
  assert.equal(host.executions, 2);
  const view = await conversation.read();
  assert.equal(view.rows.filter((row) => row.kind === 'user' && row.text === 'intentionally identical').length, 2);
  assert.equal(view.rows.filter((row) => row.kind === 'agent').length, 2);
});

test('busy refuses a second write and cancellation is explicitly unsupported without evidence', async () => {
  const host = new PiHostSessionFixture();
  const { conversation } = await existing(host);

  await conversation.submit('busy instruction');
  assert.equal(host.executions, 1);
  await assert.rejects(conversation.submit('second instruction'), { code: 'backpressure' });
  assert.throws(() => host.submit('paired', conversation.sessionId, 'fixture-request-2', 'second instruction'),
    (error: unknown) => error instanceof GatewayError && error.code === 'busy');
  assert.equal(host.executions, 1);
  assert.equal((await conversation.read()).rows.filter((row) => row.kind === 'user' && row.text === 'second instruction').length, 0);

  const attempt = host.turnRequests()[0];
  assert.ok(attempt);
  assert.deepEqual(host.cancel('paired', conversation.sessionId, attempt.attemptId), { status: 'unsupported' });
  assert.equal(host.executions, 1);
});

test('unpaired, revoked, and disabled peers see nothing and execute nothing', async () => {
  for (const peer of ['unpaired', 'revoked', 'disabled'] as const) {
    const host = new PiHostSessionFixture();
    const sessionId = coreSessionId('pi-session-history');
    assert.throws(() => host.catalog(peer), (error: unknown) => error instanceof GatewayError);
    assert.throws(() => host.uiState(peer), (error: unknown) => error instanceof GatewayError);
    assert.throws(() => host.submit(peer, sessionId, 'fixture-request-' + peer, 'should not run'),
      (error: unknown) => error instanceof GatewayError);
    assert.equal(host.executions, 0);
    assert.equal(host.turnRequests().length, 0);
  }
});

test('an unavailable or unsupported host fails closed instead of returning an empty catalog', async () => {
  const host = new PiHostSessionFixture();

  host.setAvailability('unavailable');
  assert.throws(() => host.catalog(), (error: unknown) => error instanceof GatewayError && error.code === 'gateway_unavailable');
  assert.throws(() => host.uiState(), (error: unknown) => error instanceof GatewayError && error.code === 'gateway_unavailable');

  host.setAvailability('unsupported');
  assert.throws(() => host.catalog(), (error: unknown) => error instanceof GatewayError && error.code === 'unsupported_capability');
  assert.throws(() => host.uiState(), (error: unknown) => error instanceof GatewayError && error.code === 'unsupported_capability');
});