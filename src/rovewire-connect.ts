import { randomUUID } from 'node:crypto';
import type { CreateSessionInput, GatewayTransport, SubmitTurnInput } from './gateway-transport.js';
import { GatewayError, isGatewayError, parseCoreSession, parseTurnOutcome, type CoreSession,
  type TurnOutcome } from './gateway-wire.js';
import { presentConversation, detailId, type ConversationView } from './conversation-view.js';
import { ReplicaError, type DetailView, type PullReport, type SessionReplica } from './session-replica.js';
import {
  requireFullAccessConsent, validateProfile, WorkspacePolicyError,
  type AgentPermissionPreset, type ConfirmFullAccess, type RemoteDevice,
} from './workspace-policy.js';

type SessionGateway = Pick<GatewayTransport, 'createSession' | 'submitTurn' | 'lookup'>;

export interface NewSessionSelection {
  readonly deviceId: string;
  readonly workspaceId: string;
  readonly presetId: string;
}

export interface NewSessionScreen {
  readonly device: RemoteDevice | undefined;
  readonly presets: readonly AgentPermissionPreset[];
  create(selection: NewSessionSelection): Promise<RemoteConversation>;
  recoverCreation(): Promise<RemoteConversation | null>;
}

export interface RemoteConversation {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly createdAt: number;
  readonly presetId: string;
  readonly canSubmit: boolean;
  submit(prompt: string): Promise<TurnOutcome>;
  recoverTurn(): Promise<TurnOutcome | null>;
  read(): Promise<ConversationView>;
  refresh(): Promise<PullReport>;
  expandDetail(cursor: number): Promise<DetailView>;
}

export interface RovewireConnectHost {
  registerNavigation(entry: {
    readonly id: 'rovewire-connect';
    readonly label: 'Rovewire Connect';
    open(): NewSessionScreen;
  }): () => void;
  confirmFullAccess: ConfirmFullAccess;
}

const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'outcome_unknown']);

function rejectedBeforeAdmission(error: unknown): boolean {
  return isGatewayError(error) && [
    'authentication', 'revoked', 'grant_denied', 'backpressure',
    'payload_too_large', 'unsupported_capability', 'ingress_rejected', 'closed',
  ].includes(error.code);
}

class Conversation implements RemoteConversation {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly createdAt: number;
  readonly presetId: string;
  readonly #gateway: SessionGateway;
  readonly #replica: SessionReplica;
  readonly #isOpen: () => boolean;
  #pending: SubmitTurnInput | undefined;
  #inFlight = false;
  #activeTask: string | undefined;

  constructor(
    session: Pick<CoreSession, 'session_id' | 'workspace_id' | 'created_at'>,
    gateway: SessionGateway,
    replica: SessionReplica,
    isOpen: () => boolean,
    presetId: string,
  ) {
    this.sessionId = session.session_id;
    this.workspaceId = session.workspace_id;
    this.createdAt = session.created_at;
    this.presetId = presetId;
    this.#gateway = gateway;
    this.#replica = replica;
    this.#isOpen = isOpen;
  }

  get canSubmit(): boolean {
    return this.#isOpen() && !this.#inFlight && this.#pending === undefined && this.#activeTask === undefined;
  }

  async submit(prompt: string): Promise<TurnOutcome> {
    if (!this.canSubmit) throw new GatewayError('backpressure', 'The previous turn must be resolved first');
    if (!prompt.trim()) throw new GatewayError('invalid_request', 'Enter an instruction');
    const input = { requestId: randomUUID(), sessionId: this.sessionId, prompt };
    this.#pending = input;
    this.#inFlight = true;
    try {
      return this.#complete(await this.#gateway.submitTurn(input));
    } catch (error) {
      if (rejectedBeforeAdmission(error)) this.#pending = undefined;
      throw error;
    } finally {
      this.#inFlight = false;
    }
  }

  async recoverTurn(): Promise<TurnOutcome | null> {
    this.#requireOpen();
    const pending = this.#pending;
    if (this.#inFlight) throw new GatewayError('backpressure', 'A turn operation is already in progress');
    if (pending === undefined) return null;
    this.#inFlight = true;
    try {
      const result = await this.#gateway.lookup({ requestId: pending.requestId });
      if (result.kind === 'not_found') return null;
      if (result.kind !== 'task' || result.record?.session_id !== pending.sessionId
          || result.record.request_id !== pending.requestId) {
        throw new GatewayError('invalid_request', 'Turn lookup did not match the pending request');
      }
      return this.#complete(parseTurnOutcome(result.record, 'lookup'));
    } finally {
      this.#inFlight = false;
    }
  }

  async read(): Promise<ConversationView> {
    this.#requireOpen();
    const state = await this.#replica.read(this.sessionId);
    if (this.#activeTask === undefined) {
      const active = state?.tasks.find((task) => !TERMINAL_STATES.has(task.state));
      if (active !== undefined) this.#activeTask = active.task_id;
    }
    return presentConversation(state);
  }

  async refresh(): Promise<PullReport> {
    this.#requireOpen();
    let report: PullReport;
    try {
      report = await this.#replica.pull(this.sessionId);
    } catch (error) {
      if (!(error instanceof ReplicaError) || error.code !== 'stale_cursor') throw error;
      report = await this.#replica.recoverSnapshot(this.sessionId);
    }
    const taskId = this.#activeTask;
    if (taskId !== undefined) {
      const task = (await this.#replica.read(this.sessionId))?.tasks.find((entry) => entry.task_id === taskId);
      if (task !== undefined && TERMINAL_STATES.has(task.state)) this.#activeTask = undefined;
    }
    return report;
  }

  async expandDetail(cursor: number): Promise<DetailView> {
    this.#requireOpen();
    const state = await this.#replica.read(this.sessionId);
    const id = detailId(state?.entries.find((entry) => entry.session_cursor === cursor));
    if (id === undefined) throw new ReplicaError('invalid_input', 'This row has no detail');
    const pin = id.startsWith('sha256/') ? { sha256: id.slice('sha256/'.length) } : {};
    return await this.#replica.detail(this.sessionId, { id, ...pin });
  }

  #complete(outcome: TurnOutcome): TurnOutcome {
    this.#pending = undefined;
    this.#activeTask = TERMINAL_STATES.has(outcome.state) ? undefined : outcome.task_id;
    return outcome;
  }

  /** The preset the Session was created with; an empty string means it came from a restored record. */
  get permissionPresetId(): string {
    return this.presetId;
  }

  #requireOpen(): void {
    if (!this.#isOpen()) throw new GatewayError('closed', 'Rovewire Connect was disposed');
  }
}

/** Mounts the interactive screen through a confirmed host navigation and renderer adapter. */
export class RovewireConnect {
  readonly #gateway: SessionGateway;
  readonly #replica: SessionReplica;
  readonly #device: RemoteDevice | undefined;
  readonly #presets: readonly AgentPermissionPreset[];
  readonly #mounts = new Set<() => void>();
  #closed = false;

  constructor(gateway: SessionGateway, replica: SessionReplica, device: RemoteDevice | undefined,
    presets: readonly AgentPermissionPreset[]) {
    this.#gateway = gateway;
    this.#replica = replica;
    this.#device = device;
    this.#presets = presets;
  }

  /** Open a New Session screen bound to this connection (host adapter entry point). */
  open(confirmFullAccess?: ConfirmFullAccess): NewSessionScreen {
    if (this.#closed) throw new GatewayError('closed', 'Rovewire Connect was disposed');
    const isOpen = () => !this.#closed;
    return this.#newSessionScreen(isOpen, confirmFullAccess ?? (async () => false));
  }

  /**
   * Bind an already known Session to its durable replica for offline reads.
   * The caller supplies only metadata the replica may not have persisted yet;
   * no Gateway call is made here, so a click opens instantly from cache.
   */
  openExisting(
    sessionId: string,
    metadata: { workspaceId: string; createdAt: number; presetId: string },
  ): RemoteConversation {
    if (this.#closed) throw new GatewayError('closed', 'Rovewire Connect was disposed');
    return new Conversation(
      { session_id: sessionId, workspace_id: metadata.workspaceId, created_at: metadata.createdAt },
      this.#gateway,
      this.#replica,
      () => !this.#closed,
      metadata.presetId,
    );
  }

  mount(host: RovewireConnectHost): () => void {
    if (this.#closed) throw new GatewayError('closed', 'Rovewire Connect was disposed');
    let active = true;
    const isOpen = () => active && !this.#closed;
    const unregister = host.registerNavigation({
      id: 'rovewire-connect',
      label: 'Rovewire Connect',
      open: () => this.#newSessionScreen(isOpen, host.confirmFullAccess.bind(host)),
    });
    const dispose = () => {
      if (!active) return;
      active = false;
      this.#mounts.delete(dispose);
      unregister();
    };
    this.#mounts.add(dispose);
    return dispose;
  }

  close(): void {
    this.#closed = true;
    for (const dispose of this.#mounts) dispose();
  }

  #newSessionScreen(isOpen: () => boolean, confirm: ConfirmFullAccess): NewSessionScreen {
    let inFlight = false;
    let pending: CreateSessionInput | undefined;
    let pendingPresetId = this.#presets[0]?.id ?? 'read-only';
    const requireReady = () => {
      if (!isOpen()) throw new GatewayError('closed', 'Rovewire Connect was disposed');
      if (inFlight) throw new GatewayError('backpressure', 'Session creation is in progress');
    };
    const complete = (session: CoreSession, presetId: string) => {
      if (session.workspace_id !== pending?.workspaceId) {
        throw new GatewayError('conflict', 'Gateway Session did not match the selected workspace');
      }
      pending = undefined;
      return new Conversation(session, this.#gateway, this.#replica, isOpen, presetId);
    };

    return {
      device: structuredClone(this.#device),
      presets: structuredClone(this.#presets),
      create: async (selection) => {
        requireReady();
        if (pending !== undefined) throw new GatewayError('backpressure', 'Recover the pending Session creation first');
        const device = this.#device;
        const workspace = device?.workspaces.find((item) => item.id === selection.workspaceId);
        const preset = this.#presets.find((item) => item.id === selection.presetId);
        if (device === undefined || device.id !== selection.deviceId || workspace === undefined || preset === undefined) {
          throw new WorkspacePolicyError('Select a configured device, exposed workspace, and permission preset');
        }
        const profile = validateProfile(preset.profile, workspace.ceiling ?? {});
        inFlight = true;
        try {
          await requireFullAccessConsent(workspace.mode ?? 'whitelist',
            { scope: 'create-session', workspaceId: workspace.id, deviceId: device.id }, confirm);
          if (!isOpen()) throw new GatewayError('closed', 'Rovewire Connect was disposed');
          pending = { requestId: randomUUID(), workspaceId: workspace.id, profileJson: JSON.stringify(profile) };
          pendingPresetId = preset.id;
          return complete(await this.#gateway.createSession(pending), preset.id);
        } catch (error) {
          if (rejectedBeforeAdmission(error)) pending = undefined;
          throw error;
        } finally {
          inFlight = false;
        }
      },
      recoverCreation: async () => {
        requireReady();
        if (pending === undefined) return null;
        inFlight = true;
        try {
          const result = await this.#gateway.lookup({ requestId: pending.requestId });
          if (result.kind === 'not_found') return null;
          if (result.kind !== 'session_created') throw new GatewayError('invalid_request', 'Expected a Session receipt');
          return complete(parseCoreSession(result.record, 'lookup'), pendingPresetId);
        } finally {
          inFlight = false;
        }
      },
    };
  }
}
