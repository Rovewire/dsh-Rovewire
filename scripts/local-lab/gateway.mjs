import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AGENT_PROFILE_SCHEMA, authorizeWorkspace, READ_ONLY_PRESET, RemoteLifecycleGate, SESSION_EVENT_SCHEMA,
} from '../../dist/index.js';
import { FakeCore } from '../../.test-dist/tests/fixtures/fake-gateway.js';

export const WORKSPACE_ID = 'sample-workspace';
export const HOST_REF = 'lab-pi:adapter';

// The simulator never executes tools, so its ceiling may allow the lab-only
// Full Access preset. This is a test fixture, not a production policy default.
export const LAB_CEILING = { software: 'dsh', workspaceWrite: true, network: true };
export const LAB_PERMISSION_PRESETS = [
  READ_ONLY_PRESET,
  {
    id: 'full-access',
    label: 'Full access (lab)',
    profile: {
      schema: AGENT_PROFILE_SCHEMA,
      software: 'dsh',
      permissions: { workspace_write: true, network: true, approval_policy: 'never' },
    },
  },
];
const tool = { name: 'workspace_inventory', operation: 'inspect', summary: '3 entries in the simulated workspace' };
const samples = ['README.md', 'fixtures/', 'src/'];
const digest = (content) => createHash('sha256').update(content).digest('hex');
const failure = (code, message) => JSON.stringify({ status: 'error', body: { code, message } });
const success = (method, data) => JSON.stringify({ status: 'ok', body: { method, data } });
const hostBase = (nativeId) => {
  const hex = createHash('sha256').update('lab-host:' + nativeId).digest('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) + '-a' + hex.slice(17, 20) + '-' + hex.slice(20, 32);
};

export class LabGateway extends FakeCore {
  #sessions = new Map();
  #requests = new Map();
  #details = new Map();
  #running = new Set();
  #lifecycle = new RemoteLifecycleGate();
  #shutdown = new AbortController();
  #fixtureDirectory;
  // Host-session engine (dsh2pi). Empty unless a scenario enables it.
  #host;
  #hostByCore = new Map();
  #hostRequests = new Map();

  constructor(fixtureDirectory, scenario = undefined) {
    super();
    this.#fixtureDirectory = fixtureDirectory;
    this.#host = scenario === undefined ? undefined : this.#buildHost(scenario);
  }

  get hostEnabled() {
    return this.#host !== undefined && this.#host.advertise;
  }

  close() {
    this.#shutdown.abort();
    this.#lifecycle.close();
  }

  #buildHost(scenario) {
    const mode = scenario.mode ?? 'enabled';
    const createAllowed = mode !== 'continue-only';
    const advertise = mode !== 'disabled';
    const workspaces = (scenario.workspaces ?? [
      { id: 'pi-workspace', title: 'Pi 工作区', canRead: true, canContinue: true, canCreate: true },
    ]).map((entry) => ({
      id: entry.id,
      title: entry.title ?? entry.id,
      canRead: entry.canRead !== false,
      canContinue: entry.canContinue !== false,
      canCreate: createAllowed && entry.canCreate !== false,
    }));
    const host = {
      advertise,
      createAllowed,
      marker: scenario.marker ?? 'lab-history-marker',
      pageSize: Math.max(1, scenario.pageSize ?? 64),
      draftDelayMs: scenario.draftDelayMs ?? 500,
      settleDelayMs: scenario.settleDelayMs ?? 1600,
      workspaces,
      sessions: new Map(),
      nextTurn: 0,
      // `create` is the only mode-gated operation: continue-only hosts still
      // catalog, bind, stream live frames, and cancel.
      operations: createAllowed
        ? ['catalog', 'bind', 'create', 'live', 'cancel']
        : ['catalog', 'bind', 'live', 'cancel'],
    };
    const seeds = scenario.sessions ?? [{
      nativeSessionId: 'pi-session-lab',
      workspaceId: workspaces[0].id,
      title: '已存在的 Pi 会话',
      history: [
        ['user_input', { text: host.marker }],
        ['agent_output', { text: '这是此前的 Pi 回答。' }],
        ['host_event', { host: 'pi', event: 'pi.private', summary: { private: 'lab-private-' + host.marker }, render_hint: 'omit' }],
      ],
    }];
    for (const seed of seeds) {
      const nativeSessionId = seed.nativeSessionId;
      const session = {
        nativeSessionId,
        sessionId: hostBase(nativeSessionId),
        workspaceId: seed.workspaceId ?? workspaces[0].id,
        title: seed.title ?? 'Pi 会话',
        log: [],
        pending: (seed.history ?? []).slice(),
        importCut: undefined,
        importedThrough: '',
        importedCount: 0,
        live: [],
        busy: false,
        bound: false,
        attemptId: undefined,
        taskId: undefined,
        toolCallId: undefined,
        settled: false,
      };
      host.sessions.set(nativeSessionId, session);
      this.#hostByCore.set(session.sessionId, session);
    }
    return host;
  }

  async handle(text) {
    const input = JSON.parse(text);
    const method = typeof input.method === 'string' ? input.method : undefined;
    if (method === undefined) return this.#hello(input);
    if (method.startsWith('host_')) return this.#hostOp(method, input);
    const sessionId = input.session_id;
    if (typeof sessionId === 'string' && this.#hostByCore.has(sessionId)) {
      return this.#hostDurable(method, input);
    }
    if (method === 'lookup' && this.#hostRequests.has(input.request_id)) {
      return this.#hostLookup(input);
    }
    // ---- existing DSH lab path ----
    const { request_id: requestId } = input;
    if (method === 'lookup') {
      const prior = this.#requests.get(requestId);
      return prior === undefined ? success(method, { kind: 'not_found' }) : prior.core.handle(text);
    }
    if (method === 'create_session') {
      const prior = this.#requests.get(requestId);
      if (prior !== undefined) {
        return prior.text === text ? prior.core.handle(text) : failure('conflict', 'Request ID already used');
      }
      if (this.#sessions.size >= 128) return failure('backpressure', 'Local lab Session limit reached');
      try {
        await authorizeWorkspace(
          { directories: [{ id: WORKSPACE_ID, directory: this.#fixtureDirectory }], ceiling: LAB_CEILING },
          input.workspace_id, JSON.parse(input.profile_json),
          { canEnforce: async () => true }, // The simulator performs only in-memory fixture operations.
        );
      } catch (error) {
        return failure('grant_denied', error.message);
      }
      const core = new FakeCore({ sessionId: randomUUID() });
      const reply = await core.handle(text);
      this.#sessions.set(core.sessionId, core);
      this.#requests.set(requestId, { core, text });
      this.#details.set(core.sessionId, new Map());
      return reply;
    }

    const core = this.#sessions.get(sessionId);
    if (core === undefined) return failure('not_found', 'Unknown lab Session');
    if (method === 'get_detail') {
      const detail = this.#details.get(sessionId).get(input.detail_ref);
      if (detail === undefined) return failure('not_found', 'Unknown detail reference');
      if (digest(detail.content) !== detail.sha256) return failure('gateway_unavailable', 'Detail digest mismatch');
      return success(method, detail.content);
    }
    if (method !== 'submit_turn') return core.handle(text);

    const prior = this.#requests.get(requestId);
    if (prior !== undefined) {
      if (prior.text !== text) return failure('conflict', 'Request ID already used');
      const found = JSON.parse(await core.handle(JSON.stringify({ method: 'lookup', request_id: requestId })));
      return success(method, found.body.data.record);
    }
    if (this.#running.has(sessionId)) return failure('backpressure', 'The previous turn is running');
    if (this.#requests.size >= 1024) return failure('backpressure', 'Local lab request limit reached');
    this.#running.add(sessionId);
    try {
      const reply = await core.handle(text);
      const { status, body } = JSON.parse(reply);
      if (status !== 'ok') { this.#running.delete(sessionId); return reply; }
      this.#requests.set(requestId, { core, text });
      const binding = { sessionId, requestId };
      const release = this.#lifecycle.bind(binding);
      void this.#run(core, binding, body.data, input.prompt)
        .catch((error) => { if (error.name !== 'AbortError') console.error('Rovewire simulation failed:', error); })
        .finally(() => { release(); this.#running.delete(sessionId); });
      return reply;
    } catch (error) {
      this.#running.delete(sessionId);
      throw error;
    }
  }

  // ------------------------------------------------------------- Host wire

  #hello(input) {
    const required = Array.isArray(input.required) ? input.required : [];
    const optional = Array.isArray(input.optional) ? input.optional : [];
    const supported = ['native_api', 'session_pull'];
    if (this.hostEnabled) supported.push('host_session_v1');
    for (const name of required) {
      if (typeof name === 'string' && !supported.includes(name)) {
        return failure('unsupported_capability', 'unsupported required capability ' + name);
      }
    }
    const accepted = required.filter((name) => supported.includes(name))
      .concat(optional.filter((name) => supported.includes(name)));
    return JSON.stringify({ status: 'ok', revision: '1', body: accepted });
  }

  #hostOp(method, input) {
    const host = this.#host;
    if (host === undefined || !host.advertise) {
      return failure('unsupported_capability', 'host_session_v1 is not negotiated');
    }
    const requiredOp = { host_bind: 'bind', host_create_session: 'create', host_live: 'live', host_cancel: 'cancel' }[method];
    if (requiredOp !== undefined && !host.operations.includes(requiredOp)) {
      return failure('unsupported_capability', "the host does not implement '" + requiredOp + "'");
    }
    switch (method) {
      case 'host_describe': return success(method, this.#hostDescribe());
      case 'host_catalog': return success(method, this.#hostCatalog());
      case 'host_bind': return this.#hostBind(input);
      case 'host_create_session': return this.#hostCreate(input);
      case 'host_live': return success(method, this.#hostLive(input));
      case 'host_cancel': return this.#hostCancel(input);
      default: return failure('invalid_request', "unknown host method '" + method + "'");
    }
  }

  #hostDescribe() {
    return {
      hosts: [{
        host_ref: HOST_REF,
        display_name: 'Pi（本地实验）',
        operations: this.#host.operations,
        constraints: {
          import: { max_entries: this.#host.pageSize, max_bytes: 1048576 },
          live: { supported: true, mode: 'ephemeral' },
          busy: { behavior: 'reject' },
          cancel: { supported: true },
          create_session: { routing: 'explicit_required' },
        },
      }],
    };
  }

  #hostCatalog() {
    const host = this.#host;
    return {
      workspaces: host.workspaces.map((workspace) => ({
        workspace_id: workspace.id, title: workspace.title,
        can_read: workspace.canRead, can_continue: workspace.canContinue, can_create: workspace.canCreate,
      })),
      sessions: [...host.sessions.values()].map((session) => ({
        host_ref: HOST_REF,
        native_session_id: session.nativeSessionId,
        workspace_id: session.workspaceId,
        title: session.title,
        busy: session.busy,
        created_at: 1700000000,
        modified_at: 1700000000 + session.log.length,
        message_count: session.log.filter((entry) => entry.event_kind === 'user_input' || entry.event_kind === 'agent_output').length,
        ...(session.bound ? { binding: { session_id: session.sessionId, mode: 'continue' } } : {}),
      })),
    };
  }

  #hostSession(nativeSessionId) {
    const session = this.#host.sessions.get(nativeSessionId);
    if (session === undefined) throw Object.assign(new Error('unknown native session'), { wire: 'not_found' });
    return session;
  }

  #hostBind(input) {
    const host = this.#host;
    const requestId = String(input.request_id);
    const nativeSessionId = String(input.native_session_id);
    const mode = String(input.mode);
    const session = this.#host.sessions.get(nativeSessionId);
    if (session === undefined) return failure('not_found', 'Unknown Pi session');
    const workspace = host.workspaces.find((entry) => entry.id === session.workspaceId);
    if (mode === 'read' && workspace?.canRead !== true) return failure('grant_denied', 'no read grant');
    if (mode === 'continue' && workspace?.canContinue !== true) return failure('grant_denied', 'no continue grant');
    const fingerprint = HOST_REF + '|' + nativeSessionId + '|' + mode;
    const prior = host.bindRequests?.get(requestId);
    if (prior !== undefined && prior !== fingerprint) return failure('conflict', 'request id reused for another bind');
    (host.bindRequests ??= new Map()).set(requestId, fingerprint);
    const readAllowed = mode === 'read' || workspace?.canRead === true;
    let importBlock;
    if (readAllowed) {
      if (session.importCut === undefined) session.importCut = 'head-' + nativeSessionId;
      const page = session.pending.splice(0, host.pageSize);
      for (const entry of page) this.#hostPush(session, entry[0], entry[1]);
      if (page.length > 0) {
        session.importedCount += page.length;
        session.importedThrough = 'native-' + session.importedCount;
      }
      const hasMore = session.pending.length > 0;
      importBlock = {
        cut_native_entry_id: session.importCut,
        imported_through: session.importedThrough === '' ? session.importCut : session.importedThrough,
        has_more: hasMore,
        ...(hasMore ? { next_import_after: 'import-' + session.importedCount } : {}),
      };
    }
    session.bound = true;
    return success('host_bind', {
      session_id: session.sessionId,
      binding_id: 'binding-' + nativeSessionId,
      mode,
      cursor: session.log.length,
      ...(importBlock === undefined ? {} : { import: importBlock }),
      adaptation_complete: true,
      gaps: [],
    });
  }

  #hostCreate(input) {
    const host = this.#host;
    const requestId = String(input.request_id);
    const workspaceId = String(input.workspace_id);
    const workspace = host.workspaces.find((entry) => entry.id === workspaceId);
    if (workspace === undefined) return failure('not_found', 'unknown workspace');
    if (!workspace.canCreate) return failure('grant_denied', 'no create grant for this workspace');
    const fingerprint = HOST_REF + '|' + workspaceId;
    const prior = host.createRequests?.get(requestId);
    if (prior !== undefined) {
      const existing = host.sessions.get(prior.nativeSessionId);
      return success('host_create_session', {
        session_id: existing.sessionId, native_session_id: existing.nativeSessionId,
        binding_id: 'binding-' + existing.nativeSessionId, cursor: 0, state: 'accepted',
      });
    }
    const nativeSessionId = 'pi-created-' + randomUUID().slice(0, 12);
    const session = {
      nativeSessionId, sessionId: hostBase(nativeSessionId), workspaceId, title: '新的 Pi 会话',
      log: [], pending: [], importCut: undefined, importedThrough: '', importedCount: 0,
      live: [], busy: false, bound: true, attemptId: undefined, taskId: undefined, toolCallId: undefined, settled: false,
    };
    host.sessions.set(nativeSessionId, session);
    this.#hostByCore.set(session.sessionId, session);
    (host.createRequests ??= new Map()).set(requestId, { nativeSessionId, fingerprint });
    return success('host_create_session', {
      session_id: session.sessionId, native_session_id: nativeSessionId,
      binding_id: 'binding-' + nativeSessionId, cursor: 0, state: 'accepted',
    });
  }

  #hostLive(input) {
    const session = this.#hostByCore.get(String(input.session_id));
    if (session === undefined) return failure('not_found', 'unknown host session');
    const after = input.after_live_checkpoint === undefined
      ? 0 : Number.parseInt(String(input.after_live_checkpoint).replace('live-', ''), 10) || 0;
    const frames = session.live.slice(after);
    return {
      frames: frames.map((frame) => ({
        kind: frame.kind, attempt_id: frame.attemptId,
        ...(frame.toolCallId === undefined ? {} : { tool_call_id: frame.toolCallId }),
        native_checkpoint: 'np-' + frame.index, transient: true,
        ...(frame.text === undefined ? {} : { text: frame.text }),
        ...(frame.status === undefined ? {} : { status: frame.status }),
      })),
      ...(session.live.length > 0 ? { next_live_checkpoint: 'live-' + session.live.length } : {}),
      has_more: false,
    };
  }

  #hostCancel(input) {
    const session = this.#hostByCore.get(String(input.session_id));
    if (session === undefined) return failure('not_found', 'unknown host session');
    if (!session.busy || session.attemptId !== String(input.attempt_id)) {
      return failure('conflict', 'cancellation does not target the running attempt');
    }
    return success('host_cancel', { cancelled: true, evidence: { agent_settled_aborted: true } });
  }

  #hostDurable(method, input) {
    const session = this.#hostByCore.get(String(input.session_id));
    if (session === undefined) return failure('not_found', 'unknown host session');
    switch (method) {
      case 'events_after': {
        const saved = Number(input.saved_cursor ?? 0);
        const max = Number(input.max_entries ?? 256);
        const entries = session.log.filter((entry) => entry.session_cursor > saved).slice(0, max);
        return success(method, { entries, latest_cursor: session.log.length });
      }
      case 'get_session_snapshot': {
        const after = Number(input.after_cursor ?? 0);
        const max = Number(input.max_entries ?? 256);
        const entries = session.log.filter((entry) => entry.session_cursor > after).slice(0, max);
        const next = entries.length > 0 ? entries[entries.length - 1].session_cursor : after;
        return success(method, {
          session: {
            schema: 'roverire.session.v1', session_id: session.sessionId, workspace_id: session.workspaceId,
            owner: 'lab-host', created_at: 1700000000, busy: session.busy,
          },
          tasks: [], log: entries, next_cursor: next, snapshot_cursor: session.log.length,
          has_more: next < session.log.length,
        });
      }
      case 'get_detail': {
        const detail = session.details?.get(input.detail_ref);
        if (detail === undefined) return failure('not_found', 'unknown detail reference');
        return success(method, detail.content);
      }
      case 'ack_cursor':
        return success(method, undefined);
      case 'submit_turn':
        return this.#hostSubmit(session, input);
      default:
        return failure('invalid_request', "method '" + method + "' is not valid for a host session");
    }
  }

  #hostSubmit(session, input) {
    const requestId = String(input.request_id);
    const prompt = String(input.prompt);
    const prior = this.#hostRequests.get(requestId);
    if (prior !== undefined) {
      if (prior.prompt !== prompt) return failure('conflict', 'request id reused');
      return success('submit_turn', { task_id: prior.taskId, attempt_id: prior.attemptId, state: prior.state });
    }
    if (session.busy) return failure('session_busy', 'the session is busy');
    const taskId = randomUUID();
    const attemptId = randomUUID();
    session.busy = true;
    session.attemptId = attemptId;
    session.taskId = taskId;
    session.toolCallId = 'tool-' + attemptId;
    session.live = [];
    session.title = prompt.trim().slice(0, 40) || session.title;
    const stepId = randomUUID();
    this.#hostPush(session, 'user_input', { text: prompt }, { taskId, attemptId, stepId });
    this.#hostPush(session, 'task_state', { state: 'running' }, { taskId, attemptId, stepId });
    this.#hostPush(session, 'attempt_state', { outcome: 'running' }, { taskId, attemptId, stepId });
    const record = { requestId, prompt, taskId, attemptId, state: 'running' };
    this.#hostRequests.set(requestId, record);
    void this.#hostRun(session, record, stepId).catch((error) => {
      if (error.name !== 'AbortError') console.error('Rovewire host simulation failed:', error);
    });
    return success('submit_turn', { task_id: taskId, attempt_id: attemptId, state: 'running' });
  }

  async #hostRun(session, record, stepId) {
    const host = this.#host;
    const pause = (ms) => delay(ms, undefined, { signal: this.#shutdown.signal, ref: false });
    await pause(host.draftDelayMs);
    session.live.push({ kind: 'text_delta', attemptId: record.attemptId, index: 1, text: '正在生成草稿…' });
    session.live.push({ kind: 'tool_started', attemptId: record.attemptId, toolCallId: session.toolCallId, index: 2, text: '正在检查工作区', status: 'running' });
    await pause(host.settleDelayMs);
    const content = JSON.stringify({ source: 'lab host simulation', entries: samples });
    session.details ??= new Map();
    const detailRef = 'sha256/' + digest(content);
    session.details.set(detailRef, { content });
    this.#hostPush(session, 'tool_call', {
      name: 'workspace_inventory', operation: 'inspect', status: 'completed', summary: '工具调用完成',
      tool_call_id: session.toolCallId, detail_ref: detailRef,
    }, { taskId: record.taskId, attemptId: record.attemptId, stepId });
    this.#hostPush(session, 'agent_output', { text: 'Pi 已完成：“' + record.prompt + '”。' }, { taskId: record.taskId, attemptId: record.attemptId, stepId });
    this.#hostPush(session, 'attempt_state', { outcome: 'completed' }, { taskId: record.taskId, attemptId: record.attemptId, stepId });
    this.#hostPush(session, 'task_state', { state: 'completed' }, { taskId: record.taskId, attemptId: record.attemptId, stepId });
    session.busy = false;
    session.settled = true;
    session.live = [];
    record.state = 'completed';
  }

  #hostLookup(input) {
    const record = this.#hostRequests.get(input.request_id);
    if (record === undefined) return success('lookup', { kind: 'not_found' });
    return success('lookup', {
      kind: 'task',
      record: {
        session_id: [...this.#hostByCore.values()].find((s) => s.attemptId === record.attemptId)?.sessionId,
        request_id: record.requestId, task_id: record.taskId, attempt_id: record.attemptId, state: record.state,
        ...(record.state === 'completed' ? { outcome: 'completed' } : {}),
      },
    });
  }

  #hostPush(session, eventKind, payload, extra = {}) {
    session.log.push({
      schema: SESSION_EVENT_SCHEMA,
      session_id: session.sessionId,
      session_cursor: session.log.length + 1,
      event_kind: eventKind,
      occurred_at: 1700000000 + session.log.length,
      ...(extra.taskId === undefined ? {} : { task_id: extra.taskId }),
      ...(extra.attemptId === undefined ? {} : { attempt_id: extra.attemptId }),
      ...(extra.stepId === undefined ? {} : { step_id: extra.stepId }),
      payload,
    });
  }

  // --------------------------------------------------------- DSH simulator

  async #run(core, binding, turn, prompt) {
    const { sessionId } = binding;
    const state = core.sessions.get(sessionId);
    const taskId = turn.task_id;
    const attemptId = turn.attempt_id;
    const stepId = randomUUID();
    const events = (entries) => this.#lifecycle.forward(binding, async () => {
      for (const [event_kind, payload] of entries) {
        state.log.push({
          schema: SESSION_EVENT_SCHEMA, session_id: sessionId, session_cursor: state.log.length + 1,
          event_kind, occurred_at: Math.floor(Date.now() / 1000),
          task_id: taskId, attempt_id: attemptId, step_id: stepId, payload,
        });
      }
    });
    const pause = (ms) => delay(ms, undefined, { signal: this.#shutdown.signal, ref: false });
    await events([
      ['task_state', { state: 'running' }],
      ['attempt_state', { outcome: 'running' }],
      ['reasoning_text', { text: 'The simulator will inspect the bundled workspace fixture.' }],
    ]);
    await pause(450);
    await events([
      ['step_state', { state: 'running' }],
      ['tool_call', { ...tool, status: 'running', summary: 'Reading the fixture inventory…' }],
    ]);
    await pause(950);
    const detailRef = 'inventory-' + stepId;
    const content = JSON.stringify({ source: 'local simulation', entries: samples }, null, 2);
    this.#details.get(sessionId).set(detailRef, { content, sha256: digest(content) });
    await events([
      ['tool_call', { ...tool, status: 'completed', detail_ref: detailRef }],
      ['step_state', { state: 'completed' }],
      ['host.event', { optional: true, host: 'dsh-rovewire-local-lab', event: 'fixture.read', render_hint: 'omit' }],
      ['agent_output', { text: 'Simulated result for “' + prompt + '”: ' + samples.join(', ') + '.' }],
      ['attempt_state', { outcome: 'completed' }],
      ['task_state', { state: 'completed' }],
    ]);
    state.tasks = state.tasks.map((task) => task.task_id === taskId
      ? { ...task, state: 'completed', attempts: task.attempts.map((attempt) => ({ ...attempt, outcome: 'completed' })) }
      : task);
  }
}
