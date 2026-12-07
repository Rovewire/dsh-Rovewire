/**
 * TEST-ONLY host-session fixture.
 *
 * This file is not exported from `src/index.ts`, is not part of the built
 * plugin, and is not a claim that the proposed host-session wire/Core
 * capability is approved or implemented. It models the Pi-shaped host-session
 * behaviour locally so the existing DSH requester and native conversation
 * projection can be regression-tested while that contract is under review.
 *
 * The fixture uses only synthetic Pi-shaped data: a native session identity,
 * append-only history, a `toolCallId`-paired tool lifecycle, and a workspace
 * mapping. It projects that data into the already frozen canonical
 * `roverire.session-event.v1` log. It never reads a real DSH or Pi profile,
 * session, credential, extension, or setting.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  GatewayError, SESSION_EVENT_SCHEMA, type CoreSession, type EventBatch, type LookupResult,
  type SessionLogEntry, type SnapshotPage, type SnapshotTask, type TurnOutcome,
} from '../../src/gateway-wire.js';
import type { CreateSessionInput, SubmitTurnInput } from '../../src/gateway-transport.js';
import type { JsonValue } from '../../src/json.js';
import { presentConversation, type ConversationView } from '../../src/conversation-view.js';
import { MemoryReplicaStore, SessionReplica, type ReplicaTransport } from '../../src/session-replica.js';
import { RovewireConnect, type RemoteConversation } from '../../src/rovewire-connect.js';
import {
  AGENT_PROFILE_SCHEMA, type AgentPermissionPreset, type RemoteDevice,
} from '../../src/workspace-policy.js';

/** Test peer classes. No credential or real device identity is modelled. */
export type FixturePeer = 'paired' | 'unpaired' | 'revoked' | 'disabled';
/** The proposed host-session capability is either available or fails closed. */
export type HostAvailability = 'ok' | 'unsupported' | 'unavailable';

const UNREGISTERED = '__unregistered';
const OWNER = 'pi-fixture-requester';

/** A Pi profile used only by this fixture. It is not a production capability. */
export const PI_FIXTURE_PRESET: AgentPermissionPreset = {
  id: 'pi-read-only',
  label: 'Pi read only',
  profile: {
    schema: AGENT_PROFILE_SCHEMA,
    software: 'pi',
    permissions: { workspace_write: false, network: false, approval_policy: 'never' },
  },
};

/** The requester-side device described by this fixture. */
export const PI_FIXTURE_DEVICE: RemoteDevice = {
  id: 'pi-host',
  label: 'Pi host fixture',
  workspaces: [
    { id: 'pi-workspace', label: 'pi-workspace', ceiling: { software: 'pi', workspaceWrite: false, network: false } },
    { id: 'pi-readonly', label: 'pi-readonly', ceiling: { software: 'pi', workspaceWrite: false, network: false } },
  ],
};

export interface FixtureWorkspace {
  readonly id: string;
  readonly label: string;
  readonly canCreate: boolean;
}

export interface HostSessionSummary {
  readonly nativeSessionId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly busy: boolean;
  readonly createdAt: number;
  readonly modifiedAt: number;
  readonly messageCount: number;
}

export interface HostCatalog {
  readonly workspaces: readonly FixtureWorkspace[];
  readonly sessions: readonly HostSessionSummary[];
}

export interface HostWorkspaceGroup {
  readonly workspace: FixtureWorkspace;
  readonly sessions: readonly HostSessionSummary[];
}

interface DetailEntry {
  readonly content: string;
  readonly sha256: string;
}

interface FixtureSession {
  readonly nativeSessionId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly createdAt: number;
  title: string;
  log: SessionLogEntry[];
  live: SessionLogEntry[];
  tasks: SnapshotTask[];
  running: boolean;
  readonly details: Map<string, DetailEntry>;
  readDenied: boolean;
}

interface RequestRecord {
  readonly requestId: string;
  readonly peer: FixturePeer;
  readonly kind: 'create' | 'turn';
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly prompt: string;
  readonly taskId: string;
  readonly attemptId: string;
  state: 'running' | 'completed';
}

export interface HostSessionFixtureOptions {
  /** Visible marker placed in the seeded history. */
  readonly historyMarker?: string;
  /** Make the next turn execute successfully but lose its reply. */
  readonly dropNextReceipt?: boolean;
}

/** Deterministic Core session id for one native Pi session identity. */
export function coreSessionId(nativeSessionId: string): string {
  const digest = createHash('sha256').update('pi-fixture:' + nativeSessionId).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function event(
  sessionId: string,
  cursor: number,
  eventKind: string,
  payload: JsonValue,
  extra: { taskId?: string; attemptId?: string; stepId?: string } = {},
): SessionLogEntry {
  return {
    schema: SESSION_EVENT_SCHEMA,
    session_id: sessionId,
    session_cursor: cursor,
    event_kind: eventKind,
    occurred_at: 1_700_000_000 + cursor,
    ...(extra.taskId === undefined ? {} : { task_id: extra.taskId }),
    ...(extra.attemptId === undefined ? {} : { attempt_id: extra.attemptId }),
    ...(extra.stepId === undefined ? {} : { step_id: extra.stepId }),
    payload,
  } as SessionLogEntry;
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function taskState(state: string): JsonValue {
  return { state };
}

/**
 * In-memory Pi-shaped host with the proposed host-session operations.
 *
 * The op names are deliberately local to this fixture. They are not added to
 * `GatewayTransport`, the Hello capability list, or Core.
 */
export class PiHostSessionFixture {
  readonly historyMarker: string;
  readonly privateMarker: string;
  readonly #workspaces: readonly FixtureWorkspace[] = [
    { id: 'pi-workspace', label: 'pi-workspace', canCreate: true },
    { id: 'pi-readonly', label: 'pi-readonly', canCreate: false },
  ];
  readonly #sessions = new Map<string, FixtureSession>();
  readonly #byCore = new Map<string, FixtureSession>();
  readonly #requests = new Map<string, RequestRecord>();
  readonly #requestOrder: RequestRecord[] = [];
  #availability: HostAvailability = 'ok';
  #dropReceipt: boolean;
  #taskSequence = 0;
  executions = 0;
  deduplicated = 0;
  lookups = 0;

  constructor(options: HostSessionFixtureOptions = {}) {
    this.historyMarker = options.historyMarker ?? 'pi-history-' + randomBytes(6).toString('hex');
    this.privateMarker = 'pi-private-' + randomBytes(6).toString('hex');
    this.#dropReceipt = options.dropNextReceipt ?? false;
    this.#seed('pi-session-history', 'pi-workspace', 'Existing Pi history', [
      ['user_input', { text: this.historyMarker }],
      ['agent_output', { text: 'Prior Pi answer for the seeded session' }],
      ['host.event', {
        optional: true, host: 'pi', event: 'pi.private_context.v1',
        render_hint: 'omit', summary: { private: this.privateMarker },
      }],
    ]);
    this.#seed('pi-session-readonly', 'pi-readonly', 'Read-only workspace history', [
      ['user_input', { text: 'readonly-workspace-marker' }],
      ['agent_output', { text: 'Read-only history reply' }],
    ]);
    this.#seed('pi-session-orphan', UNREGISTERED, 'Unregistered Pi session', [
      ['user_input', { text: 'orphan-session-marker' }],
    ]);
  }

  /** Switch the host between available and failing modes. */
  setAvailability(availability: HostAvailability): void {
    this.#availability = availability;
  }

  /** Configure the next submit to execute and then lose its reply. */
  dropNextReceipt(): void {
    this.#dropReceipt = true;
  }

  /** Native session ids in insertion order, for assertions. */
  sessionIds(): readonly string[] {
    return [...this.#sessions.keys()];
  }

  /** The most recent turn request ids, for lost-receipt assertions. */
  turnRequests(): readonly RequestRecord[] {
    return this.#requestOrder.filter((record) => record.kind === 'turn').map((record) => ({ ...record }));
  }

  /** Proposed `host_catalog` operation, authorized per peer. */
  catalog(peer: FixturePeer = 'paired'): HostCatalog {
    this.#assertPeer(peer);
    if (this.#availability === 'unsupported') {
      throw new GatewayError('unsupported_capability', 'The Pi host has no host-session catalog capability');
    }
    if (this.#availability === 'unavailable') {
      throw new GatewayError('gateway_unavailable', 'The Pi host is unavailable');
    }
    return {
      workspaces: this.#workspaces.map((workspace) => ({ ...workspace })),
      sessions: [...this.#sessions.values()].map((session) => this.#summary(session)),
    };
  }

  /** Group the catalog by registered workspace; unregistered sessions stay separate. */
  groupedCatalog(peer: FixturePeer = 'paired'): readonly HostWorkspaceGroup[] {
    const catalog = this.catalog(peer);
    const groups: HostWorkspaceGroup[] = catalog.workspaces.map((workspace) => ({
      workspace,
      sessions: catalog.sessions.filter((session) => session.workspaceId === workspace.id),
    }));
    const orphaned = catalog.sessions.filter((session) => session.workspaceId === UNREGISTERED);
    if (orphaned.length > 0) {
      groups.push({
        workspace: { id: UNREGISTERED, label: 'Other conversations', canCreate: false },
        sessions: orphaned,
      });
    }
    return groups;
  }

  /** Proposed `host_bind`/open operation. It creates no task or attempt. */
  open(peer: FixturePeer, nativeSessionId: string): { sessionId: string; nativeSessionId: string; cursor: number } {
    this.#assertPeer(peer);
    const session = this.#sessions.get(nativeSessionId);
    if (session === undefined) throw new GatewayError('not_found', 'Pi session no longer exists');
    if (session.running) throw new GatewayError('busy', 'The Pi session is already running');
    return { sessionId: session.sessionId, nativeSessionId: session.nativeSessionId, cursor: -1 };
  }

  /** Proposed authorized create operation. The workspace grant is authoritative. */
  create(peer: FixturePeer, workspaceId: string, requestId: string): { sessionId: string; nativeSessionId: string } {
    this.#assertPeer(peer);
    const workspace = this.#workspaces.find((entry) => entry.id === workspaceId);
    if (workspace === undefined) throw new GatewayError('not_found', 'Unknown Pi workspace');
    if (!workspace.canCreate) {
      throw new GatewayError('grant_denied', 'The device has no create grant for this workspace');
    }
    const prior = this.#requests.get(requestId);
    if (prior !== undefined) {
      if (prior.kind !== 'create' || prior.workspaceId !== workspaceId || prior.peer !== peer) {
        throw new GatewayError('conflict', 'Request ID already used for another create');
      }
      return { sessionId: prior.sessionId, nativeSessionId: prior.nativeSessionId };
    }
    const nativeSessionId = 'pi-session-' + createHash('sha256').update(peer + ':' + requestId)
      .digest('hex').slice(0, 12);
    const session = this.#emptySession(nativeSessionId, workspaceId, 'New Pi session');
    const record: RequestRecord = {
      requestId, peer, kind: 'create', workspaceId, sessionId: session.sessionId,
      nativeSessionId, prompt: '', taskId: '', attemptId: '', state: 'completed',
    };
    this.#requests.set(requestId, record);
    this.#requestOrder.push(record);
    return { sessionId: session.sessionId, nativeSessionId };
  }

  /** Proposed read operation over the canonical cursor. */
  read(peer: FixturePeer, sessionId: string, after = -1, maxEntries = 256): {
    events: readonly SessionLogEntry[];
    cursor: number;
    latestCursor: number;
    running: boolean;
    more: boolean;
  } {
    this.#assertPeer(peer);
    const session = this.#sessionByCore(sessionId);
    if (session.readDenied) throw new GatewayError('grant_denied', 'The device cannot read this Pi session');
    if (after > session.log.length) throw new GatewayError('stale_cursor', 'Pi session cursor is ahead of its log');
    const start = after < 0 ? 0 : after;
    const entries = session.log.filter((entry) => entry.session_cursor > start).slice(0, maxEntries);
    const cursor = entries.at(-1)?.session_cursor ?? start;
    return {
      events: entries,
      cursor,
      latestCursor: session.log.length,
      running: session.running,
      more: cursor < session.log.length,
    };
  }

  /** Proposed submit operation. Same ID never executes a second turn. */
  submit(peer: FixturePeer, sessionId: string, requestId: string, prompt: string): TurnOutcome {
    this.#assertPeer(peer);
    const session = this.#sessionByCore(sessionId);
    const prior = this.#requests.get(requestId);
    if (prior !== undefined) {
      if (prior.kind !== 'turn' || prior.peer !== peer || prior.sessionId !== sessionId || prior.prompt !== prompt) {
        throw new GatewayError('conflict', 'Request ID already used for another turn');
      }
      this.deduplicated += 1;
      return this.#outcome(prior);
    }
    if (session.running) throw new GatewayError('busy', 'The Pi session is already processing a turn');
    const taskId = this.#nextId();
    const attemptId = this.#nextId();
    const stepId = randomUUID();
    const record: RequestRecord = {
      requestId, peer, kind: 'turn', workspaceId: session.workspaceId, sessionId,
      nativeSessionId: session.nativeSessionId, prompt, taskId, attemptId, state: 'running',
    };
    this.#requests.set(requestId, record);
    this.#requestOrder.push(record);
    this.executions += 1;
    session.running = true;
    session.title = prompt.trim().slice(0, 64) || 'New Pi session';
    session.tasks = [...session.tasks, {
      task_id: taskId, state: 'running',
      attempts: [{ attempt_id: attemptId, outcome: 'running', resumes_attempt_id: null }],
    }];
    session.log.push(
      event(sessionId, session.log.length + 1, 'user_input', { text: prompt },
        { taskId, attemptId, stepId }),
      event(sessionId, session.log.length + 2, 'task_state', taskState('running'),
        { taskId, attemptId, stepId }),
      event(sessionId, session.log.length + 3, 'attempt_state', { outcome: 'running' },
        { taskId, attemptId, stepId }),
    );
    if (this.#dropReceipt) {
      this.#dropReceipt = false;
      throw new GatewayError('timeout', 'The Pi reply was lost after execution was admitted');
    }
    return this.#outcome(record);
  }

  /**
   * Publish an ephemeral running hint. These entries never enter the durable
   * log, are never replayed, and consume no canonical cursor.
   */
  progress(peer: FixturePeer, sessionId: string): ConversationView {
    this.#assertPeer(peer);
    const session = this.#sessionByCore(sessionId);
    if (!session.running) throw new GatewayError('conflict', 'No Pi turn is running');
    const record = this.#latestRunningTurn(sessionId);
    const base = session.log.length;
    session.live = [
      event(sessionId, base + 1, 'reasoning_text', { text: 'Inspecting the Pi session before settling' },
        { taskId: record.taskId, attemptId: record.attemptId }),
      event(sessionId, base + 2, 'tool_call', {
        name: 'bash', operation: 'inspect', status: 'running',
        summary: 'Running a side-effect-free fixture command',
      }, { taskId: record.taskId, attemptId: record.attemptId }),
      event(sessionId, base + 3, 'agent_output', { text: 'Draft text visible before settle' },
        { taskId: record.taskId, attemptId: record.attemptId }),
    ];
    return this.#view(session, true);
  }

  /** Publish the single durable final text and tool result, then settle the turn. */
  settle(peer: FixturePeer, sessionId: string, finalText = 'Pi completed the fixture request'): TurnOutcome {
    this.#assertPeer(peer);
    const session = this.#sessionByCore(sessionId);
    const record = this.#latestRunningTurn(sessionId);
    const stepId = randomUUID();
    const content = JSON.stringify({ arguments: { command: 'fixture-inspect' }, result: 'fixture tool result' });
    const sha256 = digest(content);
    const detailRef = 'sha256/' + sha256;
    const next = session.log.length;
    session.log.push(
      event(sessionId, next + 1, 'tool_call', {
        name: 'bash', operation: 'inspect', status: 'completed',
        summary: 'Tool call bash: completed', detail_ref: detailRef,
      }, { taskId: record.taskId, attemptId: record.attemptId, stepId }),
      event(sessionId, next + 2, 'agent_output', { text: finalText },
        { taskId: record.taskId, attemptId: record.attemptId, stepId }),
      event(sessionId, next + 3, 'attempt_state', { outcome: 'completed' },
        { taskId: record.taskId, attemptId: record.attemptId, stepId }),
      event(sessionId, next + 4, 'task_state', taskState('completed'),
        { taskId: record.taskId, attemptId: record.attemptId, stepId }),
    );
    session.details.set(detailRef, { content, sha256 });
    session.tasks = session.tasks.map((task) => task.task_id === record.taskId
      ? { ...task, state: 'completed', attempts: task.attempts.map((attempt) => ({ ...attempt, outcome: 'completed' })) }
      : task);
    session.running = false;
    session.live = [];
    record.state = 'completed';
    return this.#outcome(record);
  }

  /** Proposed lookup: a lost reply is resolved from the original admission record. */
  lookup(peer: FixturePeer, requestId: string): LookupResult {
    this.#assertPeer(peer);
    this.lookups += 1;
    const record = this.#requests.get(requestId);
    if (record === undefined) return { kind: 'not_found', record: undefined };
    if (record.kind === 'create') {
      return {
        kind: 'session_created',
        record: {
          schema: 'roverire.session.v1', session_id: record.sessionId,
          workspace_id: record.workspaceId, owner: OWNER, created_at: this.#sessions.get(record.nativeSessionId)?.createdAt ?? 0,
        },
      };
    }
    return {
      kind: 'task',
      record: {
        session_id: record.sessionId, request_id: record.requestId,
        task_id: record.taskId, attempt_id: record.attemptId,
        state: record.state, ...(record.state === 'completed' ? { outcome: 'completed' } : {}),
      },
    };
  }

  /** Authorized detail read. A reference is not an access grant. */
  detail(peer: FixturePeer, sessionId: string, detailRef: string): { content: string; sha256: string } {
    this.#assertPeer(peer);
    const session = this.#sessionByCore(sessionId);
    if (session.readDenied) throw new GatewayError('grant_denied', 'The device cannot read this Pi session');
    const detail = session.details.get(detailRef);
    if (detail === undefined) throw new GatewayError('not_found', 'Detail is not available for this Pi session');
    return { content: detail.content, sha256: detail.sha256 };
  }

  /** Deny read/detail for one session, as a revocation would. */
  denyRead(sessionId: string): void {
    this.#sessionByCore(sessionId).readDenied = true;
  }

  /** A cancellation request without documented Pi abort evidence is unsupported. */
  cancel(peer: FixturePeer, sessionId: string, attemptId: string): { status: 'unsupported' } {
    this.#assertPeer(peer);
    const session = this.#sessionByCore(sessionId);
    if (!session.running || this.#latestRunningTurn(sessionId).attemptId !== attemptId) {
      throw new GatewayError('conflict', 'Cancellation does not target the running attempt');
    }
    return { status: 'unsupported' };
  }

  /** The native DSH conversation projection for one session. */
  present(sessionId: string, includeLive = false): ConversationView {
    const session = this.#sessionByCore(sessionId);
    return this.#view(session, includeLive);
  }

  /** Build the production requester objects over this fixture. */
  requester(peer: FixturePeer = 'paired'): {
    gateway: HostSessionGateway;
    replica: SessionReplica;
    connect: RovewireConnect;
    open: (nativeSessionId: string, presetId?: string) => Promise<{
      conversation: RemoteConversation;
      sessionId: string;
      workspaceId: string;
      createdAt: number;
      presetId: string;
    }>;
  } {
    const gateway = new HostSessionGateway(this, peer);
    const replica = new SessionReplica({
      store: new MemoryReplicaStore(),
      transport: new HostSessionReplicaTransport(this, peer),
    });
    const connect = new RovewireConnect(gateway, replica, PI_FIXTURE_DEVICE, [PI_FIXTURE_PRESET]);
    return {
      gateway,
      replica,
      connect,
      open: async (nativeSessionId, presetId = PI_FIXTURE_PRESET.id) => {
        const opened = this.open(peer, nativeSessionId);
        const established = await this.gatewaySession(gateway, opened.sessionId);
        const conversation = connect.openExisting(opened.sessionId, {
          workspaceId: established.workspaceId,
          createdAt: established.createdAt,
          presetId,
        });
        return { conversation, sessionId: opened.sessionId, ...established, presetId };
      },
    };
  }

  /** Catalog shape consumed by the existing DSH requester UI. */
  uiState(peer: FixturePeer = 'paired'): {
    device: { id: string; label: string; workspaces: { id: string; label: string; canCreate: boolean }[] };
    sessions: {
      sessionId: string; deviceId: string; workspaceId: string; title: string;
      pending: boolean; confirmedCursor: number;
    }[];
    presets: readonly AgentPermissionPreset[];
    hostSessions: true;
    settings: Record<string, never>;
  } {
    const groups = this.groupedCatalog(peer);
    return {
      device: {
        id: PI_FIXTURE_DEVICE.id,
        label: PI_FIXTURE_DEVICE.label ?? PI_FIXTURE_DEVICE.id,
        workspaces: groups.map((group) => ({ ...group.workspace })),
      },
      sessions: groups.flatMap((group) => group.sessions.map((session) => ({
        sessionId: session.sessionId,
        deviceId: PI_FIXTURE_DEVICE.id,
        workspaceId: session.workspaceId,
        title: session.title,
        pending: session.busy,
        confirmedCursor: this.#sessions.get(session.nativeSessionId)?.log.length ?? 0,
      }))),
      presets: [PI_FIXTURE_PRESET],
      hostSessions: true,
      settings: {},
    };
  }

  // ------------------------------------------------------------- internals

  #assertPeer(peer: FixturePeer): void {
    if (peer === 'unpaired') throw new GatewayError('authentication', 'Device is not paired');
    if (peer === 'revoked') throw new GatewayError('revoked', 'Device access was revoked');
    if (peer === 'disabled') throw new GatewayError('grant_denied', 'Device is disabled');
  }

  #seed(nativeSessionId: string, workspaceId: string, title: string, entries: readonly [string, JsonValue][]): void {
    const session = this.#emptySession(nativeSessionId, workspaceId, title);
    for (const [eventKind, payload] of entries) {
      session.log.push(event(session.sessionId, session.log.length + 1, eventKind, payload));
    }
  }

  #emptySession(nativeSessionId: string, workspaceId: string, title: string): FixtureSession {
    const session: FixtureSession = {
      nativeSessionId,
      sessionId: coreSessionId(nativeSessionId),
      workspaceId,
      createdAt: 1_700_000_000,
      title,
      log: [],
      live: [],
      tasks: [],
      running: false,
      details: new Map(),
      readDenied: false,
    };
    this.#sessions.set(nativeSessionId, session);
    this.#byCore.set(session.sessionId, session);
    return session;
  }

  #sessionByCore(sessionId: string): FixtureSession {
    const session = this.#byCore.get(sessionId);
    if (session === undefined) throw new GatewayError('not_found', 'Unknown Pi session');
    return session;
  }

  #summary(session: FixtureSession): HostSessionSummary {
    const messages = session.log.filter((entry) =>
      entry.event_kind === 'user_input' || entry.event_kind === 'agent_output').length;
    return {
      nativeSessionId: session.nativeSessionId,
      sessionId: session.sessionId,
      workspaceId: session.workspaceId,
      title: session.title,
      busy: session.running,
      createdAt: session.createdAt,
      modifiedAt: session.log.at(-1)?.occurred_at ?? session.createdAt,
      messageCount: messages,
    };
  }

  #nextId(): string {
    this.#taskSequence += 1;
    const suffix = String(this.#taskSequence).padStart(12, '0');
    return '00000000-0000-4000-8000-' + suffix;
  }

  #outcome(record: RequestRecord): TurnOutcome {
    return {
      task_id: record.taskId,
      attempt_id: record.attemptId,
      state: record.state === 'completed' ? 'completed' : 'running',
    };
  }

  #latestRunningTurn(sessionId: string): RequestRecord {
    const record = [...this.#requestOrder].reverse().find((entry) => entry.kind === 'turn'
      && entry.sessionId === sessionId && entry.state === 'running');
    if (record === undefined) throw new GatewayError('conflict', 'No running Pi turn');
    return record;
  }

  #view(session: FixtureSession, includeLive: boolean): ConversationView {
    return presentConversation({
      sessionId: session.sessionId,
      confirmedCursor: session.log.length,
      ackPending: false,
      session: {
        schema: 'roverire.session.v1',
        session_id: session.sessionId,
        workspace_id: session.workspaceId,
        owner: OWNER,
        created_at: session.createdAt,
        busy: session.running,
      },
      tasks: session.tasks,
      entries: includeLive ? [...session.log, ...session.live] : [...session.log],
      details: [],
    });
  }

  async gatewaySession(gateway: HostSessionGateway, sessionId: string): Promise<{
    workspaceId: string; createdAt: number;
  }> {
    return await gateway.sessionMetadata(sessionId);
  }
}

/** Test-only adapter from fixture operations to `RovewireConnect`'s gateway surface. */
export class HostSessionGateway {
  constructor(private readonly host: PiHostSessionFixture, private readonly peer: FixturePeer = 'paired') {}

  async sessionMetadata(sessionId: string): Promise<{ workspaceId: string; createdAt: number }> {
    const summary = this.host.uiState(this.peer).sessions.find((session) => session.sessionId === sessionId);
    if (summary === undefined) throw new GatewayError('not_found', 'Unknown Pi session');
    const all = this.host.catalog(this.peer).sessions.find((session) => session.sessionId === sessionId);
    return { workspaceId: summary.workspaceId, createdAt: all?.createdAt ?? 0 };
  }

  async createSession(input: CreateSessionInput): Promise<CoreSession> {
    const created = this.host.create(this.peer, input.workspaceId, input.requestId);
    const metadata = await this.sessionMetadata(created.sessionId);
    return {
      session_id: created.sessionId,
      workspace_id: metadata.workspaceId,
      owner: OWNER,
      created_at: metadata.createdAt,
    };
  }

  async submitTurn(input: SubmitTurnInput): Promise<TurnOutcome> {
    return this.host.submit(this.peer, input.sessionId, input.requestId, input.prompt);
  }

  async lookup(input: { requestId: string }): Promise<LookupResult> {
    return this.host.lookup(this.peer, input.requestId);
  }
}

/** Test-only replica transport over the fixture's bounded read and detail operations. */
export class HostSessionReplicaTransport implements ReplicaTransport {
  constructor(private readonly host: PiHostSessionFixture, private readonly peer: FixturePeer = 'paired') {}

  async eventsAfter(input: { sessionId: string; savedCursor: number; maxEntries?: number }): Promise<EventBatch> {
    const page = this.host.read(this.peer, input.sessionId, input.savedCursor, input.maxEntries ?? 256);
    return { entries: page.events, latestCursor: page.latestCursor };
  }

  async ackCursor(): Promise<void> {}

  async getSessionSnapshot(input: {
    sessionId: string; afterCursor: number; maxEntries: number;
  }): Promise<SnapshotPage> {
    const page = this.host.read(this.peer, input.sessionId, input.afterCursor, input.maxEntries);
    const summary = this.host.catalog(this.peer).sessions.find((session) => session.sessionId === input.sessionId);
    return {
      session: {
        schema: 'roverire.session.v1', session_id: input.sessionId,
        workspace_id: summary?.workspaceId ?? UNREGISTERED, owner: OWNER,
        created_at: summary?.createdAt ?? 0, busy: page.running,
      },
      tasks: [],
      log: page.events,
      nextCursor: page.cursor,
      snapshotCursor: page.latestCursor,
      hasMore: page.more,
    };
  }

  async getDetail(input: { sessionId: string; detailRef: string }): Promise<{ content: string }> {
    return { content: this.host.detail(this.peer, input.sessionId, input.detailRef).content };
  }
}

/** Test-only helper for locating one projected tool row by its native event. */
export function toolRows(view: ConversationView) {
  return view.rows.filter((row) => row.kind === 'tool');
}

/** Test-only helper for one confirmed detail row cursor. */
export function detailCursor(view: ConversationView): number | undefined {
  return view.rows.find((row) => row.kind === 'tool' && row.hasDetail)?.cursor;
}

/** Test-only helper that asserts the fixture never surfaces a private marker. */
export function visibleText(view: ConversationView): string {
  return view.rows.map((row) => row.kind === 'user' || row.kind === 'agent' || row.kind === 'reasoning'
    ? row.text
    : row.kind === 'tool' ? row.summary : '').join('\n');
}

