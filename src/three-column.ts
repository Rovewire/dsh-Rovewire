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

/** Which vertical section the right column is showing. */
export type RightPanelSection = 'devices' | 'workspaces';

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
    const sessions = await this.#ports.listSessions();
    this.#set({ sessions });
  }

  /** New Session: create Core Session and show the empty remote transcript. */
  async create(selection: unknown, options: { confirmed?: boolean } = {}): Promise<RemoteUiResult<RemoteConversationState>> {
    const result = await this.#ports.createSession(selection, options);
    if (result.status !== 'ok') return result;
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
    const result = await this.#ports.openSession(sessionId);
    if (result.status !== 'ok') return result;
    this.#ports.selectRemoteMainPanel();
    this.#set(remote({
      ...this.#state,
      activeSessionId: sessionId,
      sessions: merge(this.#state.sessions, result.summary),
      permission: result.permission,
    }));
    if (options.sync !== false) {
      const synced = await this.#ports.syncSession(sessionId);
      if (synced.status === 'ok') {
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
    const result = await this.#ports.setPermission(sessionId, presetId, options);
    if (result.status === 'ok') {
      this.#set({ permission: result.permission,
        composer: { ...this.#state.composer, permissionMode: result.permission.mode } });
    }
    return result;
  }

  /** Apply one full state snapshot (used after a settings refresh). */
  applyState(state: RemoteUiState, activeSessionId?: string): void {
    const selected = activeSessionId ?? this.#state.activeSessionId;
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
