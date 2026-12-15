/**
 * Client-side state contract for the three-column Rovewire surface.
 *
 * The browser bundle (`client.js`) mirrors this model. Keeping it in TypeScript
 * gives the state linkage a unit-testable shape without requiring a DOM:
 * the left entry expands and focuses the right column, a remote selection
 * moves the middle column onto the replica conversation, and a local Session
 * click returns both the middle column and the native composer seats.
 */
import type { RemoteConversationState, RemotePermissionState, RemoteSessionSummary, RemoteUiResult, RemoteUiState } from './remote-ui.js';
import type { GatewayLayerState, PiLayerState } from './gateway-status.js';

/** Which vertical section the right column is showing. */
export type RightPanelSection = 'devices' | 'workspaces';

/** Read-only status projection shared with the web host. */
export interface GatewayStatusView {
  readonly gateway: GatewayLayerState;
  readonly pi: PiLayerState;
  readonly command: string | null;
  readonly canStart: boolean;
}

/** Observable three-column state. */
export interface ThreeColumnSnapshot {
  readonly rightPanelOpen: boolean;
  readonly activeRightTab: 'rovewire' | null;
  readonly panel: RightPanelSection;
  readonly settingsOpen: boolean;
  readonly mode: 'local' | 'remote';
  readonly activeSessionId: string | undefined;
  readonly sessions: readonly RemoteSessionSummary[];
  readonly permission: RemotePermissionState | undefined;
  readonly remoteBadgeVisible: boolean;
  /** Gateway layer; `stopped` selects the dedicated stopped view. */
  readonly gateway: GatewayLayerState;
  /** Pi adapter layer, shown separately from the Gateway layer. */
  readonly pi: PiLayerState;
  /** Full configured start command, for display and copy. */
  readonly command: string | null;
  /** True when the configured command may be started from this surface. */
  readonly canStart: boolean;
  readonly composer: {
    readonly modelSelectorVisible: boolean;
    readonly modelLoadingVisible: boolean;
    readonly permissionSlotVisible: boolean;
    readonly permissionMode: 'standard' | 'full-access';
  };
}

/** Host surfaces the model drives; the browser bundle binds these to DSH. */
export interface ThreeColumnPorts {
  expandRightPanel(): void;
  focusRightTab(): void;
  selectRemoteMainPanel(): void;
  returnToLocalMainPanel(): void;
  /** Read-only status check; must not connect, spawn, or start anything. */
  checkStatus(): Promise<GatewayStatusView>;
  /** Same command entry as the packaged local launch; may refuse in a browser. */
  startGateway(): Promise<GatewayStatusView>;
  listSessions(): Promise<readonly RemoteSessionSummary[]>;
  createSession(selection: unknown, options?: { confirmed?: boolean }): Promise<RemoteUiResult<RemoteConversationState>>;
  openSession(sessionId: string): Promise<RemoteUiResult<RemoteConversationState>>;
  syncSession(sessionId: string): Promise<RemoteUiResult<RemoteConversationState>>;
  setPermission(sessionId: string, presetId: string, options?: { confirmed?: boolean }): Promise<RemoteUiResult<{ permission: RemotePermissionState }>>;
}

function initial(): ThreeColumnSnapshot {
  return {
    rightPanelOpen: false,
    activeRightTab: null,
    panel: 'devices',
    settingsOpen: false,
    mode: 'local',
    activeSessionId: undefined,
    permission: undefined,
    sessions: [],
    remoteBadgeVisible: false,
    gateway: 'stopped',
    pi: 'unavailable',
    command: null,
    canStart: false,
    composer: { modelSelectorVisible: true, modelLoadingVisible: true,
      permissionSlotVisible: true, permissionMode: 'standard' },
  };
}

function remote(snapshot: ThreeColumnSnapshot): ThreeColumnSnapshot {
  return {
    ...snapshot,
    mode: 'remote',
    remoteBadgeVisible: true,
    composer: { ...snapshot.composer, modelSelectorVisible: false, modelLoadingVisible: false, permissionSlotVisible: true },
  };
}

/** Drives the three columns and exposes an immutable snapshot to the UI. */
export class ThreeColumnModel {
  readonly #ports: ThreeColumnPorts;
  readonly #listeners = new Set<() => void>();
  #state: ThreeColumnSnapshot = initial();
  #selection = 0;

  constructor(ports: ThreeColumnPorts) {
    this.#ports = ports;
  }

  getSnapshot = (): ThreeColumnSnapshot => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  /** The footer entry: expand the right column and focus the Rovewire tab. */
  openFromSidebar(): void {
    this.#ports.expandRightPanel();
    this.#ports.focusRightTab();
    this.#set({ rightPanelOpen: true, activeRightTab: 'rovewire', panel: 'devices' });
  }

  /** The gear toggles the settings card without changing the selection. */
  toggleSettings(): void {
    this.#set({ settingsOpen: !this.#state.settingsOpen });
  }

  selectSection(section: RightPanelSection): void {
    this.#set({ panel: section });
  }

  async refresh(): Promise<void> {
    const status = await this.#ports.checkStatus();
    this.applyStatus(status);
    if (status.gateway === 'stopped') return;
    const sessions = await this.#ports.listSessions();
    this.#set({ sessions });
  }

  /**
   * Read-only status check. It never calls `listSessions`, because that path
   * reaches the Gateway; a stopped Gateway must stay a pure status read.
   */
  async checkStatus(): Promise<GatewayStatusView> {
    const status = await this.#ports.checkStatus();
    this.applyStatus(status);
    return status;
  }

  /** Apply one status projection and drop stale rows once the Gateway is down. */
  applyStatus(status: GatewayStatusView): void {
    if (status.gateway === 'stopped') {
      this.#selection++;
      this.#set({ gateway: 'stopped', pi: status.pi, command: status.command, canStart: status.canStart,
        sessions: [], mode: 'local', activeSessionId: undefined, permission: undefined,
        remoteBadgeVisible: false });
      return;
    }
    this.#set({ gateway: 'ready', pi: status.pi, command: status.command, canStart: status.canStart });
  }

  /**
   * Launch through the configured entry point. A browser has no local execute
   * permission, so a `canStart: false` result is displayed rather than retried.
   */
  async startGateway(): Promise<GatewayStatusView> {
    const status = await this.#ports.startGateway();
    this.applyStatus(status);
    return status;
  }

  /** New Session: create Core Session and show the empty remote transcript. */
  async create(selection: unknown, options: { confirmed?: boolean } = {}): Promise<RemoteUiResult<RemoteConversationState>> {
    const request = ++this.#selection;
    const result = await this.#ports.createSession(selection, options);
    if (request !== this.#selection || result.status !== 'ok') return result;
    this.#ports.selectRemoteMainPanel();
    this.#set(remote({
      ...this.#state,
      activeSessionId: result.summary.sessionId,
      sessions: merge(this.#state.sessions, result.summary),
      permission: result.permission,
    }));
    return result;
  }

  /** Session row: cached transcript first, then the caller can sync incrementally. */
  async selectRemote(sessionId: string, options: { sync?: boolean } = {}): Promise<RemoteUiResult<RemoteConversationState>> {
    const request = ++this.#selection;
    const result = await this.#ports.openSession(sessionId);
    if (request !== this.#selection || result.status !== 'ok') return result;
    this.#ports.selectRemoteMainPanel();
    this.#set(remote({
      ...this.#state,
      activeSessionId: sessionId,
      sessions: merge(this.#state.sessions, result.summary),
      permission: result.permission,
    }));
    if (request === this.#selection && options.sync !== false) {
      const synced = await this.#ports.syncSession(sessionId);
      if (request === this.#selection && synced.status === 'ok') {
        this.#set({
          activeSessionId: sessionId,
          sessions: merge(this.#state.sessions, synced.summary),
          permission: synced.permission,
        });
      }
    }
    return result;
  }

  /** Left-column local Session: the native conversation and composer return. */
  localSessionSelected(): void {
    // Selecting a new local draft also supersedes an outstanding first open.
    this.#selection++;
    if (this.#state.mode === 'local') return;
    this.#ports.returnToLocalMainPanel();
    this.#set({
      mode: 'local',
      activeSessionId: undefined,
      permission: undefined,
      remoteBadgeVisible: false,
      composer: { modelSelectorVisible: true, modelLoadingVisible: true,
        permissionSlotVisible: true, permissionMode: 'standard' },
    });
  }

  async setPermission(presetId: string, options: { confirmed?: boolean } = {}): Promise<RemoteUiResult<{ permission: RemotePermissionState }>> {
    const sessionId = this.#state.activeSessionId;
    if (sessionId === undefined) return { status: 'error', code: 'invalid_input', message: 'Open a remote Session first' };
    const request = this.#selection;
    const result = await this.#ports.setPermission(sessionId, presetId, options);
    if (request === this.#selection && sessionId === this.#state.activeSessionId && result.status === 'ok') {
      this.#set({ permission: result.permission,
        composer: { ...this.#state.composer, permissionMode: result.permission.mode } });
    }
    return result;
  }

  /** Apply one full state snapshot (used after a settings refresh). */
  applyState(state: RemoteUiState, activeSessionId?: string): void {
    const selected = activeSessionId ?? this.#state.activeSessionId;
    if (selected !== this.#state.activeSessionId) this.#selection++;
    this.#set({
      sessions: state.sessions,
      ...(selected === undefined ? {} : { activeSessionId: selected }),
      ...(state.permission === undefined ? {} : { permission: state.permission }),
    });
  }

  #set(patch: Partial<ThreeColumnSnapshot>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

function merge(sessions: readonly RemoteSessionSummary[], summary: RemoteSessionSummary): readonly RemoteSessionSummary[] {
  const next = sessions.map((entry) => entry.sessionId === summary.sessionId ? summary : entry);
  if (!next.some((entry) => entry.sessionId === summary.sessionId)) next.unshift(summary);
  return next;
}
