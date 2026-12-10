/**
 * TEST-ONLY scripted Gateway that speaks the real native/host wire contract.
 *
 * It is an acceptor (the "Gateway" side) over the same length-prefixed framing
 * `GatewayTransport` uses. Tests attach a real `GatewayTransport` to it, so the
 * host-session requester is exercised through the actual transport, parsing,
 * capability negotiation, and replica — not a hand mock.
 *
 * Only synthetic data is used. No DSH/Pi profile, session, or credential is
 * read or written.
 */
import { createHash, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import {
  GatewayError, REPLY_FRAME_LIMIT, REQUEST_FRAME_LIMIT, SESSION_EVENT_SCHEMA,
  decodeGatewayFrame, encodeGatewayFrame,
  type EventBatch, type HostLiveFrame, type SessionLogEntry, type SnapshotPage,
  type TurnOutcome,
} from '../../src/gateway-wire.js';
import type { JsonValue } from '../../src/json.js';

interface WireWorkspace {
  workspaceId: string;
  title: string;
  canRead: boolean;
  canContinue: boolean;
  canCreate: boolean;
}

interface WireSession {
  nativeSessionId: string;
  sessionId: string;
  workspaceId: string;
  title: string;
  busy: boolean;
  log: SessionLogEntry[];
  pending: [string, JsonValue, { taskId?: string; attemptId?: string; stepId?: string }?][];
  nativeHead: string;
  importCut: string | undefined;
  importedThrough: string;
  importedCount: number;
  live: HostLiveFrame[];
  liveCheckpoint: number;
  bound: boolean;
  attemptId: string | undefined;
  taskId: string | undefined;
  toolCallId: string | undefined;
  settled: boolean;
}

export interface ScriptedHostGatewayOptions {
  readonly supportsHost?: boolean;
  readonly zeroHosts?: boolean;
  readonly pageSize?: number;
  readonly gapMode?: boolean;
  readonly cancelUnsupported?: boolean;
}

interface HostConfig {
  hostRef: string;
  displayName: string;
  operations: string[];
}

function coreSessionId(nativeSessionId: string): string {
  const digest = createHash('sha256').update('scripted-host:' + nativeSessionId).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function now(): number {
  return 1_700_000_000;
}

export class ScriptedHostGateway {
  #supportsHost: boolean;
  #hostEnabled = true;
  #zeroHosts: boolean;
  #pageSize: number;
  #gapMode: boolean;
  #cancelUnsupported: boolean;
  #hosts: HostConfig[] = [{ hostRef: 'instance-1:adapter', displayName: 'Pi host', operations: ['catalog', 'bind', 'create', 'live', 'cancel'] }];
  #workspaces: WireWorkspace[] = [
    { workspaceId: 'pi-workspace', title: 'pi-workspace', canRead: true, canContinue: true, canCreate: true },
    { workspaceId: 'pi-continue-only', title: 'pi-continue-only', canRead: true, canContinue: true, canCreate: false },
    { workspaceId: 'pi-read-only', title: 'pi-read-only', canRead: true, canContinue: false, canCreate: false },
  ];
  #sessions = new Map<string, WireSession>();
  #byCore = new Map<string, WireSession>();
  #requests = new Map<string, { kind: string; fingerprint: string; sessionId: string; taskId?: string; attemptId?: string; prompt?: string; state?: string }>();
  #details = new Map<string, Map<string, { content: string; sha256: string }>>();
  hellos = 0;
  hostDescribeCalls = 0;
  hostCatalogCalls = 0;
  hostBindCalls = 0;
  #submitFailure: string | undefined;

  constructor(options: ScriptedHostGatewayOptions = {}) {
    this.#supportsHost = options.supportsHost ?? true;
    this.#zeroHosts = options.zeroHosts ?? false;
    this.#pageSize = options.pageSize ?? 2;
    this.#gapMode = options.gapMode ?? false;
    this.#cancelUnsupported = options.cancelUnsupported ?? false;
  }

  // -------------------------------------------------------------- controls

  setWorkspaces(workspaces: readonly WireWorkspace[]): void {
    this.#workspaces = workspaces.map((entry) => ({ ...entry }));
  }

  setHosts(hosts: readonly HostConfig[]): void {
    this.#hosts = hosts.map((host) => ({ ...host, operations: [...host.operations] }));
  }

  /** Advertise the capability but make every host operation fail closed. */
  disableHostAtRuntime(): void {
    this.#hostEnabled = false;
  }

  /** Make the next submit_turn fail with the given wire code (e.g. outcome_unknown). */
  failNextSubmit(code: string): void {
    this.#submitFailure = code;
  }

  seed(input: {
    nativeSessionId: string;
    workspaceId: string;
    title: string;
    history: readonly [string, JsonValue, { taskId?: string; attemptId?: string; stepId?: string }?][];
  }): void {
    const session: WireSession = {
      nativeSessionId: input.nativeSessionId,
      sessionId: coreSessionId(input.nativeSessionId),
      workspaceId: input.workspaceId,
      title: input.title,
      busy: false,
      log: [],
      pending: input.history.map(([kind, payload, extra]) =>
        (extra === undefined ? [kind, payload] : [kind, payload, extra]) as [string, JsonValue, { taskId?: string; attemptId?: string; stepId?: string }?]),
      nativeHead: 'head-' + input.nativeSessionId,
      importCut: undefined,
      importedThrough: '',
      importedCount: 0,
      live: [],
      liveCheckpoint: 0,
      bound: false,
      attemptId: undefined,
      taskId: undefined,
      toolCallId: undefined,
      settled: false,
    };
    this.#sessions.set(input.nativeSessionId, session);
    this.#byCore.set(session.sessionId, session);
    this.#details.set(session.sessionId, new Map());
  }

  /** Simulate the durable native log containing more entries to import at bind. */
  addPendingHistory(nativeSessionId: string, entries: readonly [string, JsonValue][]): void {
    const session = this.#session(nativeSessionId);
    for (const [kind, payload] of entries) session.pending.push([kind, payload]);
  }

  sessionIdFor(nativeSessionId: string): string {
    return this.#session(nativeSessionId).sessionId;
  }

  attemptIdFor(nativeSessionId: string): string | undefined {
    return this.#session(nativeSessionId).attemptId;
  }

  toolCallIdFor(nativeSessionId: string): string | undefined {
    return this.#session(nativeSessionId).toolCallId;
  }

  /** Append ephemeral live frames for the running attempt. */
  pushLive(nativeSessionId: string, frames: readonly Omit<HostLiveFrame, 'nativeCheckpoint' | 'transient'>[]): void {
    const session = this.#session(nativeSessionId);
    for (const frame of frames) {
      session.live.push({ ...frame, nativeCheckpoint: 'live-' + (session.live.length + 1), transient: true });
    }
  }

  /** Publish the durable tool result and final text, settling the turn. */
  settle(nativeSessionId: string, finalText: string): void {
    const session = this.#session(nativeSessionId);
    const attemptId = session.attemptId;
    if (attemptId === undefined) throw new Error('No running attempt to settle');
    const stepId = randomUUID();
    const content = JSON.stringify({ result: finalText, tool: 'inspect' });
    const sha256 = createHash('sha256').update(content).digest('hex');
    const detailRef = 'sha256/' + sha256;
    this.#details.get(session.sessionId)?.set(detailRef, { content, sha256 });
    this.#push(session, 'tool_call', {
      name: 'bash', operation: 'inspect', status: 'completed', summary: 'Tool call completed',
      tool_call_id: session.toolCallId ?? 'tool', detail_ref: detailRef,
    }, { attemptId, stepId });
    this.#push(session, 'agent_output', { text: finalText }, { attemptId, stepId });
    this.#push(session, 'attempt_state', { outcome: 'completed' }, { attemptId, stepId });
    if (session.taskId !== undefined) this.#push(session, 'task_state', { state: 'completed' }, { taskId: session.taskId, attemptId, stepId });
    session.busy = false;
    session.settled = true;
    const request = [...this.#requests.values()].find((entry) => entry.attemptId === attemptId);
    if (request !== undefined) request.state = 'completed';
  }

  // -------------------------------------------------------------- acceptor

  attach(): {
    identity?: string;
    open(): Promise<{ readable: PassThrough; writable: PassThrough }>;
    dispose(): Promise<void>;
  } {
    return {
      open: async () => {
        const incoming = new PassThrough();
        const outgoing = new PassThrough();
        void this.#serve(incoming, outgoing);
        return { readable: outgoing, writable: incoming };
      },
      dispose: async () => undefined,
    };
  }

  async #serve(incoming: PassThrough, outgoing: PassThrough): Promise<void> {
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve) => {
      incoming.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      incoming.on('end', () => resolve());
      incoming.on('error', () => resolve());
    });
    let reply: string;
    try {
      const text = decodeGatewayFrame(Buffer.concat(chunks), REQUEST_FRAME_LIMIT);
      reply = this.#answer(text);
    } catch (error) {
      reply = JSON.stringify({ status: 'error', body: { code: 'invalid_request', message: String(error) } });
    }
    outgoing.end(Buffer.from(encodeGatewayFrame(reply, REPLY_FRAME_LIMIT)));
  }

  #answer(text: string): string {
    const input = JSON.parse(text) as Record<string, unknown>;
    if (input.method === undefined) {
      // Hello
      this.hellos += 1;
      const required = Array.isArray(input.required) ? (input.required as string[]) : [];
      const optional = Array.isArray(input.optional) ? (input.optional as string[]) : [];
      const supported = new Set(['native_api', 'session_pull']);
      if (this.#supportsHost) supported.add('host_session_v1');
      for (const name of required) {
        if (!supported.has(name)) {
          return JSON.stringify({ status: 'error', body: { code: 'unsupported_capability', message: "unknown required '" + name + "'" } });
        }
      }
      const accepted = [...required.filter((name) => supported.has(name)), ...optional.filter((name) => supported.has(name))];
      return JSON.stringify({ status: 'ok', revision: '1', body: accepted });
    }
    const method = String(input.method);
    try {
      const data = this.#rpc(method, input);
      return data === undefined
        ? JSON.stringify({ status: 'ok', body: { method } })
        : JSON.stringify({ status: 'ok', body: { method, data } });
    } catch (error) {
      if (error instanceof GatewayError) {
        return JSON.stringify({ status: 'error', body: { code: error.code, message: error.message } });
      }
      return JSON.stringify({ status: 'error', body: { code: 'execution_failed', message: String(error) } });
    }
  }

  #rpc(method: string, input: Record<string, unknown>): JsonValue | undefined {
    if (method.startsWith('host_')) {
      if (!this.#supportsHost) throw new GatewayError('unsupported_capability', 'host_session_v1 was not negotiated');
      if (!this.#hostEnabled) throw new GatewayError('unsupported_capability', 'The host is disabled');
      const host = this.#hosts[0];
      const requiredOp: Record<string, string> = {
        host_bind: 'bind', host_create_session: 'create', host_live: 'live', host_cancel: 'cancel',
      };
      const operation = requiredOp[method];
      if (host !== undefined && operation !== undefined && !host.operations.includes(operation)) {
        throw new GatewayError('unsupported_capability', "The host does not implement '" + operation + "'");
      }
    }
    switch (method) {
      case 'host_describe': return this.#describe();
      case 'host_catalog': return this.#catalog();
      case 'host_bind': return this.#bind(input);
      case 'host_create_session': return this.#create(input);
      case 'host_live': return this.#live(input);
      case 'host_cancel': return this.#cancel(input);
      case 'submit_turn': return this.#submit(input);
      case 'lookup': return this.#lookup(input);
      case 'events_after': return this.#eventsAfter(input);
      case 'ack_cursor': return undefined;
      case 'get_detail': return this.#detail(input);
      case 'get_session_snapshot': return this.#snapshot(input);
      case 'create_session':
        // Must never reach a native host; asserting this guards a regression.
        throw new GatewayError('unsupported_capability', 'create_session does not route to a native host');
      default:
        throw new GatewayError('invalid_request', "unknown method '" + method + "'");
    }
  }

  // ----------------------------------------------------------- operations

  #describe(): JsonValue {
    this.hostDescribeCalls += 1;
    const hosts = this.#zeroHosts ? [] : this.#hosts.map((host) => ({
      host_ref: host.hostRef,
      display_name: host.displayName,
      operations: host.operations,
      constraints: {
        import: { max_entries: this.#pageSize, max_bytes: 1048576 },
        live: { supported: host.operations.includes('live'), mode: 'ephemeral' },
        busy: { behavior: 'reject' },
        cancel: { supported: host.operations.includes('cancel') },
        create_session: { routing: 'explicit_required' },
      },
    }));
    return { hosts } as JsonValue;
  }

  #catalog(): JsonValue {
    this.hostCatalogCalls += 1;
    if (this.#zeroHosts) return { workspaces: [], sessions: [] } as JsonValue;
    const workspaces = this.#workspaces.map((workspace) => ({
      workspace_id: workspace.workspaceId,
      title: workspace.title,
      can_read: workspace.canRead,
      can_continue: workspace.canContinue,
      can_create: workspace.canCreate,
    }));
    const sessions = [...this.#sessions.values()].map((session) => ({
      host_ref: this.#hosts[0]?.hostRef ?? 'instance-1:adapter',
      native_session_id: session.nativeSessionId,
      workspace_id: session.workspaceId,
      title: session.title,
      busy: session.busy,
      created_at: now(),
      modified_at: now(),
      message_count: session.log.filter((entry) => entry.event_kind === 'user_input' || entry.event_kind === 'agent_output').length,
      ...(session.bound ? { binding: { session_id: session.sessionId, mode: 'continue' } } : {}),
    }));
    return { workspaces, sessions } as JsonValue;
  }

  #bind(input: Record<string, unknown>): JsonValue {
    this.hostBindCalls += 1;
    const requestId = String(input.request_id);
    const hostRef = String(input.host_ref);
    const nativeSessionId = String(input.native_session_id);
    const mode = String(input.mode);
    const session = this.#session(nativeSessionId);
    const workspace = this.#workspaces.find((entry) => entry.workspaceId === session.workspaceId);
    if (mode === 'read' && workspace?.canRead !== true) {
      throw new GatewayError('grant_denied', 'No read grant for this workspace');
    }
    if (mode === 'continue' && workspace?.canContinue !== true) {
      throw new GatewayError('grant_denied', 'No continuation access for this session');
    }
    const fingerprint = hostRef + '|' + nativeSessionId + '|' + mode;
    const prior = this.#requests.get(requestId);
    if (prior !== undefined) {
      if (prior.fingerprint !== fingerprint) throw new GatewayError('conflict', 'Request ID already used for another bind');
    } else {
      this.#requests.set(requestId, { kind: 'bind', fingerprint, sessionId: session.sessionId });
    }
    const readAllowed = mode === 'read' || workspace?.canRead === true;
    let importBlock: JsonValue | undefined;
    if (readAllowed) {
      if (session.importCut === undefined) session.importCut = session.nativeHead;
      const page = session.pending.splice(0, this.#pageSize);
      for (const [kind, payload, extra] of page) this.#push(session, kind, payload, extra ?? {});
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
    return {
      session_id: session.sessionId,
      binding_id: 'binding-' + session.nativeSessionId,
      mode,
      cursor: session.log.length,
      ...(importBlock === undefined ? {} : { import: importBlock }),
      adaptation_complete: !this.#gapMode,
      gaps: this.#gapMode ? [{ kind: 'adaptation_gap' }] : [],
    } as JsonValue;
  }

  #create(input: Record<string, unknown>): JsonValue {
    const requestId = String(input.request_id);
    const hostRef = String(input.host_ref);
    const workspaceId = String(input.workspace_id);
    const workspace = this.#workspaces.find((entry) => entry.workspaceId === workspaceId);
    if (workspace === undefined) throw new GatewayError('not_found', 'Unknown workspace');
    if (!workspace.canCreate) throw new GatewayError('grant_denied', 'No create grant for this workspace');
    // Core validates the profile before dispatching to the adapter; mirror
    // that gate so the UI create path is tested against the real rule.
    const profile = (() => {
      try { return JSON.parse(String(input.profile_json)); } catch { throw new GatewayError('invalid_request', 'profile_json is not valid JSON'); }
    })();
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)
        || (profile as Record<string, unknown>).schema !== 'rovewire.agent-profile.v1') {
      throw new GatewayError('invalid_request', 'profile schema is not supported');
    }
    const fingerprint = hostRef + '|' + workspaceId;
    const prior = this.#requests.get(requestId);
    if (prior !== undefined) {
      if (prior.fingerprint !== fingerprint) throw new GatewayError('conflict', 'Request ID already used for another create');
    }
    const nativeSessionId = prior === undefined ? 'native-created-' + randomUUID().slice(0, 12) : 'native-created-' + prior.sessionId.slice(0, 8);
    if (prior === undefined) {
      const session: WireSession = {
        nativeSessionId,
        sessionId: coreSessionId(nativeSessionId),
        workspaceId,
        title: 'New Pi session',
        busy: false,
        log: [],
        pending: [],
        nativeHead: 'head-' + nativeSessionId,
        importCut: undefined,
        importedThrough: '',
        importedCount: 0,
        live: [],
        liveCheckpoint: 0,
        bound: true,
        attemptId: undefined,
        taskId: undefined,
        toolCallId: undefined,
        settled: false,
      };
      this.#sessions.set(nativeSessionId, session);
      this.#byCore.set(session.sessionId, session);
      this.#details.set(session.sessionId, new Map());
      this.#requests.set(requestId, { kind: 'create', fingerprint, sessionId: session.sessionId });
      return {
        session_id: session.sessionId, native_session_id: nativeSessionId,
        binding_id: 'binding-' + nativeSessionId, cursor: 0, state: 'accepted',
      } as JsonValue;
    }
    const existing = this.#byCore.get(prior.sessionId);
    return {
      session_id: prior.sessionId, native_session_id: existing?.nativeSessionId ?? nativeSessionId,
      binding_id: 'binding-' + (existing?.nativeSessionId ?? nativeSessionId), cursor: 0, state: 'accepted',
    } as JsonValue;
  }

  #live(input: Record<string, unknown>): JsonValue {
    const session = this.#byCore.get(String(input.session_id));
    if (session === undefined) throw new GatewayError('not_found', 'Unknown session');
    const host = this.#hosts[0];
    if (host !== undefined && !host.operations.includes('live')) {
      throw new GatewayError('unsupported_capability', 'This host has no live channel');
    }
    const after = input.after_live_checkpoint === undefined ? session.liveCheckpoint : Number.parseInt(String(input.after_live_checkpoint).replace('live-', ''), 10) || 0;
    const frames = session.live.filter((_, index) => index + 1 > after);
    session.liveCheckpoint = session.live.length;
    return {
      frames: frames.map((frame) => ({
        kind: frame.kind, attempt_id: frame.attemptId,
        ...(frame.toolCallId === undefined ? {} : { tool_call_id: frame.toolCallId }),
        native_checkpoint: frame.nativeCheckpoint, transient: true,
        ...(frame.text === undefined ? {} : { text: frame.text }),
        ...(frame.status === undefined ? {} : { status: frame.status }),
        ...(frame.outcome === undefined ? {} : { outcome: frame.outcome }),
      })),
      ...(session.live.length > 0 ? { next_live_checkpoint: 'live-' + session.live.length } : {}),
      has_more: false,
    } as JsonValue;
  }

  #cancel(input: Record<string, unknown>): JsonValue {
    const session = this.#byCore.get(String(input.session_id));
    if (session === undefined) throw new GatewayError('not_found', 'Unknown session');
    const host = this.#hosts[0];
    if (this.#cancelUnsupported || host === undefined || !host.operations.includes('cancel')) {
      throw new GatewayError('unsupported_capability', 'This host has no cancellation primitive');
    }
    if (!session.busy || session.attemptId !== String(input.attempt_id)) {
      throw new GatewayError('conflict', 'Cancellation does not target the running attempt');
    }
    return { cancelled: true, evidence: { agent_settled_aborted: true } } as JsonValue;
  }

  #submit(input: Record<string, unknown>): JsonValue {
    const requestId = String(input.request_id);
    const sessionId = String(input.session_id);
    const prompt = String(input.prompt);
    if (this.#submitFailure !== undefined) {
      const code = this.#submitFailure;
      this.#submitFailure = undefined;
      throw new GatewayError(code as GatewayError['code'], 'Simulated submit failure: ' + code);
    }
    const session = this.#byCore.get(sessionId);
    if (session === undefined) throw new GatewayError('not_found', 'Unknown session');
    const prior = this.#requests.get(requestId);
    if (prior !== undefined) {
      if (prior.kind !== 'turn' || prior.sessionId !== sessionId || prior.prompt !== prompt) {
        throw new GatewayError('conflict', 'Request ID already used for another turn');
      }
      return { task_id: prior.taskId, attempt_id: prior.attemptId, state: prior.state } as JsonValue;
    }
    if (session.busy) throw new GatewayError('session_busy', 'The session is already processing a turn');
    const taskId = randomUUID();
    const attemptId = randomUUID();
    const stepId = randomUUID();
    session.busy = true;
    session.attemptId = attemptId;
    session.taskId = taskId;
    session.toolCallId = 'tool-' + attemptId;
    session.title = prompt.trim().slice(0, 64) || session.title;
    this.#push(session, 'user_input', { text: prompt }, { taskId, attemptId, stepId });
    this.#push(session, 'task_state', { state: 'running' }, { taskId, attemptId, stepId });
    this.#push(session, 'attempt_state', { outcome: 'running' }, { taskId, attemptId, stepId });
    this.#requests.set(requestId, { kind: 'turn', fingerprint: sessionId, sessionId, taskId, attemptId, prompt, state: 'running' });
    return { task_id: taskId, attempt_id: attemptId, state: 'running' } as JsonValue;
  }

  #lookup(input: Record<string, unknown>): JsonValue {
    const requestId = String(input.request_id);
    const record = this.#requests.get(requestId);
    if (record === undefined) return { kind: 'not_found' } as JsonValue;
    if (record.kind === 'turn') {
      const session = this.#byCore.get(record.sessionId);
      return {
        kind: 'task',
        record: {
          session_id: record.sessionId, request_id: requestId,
          task_id: record.taskId, attempt_id: record.attemptId,
          state: record.state, ...(record.state === 'completed' ? { outcome: 'completed' } : {}),
          title: session?.title,
        },
      } as JsonValue;
    }
    return { kind: 'session_created', record: { session_id: record.sessionId } } as JsonValue;
  }

  #eventsAfter(input: Record<string, unknown>): JsonValue {
    const session = this.#byCore.get(String(input.session_id));
    if (session === undefined) throw new GatewayError('not_found', 'Unknown session');
    const saved = Number(input.saved_cursor);
    const max = Number(input.max_entries ?? 256);
    const entries = session.log.filter((entry) => entry.session_cursor > saved).slice(0, max);
    return { entries, latest_cursor: session.log.length } as unknown as JsonValue;
  }

  #snapshot(input: Record<string, unknown>): JsonValue {
    const session = this.#byCore.get(String(input.session_id));
    if (session === undefined) throw new GatewayError('not_found', 'Unknown session');
    const after = Number(input.after_cursor ?? 0);
    const max = Number(input.max_entries ?? 256);
    const entries = session.log.filter((entry) => entry.session_cursor > after).slice(0, max);
    const next = entries.at(-1)?.session_cursor ?? after;
    return {
      session: {
        schema: 'roverire.session.v1', session_id: session.sessionId, workspace_id: session.workspaceId,
        owner: 'scripted-gateway', created_at: now(), busy: session.busy,
      },
      tasks: [],
      log: entries,
      next_cursor: next,
      snapshot_cursor: session.log.length,
      has_more: next < session.log.length,
    } as unknown as JsonValue;
  }

  #detail(input: Record<string, unknown>): JsonValue {
    const session = this.#byCore.get(String(input.session_id));
    if (session === undefined) throw new GatewayError('not_found', 'Unknown session');
    const detail = this.#details.get(session.sessionId)?.get(String(input.detail_ref));
    if (detail === undefined) throw new GatewayError('not_found', 'Unknown detail reference');
    return detail.content;
  }

  // ------------------------------------------------------------ internals

  #push(
    session: WireSession,
    eventKind: string,
    payload: JsonValue,
    extra: { taskId?: string; attemptId?: string; stepId?: string },
  ): void {
    session.log.push({
      schema: SESSION_EVENT_SCHEMA,
      session_id: session.sessionId,
      session_cursor: session.log.length + 1,
      event_kind: eventKind,
      occurred_at: now() + session.log.length,
      ...(extra.taskId === undefined ? {} : { task_id: extra.taskId }),
      ...(extra.attemptId === undefined ? {} : { attempt_id: extra.attemptId }),
      ...(extra.stepId === undefined ? {} : { step_id: extra.stepId }),
      payload,
    } as SessionLogEntry);
  }

  #session(nativeSessionId: string): WireSession {
    const session = this.#sessions.get(nativeSessionId);
    if (session === undefined) throw new GatewayError('not_found', 'Unknown native session');
    return session;
  }
}
