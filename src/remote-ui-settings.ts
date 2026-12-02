/**
 * Persisted runtime settings for the Rovewire management card.
 *
 * The plugin Config remains the trusted activation baseline. This sidecar only
 * holds operator-facing values that can change without restarting the Cordis
 * plugin; `gatewayMode` and `replicaPath` are reported as next-activation
 * values because changing the live transport would dispose the connection.
 */
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isNonEmptyString, isRecord } from './json.js';
import type { WorkspaceMode } from './workspace-policy.js';

/** One locally exposed directory in the settings card. */
export interface RemoteUiExposureDirectory {
  readonly id: string;
  readonly directory: string;
  readonly label?: string;
}

/** Settings values owned by the gear card. */
export interface RemoteUiSettings {
  readonly gatewayMode: 'owned' | 'attached';
  readonly replicaPath?: string;
  readonly model: string;
  readonly defaultPresetId: string;
  readonly workspaceExposure: {
    readonly mode: WorkspaceMode;
    readonly directories: readonly RemoteUiExposureDirectory[];
  };
}

/** Storage seam for the settings sidecar. */
export interface RemoteUiSettingsStore {
  load(): Promise<RemoteUiSettings | undefined>;
  save(settings: RemoteUiSettings): Promise<void>;
  close(): Promise<void>;
}

function clone(settings: RemoteUiSettings): RemoteUiSettings {
  return {
    ...settings,
    workspaceExposure: {
      mode: settings.workspaceExposure.mode,
      directories: settings.workspaceExposure.directories.map((entry) => ({ ...entry })),
    },
  };
}

/** Process-local settings store (tests and hosts without a replica directory). */
export class MemoryRemoteUiSettingsStore implements RemoteUiSettingsStore {
  #settings: RemoteUiSettings | undefined;
  #closed = false;

  async load(): Promise<RemoteUiSettings | undefined> {
    if (this.#closed) throw new Error('Remote UI settings store is closed');
    return this.#settings === undefined ? undefined : clone(this.#settings);
  }

  async save(settings: RemoteUiSettings): Promise<void> {
    if (this.#closed) throw new Error('Remote UI settings store is closed');
    this.#settings = clone(settings);
  }

  async close(): Promise<void> {
    this.#closed = true;
  }
}

/** Durable settings sidecar under <replicaPath>/ui/settings.json. */
export class FileRemoteUiSettingsStore implements RemoteUiSettingsStore {
  readonly directory: string;

  constructor(directory: string) {
    if (!isNonEmptyString(directory)) throw new Error('Remote UI settings directory must be a non-empty path');
    this.directory = join(directory, 'ui');
  }

  async load(): Promise<RemoteUiSettings | undefined> {
    let text: string;
    try {
      text = await readFile(this.#path(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    return parseSettings(text);
  }

  async save(settings: RemoteUiSettings): Promise<void> {
    const document = JSON.stringify({ version: 1, settings }, undefined, 0);
    const target = this.#path();
    const temporary = target + '.' + String(process.pid) + '.tmp';
    try {
      await mkdir(this.directory, { recursive: true });
      const handle = await open(temporary, 'w');
      try {
        await handle.writeFile(document, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {}

  #path(): string {
    return join(this.directory, 'settings.json');
  }
}

function parseSettings(text: string): RemoteUiSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Remote UI settings are not JSON');
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.settings)) {
    throw new Error('Remote UI settings have an unsupported shape');
  }
  const value = parsed.settings;
  const exposure = isRecord(value.workspaceExposure) ? value.workspaceExposure : {};
  return {
    gatewayMode: value.gatewayMode === 'attached' ? 'attached' : 'owned',
    ...(isNonEmptyString(value.replicaPath) ? { replicaPath: value.replicaPath } : {}),
    model: isNonEmptyString(value.model) ? value.model : 'deepseek',
    defaultPresetId: isNonEmptyString(value.defaultPresetId) ? value.defaultPresetId : 'read-only',
    workspaceExposure: {
      mode: exposure.mode === 'unrestricted' ? 'unrestricted' : 'whitelist',
      directories: Array.isArray(exposure.directories)
        ? exposure.directories.filter((entry): entry is RemoteUiExposureDirectory =>
          isRecord(entry) && typeof entry.id === 'string' && typeof entry.directory === 'string')
        : [],
    },
  };
}
