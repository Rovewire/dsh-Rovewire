/**
 * Host-session requester integration tests.
 *
 * Every test drives the REAL `GatewayTransport` (framing, Hello negotiation,
 * reply parsing, capability gating) attached to a scripted Gateway that speaks
 * the native/host wire contract, plus the REAL `SessionReplica` for the durable
 * suffix. So the semantics below are exercised end to end, not against a mock
 * of the requester.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GatewayTransport } from '../src/gateway-transport.js';
import { GatewayError } from '../src/gateway-wire.js';
import { HostSessionRequester, hostStatusForError } from '../src/host-session.js';
import { MemoryReplicaStore, SessionReplica } from '../src/session-replica.js';
import { ScriptedHostGateway } from './support/scripted-host-gateway.js';

const HOST = 'instance-1:adapter';

/** Minimal valid host profile; Core rejects an untyped `{}` before dispatch. */
function profileFor(workspaceId: string): string {
  return JSON.stringify({ schema: 'rovewire.agent-profile.v1', workspace_id: workspaceId });
}

function harness(gateway: ScriptedHostGateway, options: { hostSessions?: boolean; enabled?: boolean } = {}) {
  const transport = new GatewayTransport({
    attach: gateway.attach(),
    hostSessions: options.hostSessions ?? true,
    connectTimeoutMs: 3000,
    requestTimeoutMs: 3000,
  });
  const replica = new SessionReplica({ store: new MemoryReplicaStore(), transport });
  const requester = new HostSessionRequester(transport, replica, { enabled: options.enabled ?? true });
  return { transport, replica, requester };
}

function seedHistory(gateway: ScriptedHostGateway, nativeSessionId = 'pi-history', workspaceId = 'pi-workspace'): void {
  gateway.seed({
    nativeSessionId,
    workspaceId,
    title: 'Existing Pi history',
    history: [
      ['user_input', { text: 'history-marker-unique' }],
      ['agent_output', { text: 'prior answer' }],
      ['host.event', {
        optional: true, host: 'pi', event: 'pi.private_context.v1', render_hint: 'omit',
        summary: { private: 'private-marker-never-shown' },
      }],
    ],
  });
}

// --------------------------------------------------------------------- A

test('capability absent: unavailable with no catalog call and no empty list', async () => {
  const gateway = new ScriptedHostGateway({ supportsHost: false });
  const { requester } = harness(gateway);

  const described = await requester.describe();
  assert.equal(described.status.kind, 'unavailable');
  assert.deepEqual(described.hosts, []);

  const catalog = await requester.catalog();
  assert.equal(catalog.status.kind, 'unavailable');
  assert.deepEqual(catalog.groups, []);
  assert.equal(gateway.hostDescribeCalls, 0);
  assert.equal(gateway.hostCatalogCalls, 0);
});

test('capability present with zero hosts is distinct from unavailable', async () => {
  const gateway = new ScriptedHostGateway({ zeroHosts: true });
  const { requester } = harness(gateway);

  assert.equal(await requester.capabilityNegotiated(), true);
  const described = await requester.describe();
  assert.equal(described.status.kind, 'no_hosts');
  assert.deepEqual(described.hosts, []);
  assert.equal(gateway.hostDescribeCalls, 1);

  const catalog = await requester.catalog();
  assert.equal(catalog.status.kind, 'ready');
  assert.deepEqual(catalog.groups, []);
});

test('old DSH that never offers the capability cannot receive host sessions', async () => {
  // hostSessions:false => Hello optional list is empty, so a conforming acceptor
  // cannot select host_session_v1 even though it supports it.
  const gateway = new ScriptedHostGateway({ supportsHost: true });
  const { transport, requester } = harness(gateway, { hostSessions: false });

  const session = await transport.connect();
  assert.equal(session.capabilities.includes('host_session_v1'), false);
  const described = await requester.describe();
  assert.equal(described.status.kind, 'unavailable');
  assert.equal(gateway.hostDescribeCalls, 0);
});

test('forced host operation on a link without the capability is unsupported_capability', async () => {
  const gateway = new ScriptedHostGateway({ supportsHost: false });
  const { transport } = harness(gateway, { hostSessions: false });
  await assert.rejects(
    transport.hostDescribe(),
    (error: unknown) => error instanceof GatewayError && error.code === 'unsupported_capability',
  );
});

// --------------------------------------------------------------------- B

test('catalog groups by workspace with three independent authorities', async () => {
  const gateway = new ScriptedHostGateway();
  seedHistory(gateway);
  gateway.seed({ nativeSessionId: 'pi-continue', workspaceId: 'pi-continue-only', title: 'Continue only', history: [] });
  gateway.seed({ nativeSessionId: 'pi-orphan', workspaceId: 'pi-nowhere', title: 'Orphan', history: [] });
  const { requester } = harness(gateway);

  const catalog = await requester.catalog();
  assert.equal(catalog.status.kind, 'ready');
  const byId = new Map(catalog.groups.map((group) => [group.workspaceId, group]));
  assert.equal(byId.get('pi-workspace')?.canCreate, true);
  assert.equal(byId.get('pi-continue-only')?.canCreate, false);
  assert.equal(byId.get('pi-continue-only')?.canContinue, true);
  assert.equal(byId.get('pi-read-only')?.canContinue, false);
  assert.equal(byId.get('__unregistered')?.sessions[0]?.nativeSessionId, 'pi-orphan');
});

test('continuing works when creation is denied; creation is refused when only continuation is granted', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-continue', workspaceId: 'pi-continue-only', title: 'Continue only', history: [['user_input', { text: 'x' }]] });
  const { requester } = harness(gateway);

  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-continue', mode: 'continue', workspaceId: 'pi-continue-only' });
  assert.equal(opened.status.kind, 'ready');
  assert.ok(opened.conversation);

  const created = await requester.create({ hostRef: HOST, workspaceId: 'pi-continue-only', profileJson: profileFor('pi-continue-only') });
  assert.equal(created.status.kind, 'grant_denied');
});

test('a read-only workspace denies continuation and creation', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-ro', workspaceId: 'pi-read-only', title: 'Read only', history: [] });
  const { requester } = harness(gateway);

  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-ro', mode: 'continue', workspaceId: 'pi-read-only' });
  assert.equal(opened.status.kind, 'grant_denied');

  const created = await requester.create({ hostRef: HOST, workspaceId: 'pi-read-only', profileJson: profileFor('pi-read-only') });
  assert.equal(created.status.kind, 'grant_denied');
});

test('create makes exactly one native session and is idempotent on request id', async () => {
  const gateway = new ScriptedHostGateway();
  const { requester } = harness(gateway);

  const first = await requester.create({ hostRef: HOST, workspaceId: 'pi-workspace', profileJson: profileFor('pi-workspace'), requestId: 'create-1' });
  assert.equal(first.status.kind, 'ready');
  assert.ok(first.conversation);
  const second = await requester.create({ hostRef: HOST, workspaceId: 'pi-workspace', profileJson: profileFor('pi-workspace'), requestId: 'create-1' });
  assert.equal(second.detail?.sessionId, first.detail?.sessionId);
});

test('bounded import resumes with next_import_after until has_more is false', async () => {
  const gateway = new ScriptedHostGateway({ pageSize: 2 });
  gateway.seed({
    nativeSessionId: 'pi-import',
    workspaceId: 'pi-workspace',
    title: 'Import',
    history: [
      ['user_input', { text: 'm1' }],
      ['user_input', { text: 'm2' }],
      ['user_input', { text: 'm3' }],
      ['user_input', { text: 'm4' }],
      ['user_input', { text: 'm5' }],
    ],
  });
  const { requester } = harness(gateway);

  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-import', mode: 'read', workspaceId: 'pi-workspace' });
  assert.equal(opened.status.kind, 'ready');
  assert.equal(opened.detail?.import?.hasMore, false);
  // 5 entries at 2 per page = 3 pages; each page is one host_bind.
  assert.equal(gateway.hostBindCalls, 3);

  const conversation = opened.conversation;
  assert.ok(conversation);
  await conversation.refresh();
  const view = await conversation.read();
  assert.equal(view.durable.confirmedCursor, 5);
  assert.equal(view.durable.rows.filter((row) => row.kind === 'user').length, 5);
});

test('an explicit import gap renders as a gap, not continuous history', async () => {
  const gateway = new ScriptedHostGateway({ gapMode: true });
  gateway.seed({ nativeSessionId: 'pi-gap', workspaceId: 'pi-workspace', title: 'Gap', history: [['user_input', { text: 'a' }], ['user_input', { text: 'b' }]] });
  const { requester } = harness(gateway);

  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-gap', mode: 'read', workspaceId: 'pi-workspace' });
  assert.equal(opened.status.kind, 'ready');
  assert.equal(opened.detail?.adaptationComplete, false);
  assert.equal(opened.detail?.gaps.length, 1);
  assert.equal(opened.detail?.gaps[0]?.kind, 'adaptation_gap');
});

test('busy returns session_busy with no double write; a lost reply retries the same id', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-busy', workspaceId: 'pi-workspace', title: 'Busy', history: [] });
  const { requester } = harness(gateway);

  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-busy', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation = opened.conversation;
  assert.ok(conversation);

  const first = await conversation.submit('first instruction', { requestId: 'turn-1' });
  // A retry of the same request id resolves the original admission, not a second run.
  const replay = await conversation.submit('first instruction', { requestId: 'turn-1' });
  assert.equal(replay.task_id, first.task_id);
  assert.equal(replay.attempt_id, first.attempt_id);

  // A new request id on a busy session is rejected with session_busy, no double write.
  await assert.rejects(conversation.submit('second instruction'), (error: unknown) =>
    error instanceof GatewayError && error.code === 'session_busy');

  const recovered = await conversation.recoverTurn();
  assert.equal(recovered?.task_id, first.task_id);

  await conversation.refresh();
  const view = await conversation.read();
  assert.equal(view.durable.rows.filter((row) => row.kind === 'user' && row.text === 'first instruction').length, 1);
  assert.equal(view.durable.rows.filter((row) => row.kind === 'user' && row.text === 'second instruction').length, 0);
});

test('identical text with different request ids is two independent submissions', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-dup', workspaceId: 'pi-workspace', title: 'Dup', history: [] });
  const { requester } = harness(gateway);
  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-dup', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation = opened.conversation;
  assert.ok(conversation);

  const a = await conversation.submit('same text', { requestId: 'r1' });
  gateway.settle('pi-dup', 'first final');
  await conversation.refresh();
  const b = await conversation.submit('same text', { requestId: 'r2' });
  assert.notEqual(a.task_id, b.task_id);
  await conversation.refresh();
  const view = await conversation.read();
  assert.equal(view.durable.rows.filter((row) => row.kind === 'user' && row.text === 'same text').length, 2);
});

test('distinct UI states: disabled host, unsupported operation, grant denied, session busy, outcome_unknown', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-state', workspaceId: 'pi-workspace', title: 'State', history: [] });
  const { requester } = harness(gateway);

  // Disabled: a host_ref the catalog no longer advertises.
  const disabled = await requester.open({ hostRef: 'instance-9:gone', nativeSessionId: 'pi-state', mode: 'read', workspaceId: 'pi-workspace' });
  assert.equal(disabled.status.kind, 'disabled');

  // Unsupported operation: the host advertises but lacks 'bind'.
  gateway.setHosts([{ hostRef: HOST, displayName: 'Pi host', operations: ['catalog', 'create', 'live', 'cancel'] }]);
  const unsupported = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-state', mode: 'read', workspaceId: 'pi-workspace' });
  assert.equal(unsupported.status.kind, 'unsupported_operation');

  // Grant denied: creation in a workspace without the create grant.
  gateway.setHosts([{ hostRef: HOST, displayName: 'Pi host', operations: ['catalog', 'bind', 'create', 'live', 'cancel'] }]);
  const denied = await requester.create({ hostRef: HOST, workspaceId: 'pi-continue-only', profileJson: profileFor('pi-continue-only') });
  assert.equal(denied.status.kind, 'grant_denied');

  // outcome_unknown surfaces as its own state.
  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-state', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation = opened.conversation;
  assert.ok(conversation);
  gateway.failNextSubmit('outcome_unknown');
  await assert.rejects(conversation.submit('ambiguous'), (error: unknown) => hostStatusForError(error).kind === 'outcome_unknown');
});

// --------------------------------------------------------------------- C

test('live text is an attempt-scoped draft and tool_started is a running row', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-live', workspaceId: 'pi-workspace', title: 'Live', history: [] });
  const { requester } = harness(gateway);
  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-live', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation = opened.conversation;
  assert.ok(conversation);

  await conversation.submit('stream please');
  const attemptId = gateway.attemptIdFor('pi-live');
  const toolCallId = gateway.toolCallIdFor('pi-live');
  assert.ok(attemptId && toolCallId);
  gateway.pushLive('pi-live', [
    { kind: 'text_delta', attemptId, text: 'partial draft ' },
    { kind: 'thinking_delta', attemptId, text: 'thinking separately' },
    { kind: 'text_delta', attemptId, text: 'continues' },
    { kind: 'tool_started', attemptId, toolCallId, status: 'running', text: 'Reading the workspace' },
  ]);

  const view = await conversation.pollLive();
  const draft = view.drafts.find((entry) => entry.attemptId === attemptId);
  assert.equal(draft?.kind, 'agent');
  assert.equal(draft?.text, 'partial draft continues');
  assert.equal(view.drafts.find((entry) => entry.kind === 'reasoning')?.text, 'thinking separately');
  const running = view.runningTools.find((entry) => entry.toolCallId === toolCallId);
  assert.equal(running?.status, 'running');

  gateway.pushLive('pi-live', [{ kind: 'tool_finished', attemptId, toolCallId, status: 'completed' }]);
  await conversation.refresh({ reconnect: false });
  const between = await conversation.pollLive();
  assert.equal(between.drafts[0]?.text, 'partial draft continues');
  assert.deepEqual(between.runningTools, []);

  gateway.pushLive('pi-live', [
    { kind: 'run_settled', attemptId },
    { kind: 'tool_started', attemptId, toolCallId, status: 'running' },
  ]);
  const settled = await conversation.pollLive();
  assert.deepEqual(settled.drafts, []);
  assert.deepEqual(settled.runningTools, []);
});

test('durable final replaces the draft; a late transient after the durable final is dropped', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-final', workspaceId: 'pi-workspace', title: 'Final', history: [] });
  const { requester } = harness(gateway);
  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-final', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation = opened.conversation;
  assert.ok(conversation);

  await conversation.submit('produce a final');
  const attemptId = gateway.attemptIdFor('pi-final');
  assert.ok(attemptId);
  gateway.pushLive('pi-final', [{ kind: 'text_delta', attemptId, text: 'draft before final' }]);
  assert.equal((await conversation.pollLive()).drafts.length, 1);

  gateway.settle('pi-final', 'The one durable final');
  await conversation.refresh();
  const settled = await conversation.read();
  assert.equal(settled.drafts.length, 0);
  assert.equal(settled.runningTools.length, 0);
  const agents = settled.durable.rows.filter((row) => row.kind === 'agent').map((row) => row.kind === 'agent' ? row.text : '');
  assert.deepEqual(agents, ['The one durable final']);
  assert.equal(settled.durable.rows.filter((row) => row.kind === 'tool' && row.kind === 'tool' && row.status === 'completed').length, 1);

  // A transient that arrives after the durable final is dropped, not a second message.
  gateway.pushLive('pi-final', [{ kind: 'text_delta', attemptId, text: 'LATE duplicate' }]);
  const late = await conversation.pollLive();
  assert.equal(late.drafts.length, 0);
  assert.deepEqual(late.durable.rows.filter((row) => row.kind === 'agent').map((row) => row.kind === 'agent' ? row.text : ''), ['The one durable final']);
});

test('reconnect discards transient state and pulls the durable suffix without duplicates', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-reconnect', workspaceId: 'pi-workspace', title: 'Reconnect', history: [] });
  const { requester } = harness(gateway);
  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-reconnect', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation = opened.conversation;
  assert.ok(conversation);

  await conversation.submit('reconnect instruction');
  const attemptId = gateway.attemptIdFor('pi-reconnect');
  assert.ok(attemptId);
  gateway.pushLive('pi-reconnect', [{ kind: 'text_delta', attemptId, text: 'transient before reconnect' }]);
  await conversation.pollLive();
  gateway.settle('pi-reconnect', 'Reconnect final');
  await conversation.refresh();
  const first = await conversation.read();
  const cursor = first.durable.confirmedCursor;

  gateway.pushLive('pi-reconnect', [{ kind: 'text_delta', attemptId, text: 'stale transient' }]);
  const report = await conversation.refresh();
  assert.equal(report.inserted, 0);
  const second = await conversation.read();
  assert.equal(second.drafts.length, 0);
  assert.equal(second.durable.confirmedCursor, cursor);
  assert.equal(second.durable.rows.filter((row) => row.kind === 'agent' && row.kind === 'agent' && row.text === 'Reconnect final').length, 1);
  assert.equal(second.durable.rows.filter((row) => row.kind === 'tool' && row.kind === 'tool' && row.status === 'completed').length, 1);
});

test('tool detail is digest-verified through the authorized path and private host context never renders', async () => {
  const gateway = new ScriptedHostGateway();
  seedHistory(gateway, 'pi-detail');
  const { requester } = harness(gateway);
  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-detail', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation = opened.conversation;
  assert.ok(conversation);

  // Imported private host.event is omitted; the marker never reaches a visible row.
  await conversation.refresh();
  const history = await conversation.read();
  assert.equal(history.durable.rows.some((row) => row.kind === 'host'), false);
  const visible = history.durable.rows.map((row) => row.kind === 'user' || row.kind === 'agent' || row.kind === 'reasoning'
    ? row.text : row.kind === 'tool' ? row.summary : '').join('\n');
  assert.equal(visible.includes('private-marker-never-shown'), false);

  await conversation.submit('make a tool result');
  gateway.settle('pi-detail', 'Detail final');
  await conversation.refresh();
  const view = await conversation.read();
  const tool = view.durable.rows.find((row) => row.kind === 'tool' && row.kind === 'tool' && row.hasDetail);
  assert.ok(tool && tool.kind === 'tool');
  const detail = await conversation.expandDetail(tool.cursor);
  assert.equal(detail.state, 'verified');
  const sha256 = createHash('sha256').update(detail.content).digest('hex');
  assert.equal(detail.state === 'verified' ? detail.sha256 : '', sha256);
});

test('cancel returns host evidence, or an explicit unsupported when the host lacks the primitive', async () => {
  const gateway = new ScriptedHostGateway();
  gateway.seed({ nativeSessionId: 'pi-cancel', workspaceId: 'pi-workspace', title: 'Cancel', history: [] });
  const { requester } = harness(gateway);
  const opened = await requester.open({ hostRef: HOST, nativeSessionId: 'pi-cancel', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation = opened.conversation;
  assert.ok(conversation);
  await conversation.submit('cancel me');
  const attemptId = gateway.attemptIdFor('pi-cancel');
  assert.ok(attemptId);
  const cancelled = await conversation.cancel(attemptId);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.evidence.agentSettledAborted, true);

  const unsupportedGateway = new ScriptedHostGateway({ cancelUnsupported: true });
  unsupportedGateway.seed({ nativeSessionId: 'pi-nocancel', workspaceId: 'pi-workspace', title: 'No cancel', history: [] });
  const second = harness(unsupportedGateway);
  const opened2 = await second.requester.open({ hostRef: HOST, nativeSessionId: 'pi-nocancel', mode: 'continue', workspaceId: 'pi-workspace' });
  const conversation2 = opened2.conversation;
  assert.ok(conversation2);
  await conversation2.submit('cancel me too');
  const attempt2 = unsupportedGateway.attemptIdFor('pi-nocancel');
  assert.ok(attempt2);
  await assert.rejects(conversation2.cancel(attempt2), (error: unknown) => hostStatusForError(error).kind === 'unsupported_operation');
});

test('the requester never routes new Pi sessions through create_session', async () => {
  // The scripted Gateway throws unsupported_capability if create_session is ever
  // called, so a successful create() here proves host_create_session routing.
  const gateway = new ScriptedHostGateway();
  const { requester } = harness(gateway);
  const created = await requester.create({ hostRef: HOST, workspaceId: 'pi-workspace', profileJson: profileFor('pi-workspace') });
  assert.equal(created.status.kind, 'ready');
  assert.ok(created.conversation);
  assert.ok(created.detail?.nativeSessionId);
});
