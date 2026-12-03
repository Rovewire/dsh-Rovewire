/**
 * Server-side model behind the three-column Rovewire UI.
 *
 * The right column is a projection of local state only: the frozen Native API
 * has no session-discovery operation, so the list is the local catalog merged
 * with whatever the replica already confirmed. Selecting a row first returns
 * the cached replica history (instant), and only then pulls the suffix with
 * `events_after` from the saved cursor.
 *
 * This module owns no React and no HTTP. The browser module talks to it over
 * the small action bridge in `web-host.ts`; tests exercise it directly.
 */
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute, basename } from 'node:path';
import { FULL_ACCESS_WARNING, READ_ONLY_PRESET, validateProfile,
  type AgentPermissionPreset, type WorkspaceMode } from './workspace-policy.js';
import { isNonEmptyString, isRecord } from './json.js';
import type { RemoteUiSettings, RemoteUiSettingsStore } from './remote-ui-settings.js';
import type { ResolvedConfig } from './index.js';
import type { SessionCatalog, SessionCatalogEntry } from './session-catalog.js';
import type { RemoteConversation, RovewireConnect } from './rovewire-connect.js';
import { ReplicaError, hasMore, type DetailView, type SessionReplica } from './session-replica.js';
import { presentConversation, type ConversationView } from './conversation-view.js';

/** One row the right column renders. */
export interface RemoteSessionSummary {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly workspaceId: string;
  readonly presetId: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly confirmedCursor: number;
  readonly pending: boolean;
}

/** Current permission projection shown by the composer slot. */
export interface RemotePermissionState {
  readonly currentPresetId: string;
  readonly mode: 'standard' | 'full-access';
  readonly label: string;
  readonly presets: readonly AgentPermissionPreset[];
  readonly fullAccessWarning: string;
  readonly locked: boolean;
}

/** Result types for the action bridge. */
export type RemoteUiResult<T> =
  | ({ readonly status: 'ok' } & T)
  | { readonly status: 'confirmation_required'; readonly warning: string }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

/** Everything the client needs to render the panel and its settings card. */
export interface RemoteUiState {
  readonly device: ResolvedConfig['device'];
  readonly presets: readonly AgentPermissionPreset[];
  readonly settings: RemoteUiSettings;
  readonly sessions: readonly RemoteSessionSummary[];
  readonly activeSessionId?: string;
  readonly view?: ConversationView;
  readonly permission?: RemotePermissionState;
}

/** A conversation pair returned whenever the middle column opens a session. */
export interface RemoteConversationState {
  readonly summary: RemoteSessionSummary;
  readonly view: ConversationView;
  readonly permission: RemotePermissionState;
  readonly caughtUp: boolean;
  readonly inserted: number;
}

const MAX_CATCHUP_BATCHES = 64;
const TITLE_MAX = 64;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function firstUserText(view: ConversationView): string | undefined {
  for (const row of view.rows) {
    if (row.kind === 'user') return row.text.trim().slice(0, TITLE_MAX) || undefined;
  }
  return undefined;
}

function pendingOf(view: ConversationView): boolean {
  return view.tasks.some((task) => !['completed', 'failed', 'cancelled', 'outcome_unknown'].includes(task.state));
}

function isMode(value: unknown): value is WorkspaceMode {
  return value === 'whitelist' || value === 'unrestricted';
}

/** Validate one absolute directory that the operator wants to expose. */
export async function validateExposedDirectory(directory: string): Promise<string> {
  if (!isNonEmptyString(directory) || !isAbsolute(directory)) {
    throw new Error('Exposed directories must be absolute paths');
  }
  const info = await stat(directory);
  if (!info.isDirectory()) throw new Error('Exposed path is not a directory');
  return directory;
}

/** Deterministic stable id for one exposed directory. */
export function exposedDirectoryId(directory: string): string {
  return 'dir-' + createHash('sha256').update(directory).digest('hex').slice(0, 12);
}

/** Runtime settings controller: validates and persists the gear-card values. */
export class RemoteUiSettingsController {
  readonly #config: ResolvedConfig;
  readonly #store: RemoteUiSettingsStore;
  #settings: RemoteUiSettings | undefined;

  constructor(config: ResolvedConfig, store: RemoteUiSettingsStore) {
    this.#config = config;
    this.#store = store;
  }

  async read(): Promise<RemoteUiSettings> {
    if (this.#settings !== undefined) return this.#settings;
    const saved = await this.#store.load();
    this.#settings = this.#normalize(saved ?? this.#defaults());
    return this.#settings;
  }

  async update(patch: unknown, options: { confirmed?: boolean } = {}): Promise<
    RemoteUiResult<{ settings: RemoteUiSettings }>
  > {
    const current = await this.read();
    if (!isRecord(patch)) return { status: 'error', code: 'invalid_input', message: 'Settings payload must be an object' };
    const next: RemoteUiSettings = { ...current };
    if (patch.gatewayMode !== undefined) {
      if (patch.gatewayMode !== 'owned' && patch.gatewayMode !== 'attached') {
        return { status: 'error', code: 'invalid_input', message: 'gatewayMode must be owned or attached' };
      }
    }
    const replicaPath = patch.replicaPath === undefined ? next.replicaPath
      : patch.replicaPath === null || patch.replicaPath === ''
        ? undefined
        : isNonEmptyString(patch.replicaPath) ? patch.replicaPath : next.replicaPath;
    const candidate: RemoteUiSettings = {
      gatewayMode: patch.gatewayMode === undefined ? next.gatewayMode : patch.gatewayMode as RemoteUiSettings['gatewayMode'],
      ...(replicaPath === undefined ? {} : { replicaPath }),
      model: patch.model === undefined ? next.model : isNonEmptyString(patch.model) ? patch.model : next.model,
      defaultPresetId: patch.defaultPresetId === undefined ? next.defaultPresetId : String(patch.defaultPresetId),
      workspaceExposure: patch.workspaceExposure === undefined
        ? next.workspaceExposure
        : parseExposurePatch(patch.workspaceExposure, next.workspaceExposure),
    };
    if (!this.#config.permissionPresets.some((preset) => preset.id === candidate.defaultPresetId)) {
      return { status: 'error', code: 'invalid_input', message: 'Unknown default permission preset' };
    }
    if (candidate.workspaceExposure.mode === 'unrestricted'
        && current.workspaceExposure.mode !== 'unrestricted'
        && options.confirmed !== true) {
      return { status: 'confirmation_required', warning: FULL_ACCESS_WARNING };
    }
    for (const entry of candidate.workspaceExposure.directories) {
      try {
        await validateExposedDirectory(entry.directory);
      } catch (error) {
        return { status: 'error', code: 'invalid_input', message: error instanceof Error ? error.message : String(error) };
      }
    }
    this.#settings = candidate;
    await this.#store.save(candidate);
    return { status: 'ok', settings: candidate };
  }

  /** Release the settings store. Idempotent. */
  async close(): Promise<void> {
    await this.#store.close();
  }

  async addDirectory(directory: unknown, label?: unknown): Promise<RemoteUiResult<{ settings: RemoteUiSettings }>> {
    const current = await this.read();
    let resolved: string;
    try {
      resolved = await validateExposedDirectory(String(directory));
    } catch (error) {
      return { status: 'error', code: 'invalid_input', message: error instanceof Error ? error.message : String(error) };
    }
    const id = exposedDirectoryId(resolved);
    if (current.workspaceExposure.directories.some((entry) => entry.id === id)) {
      return { status: 'ok', settings: current };
    }
    const display = isNonEmptyString(label) ? String(label) : basename(resolved);
    const next: RemoteUiSettings = {
      ...current,
      workspaceExposure: {
        ...current.workspaceExposure,
        directories: [...current.workspaceExposure.directories, { id, directory: resolved, label: display }],
      },
    };
    this.#settings = next;
    await this.#store.save(next);
    return { status: 'ok', settings: next };
  }

  async removeDirectory(id: string): Promise<RemoteUiSettings> {
    const current = await this.read();
    const next: RemoteUiSettings = {
      ...current,
      workspaceExposure: {
        ...current.workspaceExposure,
        directories: current.workspaceExposure.directories.filter((entry) => entry.id !== id),
      },
    };
    this.#settings = next;
    await this.#store.save(next);
    return next;
  }

  #defaults(): RemoteUiSettings {
    return {
      gatewayMode: this.#config.gatewayMode,
      ...(this.#config.replicaPath === undefined ? {} : { replicaPath: this.#config.replicaPath }),
      model: 'deepseek',
      defaultPresetId: this.#config.permissionPresets[0]?.id ?? READ_ONLY_PRESET.id,
      workspaceExposure: {
        mode: this.#config.workspaceExposure.mode ?? 'whitelist',
        directories: (this.#config.workspaceExposure.directories ?? []).map((entry) => ({
          id: entry.id,
          directory: entry.directory,
          label: basename(entry.directory),
        })),
      },
    };
  }

  #normalize(value: RemoteUiSettings): RemoteUiSettings {
    return {
      gatewayMode: value.gatewayMode === 'attached' ? 'attached' : 'owned',
      ...(isNonEmptyString(value.replicaPath) ? { replicaPath: value.replicaPath } : {}),
      model: isNonEmptyString(value.model) ? value.model : 'deepseek',
      defaultPresetId: this.#config.permissionPresets.some((preset) => preset.id === value.defaultPresetId)
        ? value.defaultPresetId : this.#config.permissionPresets[0]?.id ?? READ_ONLY_PRESET.id,
      workspaceExposure: {
        mode: value.workspaceExposure?.mode === 'unrestricted' ? 'unrestricted' : 'whitelist',
        directories: Array.isArray(value.workspaceExposure?.directories)
          ? value.workspaceExposure.directories.filter((entry) => isRecord(entry)
            && typeof entry.id === 'string' && typeof entry.directory === 'string')
          : [],
      },
    };
  }
}

function parseExposurePatch(value: unknown, fallback: RemoteUiSettings['workspaceExposure']): RemoteUiSettings['workspaceExposure'] {
  if (!isRecord(value)) return fallback;
  const mode = isMode(value.mode) ? value.mode : fallback.mode;
  const directories = Array.isArray(value.directories) ? value.directories : fallback.directories;
  return { mode, directories };
}

/** The action bridge the browser talks to. */
export interface RemoteUiHost {
  readonly connect: RovewireConnect;
  readonly replica: SessionReplica;
  readonly catalog: SessionCatalog;
  readonly config: ResolvedConfig;
  readonly settings: RemoteUiSettingsController;
}

/**
 * Coordinates the three columns. All writes are serialized through per-session
 * conversation instances; all reads prefer the replica.
 */
export class RemoteUiBridge {
  readonly #host: RemoteUiHost;
  readonly #conversations = new Map<string, RemoteConversation>();
  #active: string | undefined;
  #consent = false;

  constructor(host: RemoteUiHost) {
    this.#host = host;
  }

  async state(activeSessionId?: string): Promise<RemoteUiState> {
    const settings = await this.#host.settings.read();
    const sessions = await this.listSessions();
    let view: ConversationView | undefined;
    let permission: RemotePermissionState | undefined;
    if (activeSessionId !== undefined) {
      const conversation = this.#conversations.get(activeSessionId);
      if (conversation !== undefined) {
        view = await conversation.read();
        permission = await this.permission(activeSessionId);
      }
    }
    return {
      device: this.#host.config.device,
      presets: this.#host.config.permissionPresets,
      settings,
      sessions,
      ...(activeSessionId === undefined ? {} : { activeSessionId }),
      ...(view === undefined ? {} : { view }),
      ...(permission === undefined ? {} : { permission }),
    };
  }

  /** Local catalog merged with replica-only sessions (crash or pre-catalog). */
  async listSessions(): Promise<readonly RemoteSessionSummary[]> {
    const entries = new Map<string, SessionCatalogEntry>();
    for (const entry of await this.#host.catalog.list()) entries.set(entry.sessionId, entry);
    const replicaIds = await this.#host.replica.listSessions();
    for (const id of replicaIds) {
      if (entries.has(id)) continue;
      const state = await this.#host.replica.read(id).catch(() => null);
      if (state === null) continue;
      const session = isRecord(state.session) ? state.session : undefined;
      const entry: SessionCatalogEntry = {
        sessionId: id,
        deviceId: this.#host.config.device?.id ?? 'local',
        workspaceId: typeof session?.workspace_id === 'string' && session.workspace_id !== ''
          ? session.workspace_id
          : this.#host.config.device?.workspaces[0]?.id ?? '',
        presetId: this.#host.config.permissionPresets[0]?.id ?? READ_ONLY_PRESET.id,
        permissionPresetId: this.#host.config.permissionPresets[0]?.id ?? READ_ONLY_PRESET.id,
        title: titleFromEntries(state.entries),
        createdAt: typeof session?.created_at === 'number' ? session.created_at : nowSeconds(),
        updatedAt: typeof session?.created_at === 'number' ? session.created_at : nowSeconds(),
      };
      entries.set(id, entry);
      await this.#host.catalog.upsert(entry);
    }
    const summaries: RemoteSessionSummary[] = [];
    for (const entry of entries.values()) {
      const state = await this.#host.replica.read(entry.sessionId).catch(() => null);
      const view = state === null ? undefined : presentConversation(state);
      summaries.push({
        sessionId: entry.sessionId,
        deviceId: entry.deviceId,
        workspaceId: entry.workspaceId,
        presetId: entry.presetId,
        title: entry.title,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        confirmedCursor: state?.confirmedCursor ?? 0,
        pending: view === undefined ? false : pendingOf(view),
      });
    }
    return summaries.sort((left, right) => right.updatedAt - left.updatedAt);
  }

  /** Create a Session only; no Task or Attempt is created by Core. */
  async createSession(selection: unknown, options: { confirmed?: boolean } = {}): Promise<RemoteUiResult<RemoteConversationState>> {
    if (!isRecord(selection) || typeof selection.deviceId !== 'string'
        || typeof selection.workspaceId !== 'string' || typeof selection.presetId !== 'string') {
      return { status: 'error', code: 'invalid_input', message: 'Select a device, workspace, and permission preset' };
    }
    const device = this.#host.config.device;
    const workspace = device?.workspaces.find((entry) => entry.id === selection.workspaceId);
    if (device === undefined || device.id !== selection.deviceId || workspace === undefined) {
      return { status: 'error', code: 'grant_denied', message: 'Select a configured device and exposed workspace' };
    }
    const preset = this.#host.config.permissionPresets.find((entry) => entry.id === selection.presetId);
    if (preset === undefined) {
      return { status: 'error', code: 'invalid_input', message: 'Unknown permission preset' };
    }
    if (((workspace.mode ?? 'whitelist') === 'unrestricted'
        || preset.profile.permissions.workspace_write) && options.confirmed !== true) {
      return { status: 'confirmation_required', warning: FULL_ACCESS_WARNING };
    }
    const screen = this.#host.connect.open(async () => {
      const confirmed = this.#consent;
      this.#consent = false;
      return confirmed;
    });
    this.#consent = options.confirmed === true;
    let conversation: RemoteConversation;
    try {
      conversation = await screen.create({
        deviceId: selection.deviceId,
        workspaceId: selection.workspaceId,
        presetId: selection.presetId,
      });
    } catch (error) {
      return errorResult(error);
    } finally {
      this.#consent = false;
    }
    const createdAt = conversation.createdAt || nowSeconds();
    const entry: SessionCatalogEntry = {
      sessionId: conversation.sessionId,
      deviceId: device.id,
      workspaceId: workspace.id,
      presetId: conversation.presetId,
      permissionPresetId: conversation.presetId,
      title: 'New remote session',
      createdAt,
      updatedAt: createdAt,
    };
    await this.#host.catalog.upsert(entry);
    this.#conversations.set(conversation.sessionId, conversation);
    this.#active = conversation.sessionId;
    const view = await conversation.read();
    return {
      status: 'ok',
      summary: summaryOf(entry, view),
      view,
      permission: await this.permission(conversation.sessionId),
      caughtUp: false,
      inserted: 0,
    };
  }

  /** Open a row: cached replica first, no Gateway call. */
  async openSession(sessionId: string): Promise<RemoteUiResult<RemoteConversationState>> {
    const entry = await this.#host.catalog.get(sessionId);
    if (entry === undefined) {
      return { status: 'error', code: 'not_found', message: 'Unknown local remote Session' };
    }
    let conversation: RemoteConversation;
    try {
      conversation = this.#conversationFor(entry);
      const view = await conversation.read();
      this.#active = sessionId;
      return {
        status: 'ok', summary: summaryOf(entry, view), view,
        permission: await this.permission(sessionId), caughtUp: false, inserted: 0,
      };
    } catch (error) {
      return errorResult(error);
    }
  }

  /** Incrementally catch up one Session from its saved cursor. */
  async syncSession(sessionId: string): Promise<RemoteUiResult<RemoteConversationState>> {
    const entry = await this.#host.catalog.get(sessionId);
    if (entry === undefined) return { status: 'error', code: 'not_found', message: 'Unknown local remote Session' };
    const conversation = this.#conversationFor(entry);
    let inserted = 0;
    try {
      for (let batch = 0; batch < MAX_CATCHUP_BATCHES; batch += 1) {
        const report = await conversation.refresh();
        inserted += report.inserted;
        if (!hasMore(report)) break;
      }
    } catch (error) {
      if (error instanceof ReplicaError && error.code === 'busy') {
        const view = await conversation.read();
        return { status: 'ok', summary: summaryOf(entry, view), view,
          permission: await this.permission(sessionId), caughtUp: false, inserted };
      }
      return errorResult(error);
    }
    let view = await conversation.read();
    const title = firstUserText(view);
    const updated = title === undefined ? entry : await this.#host.catalog.touch(sessionId, {
      title, updatedAt: nowSeconds(),
    }).then((next) => next ?? entry);
    view = await conversation.read();
    this.#active = sessionId;
    return {
      status: 'ok', summary: summaryOf(updated, view), view,
      permission: await this.permission(sessionId), caughtUp: true, inserted,
    };
  }

  /** Submit one instruction after reading the current state. */
  async submit(sessionId: string, prompt: string): Promise<RemoteUiResult<RemoteConversationState>> {
    const entry = await this.#host.catalog.get(sessionId);
    if (entry === undefined) return { status: 'error', code: 'not_found', message: 'Unknown local remote Session' };
    const conversation = this.#conversationFor(entry);
    try {
      await conversation.submit(prompt);
    } catch (error) {
      return errorResult(error);
    }
    return await this.syncSession(sessionId);
  }

  /** Expand one tool or artifact detail by its confirmed row cursor. */
  async detail(sessionId: string, cursor: number): Promise<RemoteUiResult<{ detail: DetailView }>> {
    const entry = await this.#host.catalog.get(sessionId);
    if (entry === undefined) return { status: 'error', code: 'not_found', message: 'Unknown local remote Session' };
    try {
      return { status: 'ok', detail: await this.#conversationFor(entry).expandDetail(cursor) };
    } catch (error) {
      return errorResult(error);
    }
  }

  async permission(sessionId: string): Promise<RemotePermissionState> {
    const entry = await this.#host.catalog.get(sessionId);
    const presets = this.#host.config.permissionPresets;
    const preset = presets.find((candidate) => candidate.id === entry?.permissionPresetId)
      ?? presets.find((candidate) => candidate.id === entry?.presetId)
      ?? presets[0];
    const fullAccess = preset?.profile.permissions.workspace_write === true;
    return {
      currentPresetId: preset?.id ?? READ_ONLY_PRESET.id,
      mode: fullAccess ? 'full-access' : 'standard',
      label: fullAccess ? 'Full access' : 'Standard mode',
      presets,
      fullAccessWarning: FULL_ACCESS_WARNING,
      locked: false,
    };
  }

  async setPermission(sessionId: string, presetId: string, options: { confirmed?: boolean } = {}):
  Promise<RemoteUiResult<{ permission: RemotePermissionState }>> {
    const entry = await this.#host.catalog.get(sessionId);
    const preset = this.#host.config.permissionPresets.find((candidate) => candidate.id === presetId);
    if (entry === undefined || preset === undefined) {
      return { status: 'error', code: 'invalid_input', message: 'Unknown Session or permission preset' };
    }
    const workspace = this.#host.config.device?.workspaces.find((candidate) => candidate.id === entry.workspaceId);
    try {
      validateProfile(preset.profile, workspace?.ceiling ?? {});
    } catch (error) {
      return errorResult(error);
    }
    if (preset.profile.permissions.workspace_write && options.confirmed !== true) {
      return { status: 'confirmation_required', warning: FULL_ACCESS_WARNING };
    }
    await this.#host.catalog.touch(sessionId, { permissionPresetId: preset.id });
    return { status: 'ok', permission: await this.permission(sessionId) };
  }

  #conversationFor(entry: SessionCatalogEntry): RemoteConversation {
    const existing = this.#conversations.get(entry.sessionId);
    if (existing !== undefined) return existing;
    const conversation = this.#host.connect.openExisting(entry.sessionId, {
      workspaceId: entry.workspaceId,
      createdAt: entry.createdAt,
      presetId: entry.presetId,
    });
    this.#conversations.set(entry.sessionId, conversation);
    return conversation;
  }
}

function titleFromEntries(entries: readonly { readonly event_kind: string; readonly payload: unknown }[]): string {
  for (const entry of entries) {
    if (entry.event_kind !== 'user_input' || !isRecord(entry.payload)) continue;
    const text = entry.payload.text;
    if (typeof text === 'string' && text.trim() !== '') return text.trim().slice(0, TITLE_MAX);
  }
  return 'New remote session';
}

function summaryOf(entry: SessionCatalogEntry, view: ConversationView): RemoteSessionSummary {
  return {
    sessionId: entry.sessionId,
    deviceId: entry.deviceId,
    workspaceId: entry.workspaceId,
    presetId: entry.presetId,
    title: entry.title,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    confirmedCursor: view.confirmedCursor,
    pending: pendingOf(view),
  };
}

function errorResult(error: unknown): { status: 'error'; code: string; message: string } {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'error';
  return { status: 'error', code, message: error instanceof Error ? error.message : String(error) };
}
