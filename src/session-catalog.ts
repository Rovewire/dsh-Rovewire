/**
 * Requester-side index of the Sessions this installation knows.
 *
 * The frozen Native API has no session discovery: a requester can create a
 * Session and read its replica but cannot enumerate the executor's Sessions.
 * This catalog is therefore deliberately local. It records the metadata a
 * right-sidebar list needs (workspace, preset, title, activity time) at
 * creation time, while the confirmed history remains in the replica store.
 *
 * The catalog file lives under <replicaPath>/ui/ so the replica directory
 * itself stays a pure collection of <sessionId>.json documents.
 *
 * The interface is the extension seam for a later collaboration catalog:
 * cross-device Session discovery, workspace group chats, and shared agents can
 * populate the same summaries without changing the presentation layer.
 */
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isInteger, isNonEmptyString, isRecord } from './json.js';

/** Schema version of the local UI catalog file. */
export const SESSION_CATALOG_VERSION = 1;

/** One locally known remote Session. */
export interface SessionCatalogEntry {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly workspaceId: string;
  readonly presetId: string;
  /** Preset selected for the next creation; the Core profile is fixed at create time. */
  readonly permissionPresetId: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Storage seam for the local catalog. */
export interface SessionCatalogStore {
  load(): Promise<readonly SessionCatalogEntry[]>;
  save(entries: readonly SessionCatalogEntry[]): Promise<void>;
  close(): Promise<void>;
}

function cloneEntry(entry: SessionCatalogEntry): SessionCatalogEntry {
  return { ...entry };
}

/** In-memory catalog for tests and hosts without a durable replica directory. */
export class MemorySessionCatalogStore implements SessionCatalogStore {
  readonly #entries = new Map<string, SessionCatalogEntry>();
  #closed = false;

  async load(): Promise<readonly SessionCatalogEntry[]> {
    this.#assertOpen();
    return [...this.#entries.values()].map(cloneEntry);
  }

  async save(entries: readonly SessionCatalogEntry[]): Promise<void> {
    this.#assertOpen();
    this.#entries.clear();
    for (const entry of entries) this.#entries.set(entry.sessionId, cloneEntry(entry));
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('Session catalog store is closed');
  }
}

/** Durable catalog with the same atomic-replace discipline as the replica store. */
export class FileSessionCatalogStore implements SessionCatalogStore {
  readonly directory: string;

  constructor(directory: string) {
    if (!isNonEmptyString(directory)) throw new Error('Session catalog directory must be a non-empty path');
    this.directory = join(directory, 'ui');
  }

  async load(): Promise<readonly SessionCatalogEntry[]> {
    let text: string;
    try {
      text = await readFile(this.#path(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return parseCatalog(text);
  }

  async save(entries: readonly SessionCatalogEntry[]): Promise<void> {
    const document = JSON.stringify({ version: SESSION_CATALOG_VERSION, sessions: entries }, undefined, 0);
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
    return join(this.directory, 'sessions.json');
  }
}

function parseCatalog(text: string): readonly SessionCatalogEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Session catalog is not JSON');
  }
  if (!isRecord(parsed) || parsed.version !== SESSION_CATALOG_VERSION || !Array.isArray(parsed.sessions)) {
    throw new Error('Session catalog has an unsupported shape');
  }
  return parsed.sessions.map((value) => parseEntry(value));
}

function parseEntry(value: unknown): SessionCatalogEntry {
  if (!isRecord(value)) throw new Error('Session catalog entry is not an object');
  const strings = ['sessionId', 'deviceId', 'workspaceId', 'presetId', 'permissionPresetId', 'title'] as const;
  for (const key of strings) {
    if (!isNonEmptyString(value[key])) throw new Error('Session catalog entry ' + key + ' is invalid');
  }
  if (!isInteger(value.createdAt, 0) || !isInteger(value.updatedAt, 0)) {
    throw new Error('Session catalog entry timestamps are invalid');
  }
  return {
    sessionId: value.sessionId as string,
    deviceId: value.deviceId as string,
    workspaceId: value.workspaceId as string,
    presetId: value.presetId as string,
    permissionPresetId: value.permissionPresetId as string,
    title: value.title as string,
    createdAt: value.createdAt as number,
    updatedAt: value.updatedAt as number,
  };
}

/** Ordered local catalog: one entry per Session identity. */
export class SessionCatalog {
  readonly #store: SessionCatalogStore;
  readonly #entries = new Map<string, SessionCatalogEntry>();
  #loaded = false;
  #closed = false;

  constructor(store: SessionCatalogStore) {
    this.#store = store;
  }

  /** Read one entry, loading the durable document once. */
  async get(sessionId: string): Promise<SessionCatalogEntry | undefined> {
    await this.#ensureLoaded();
    const entry = this.#entries.get(sessionId);
    return entry === undefined ? undefined : cloneEntry(entry);
  }

  /** All entries, newest activity first. */
  async list(): Promise<readonly SessionCatalogEntry[]> {
    await this.#ensureLoaded();
    return [...this.#entries.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(cloneEntry);
  }

  /** Insert or replace one Session entry and commit atomically. */
  async upsert(entry: SessionCatalogEntry): Promise<void> {
    await this.#ensureLoaded();
    this.#entries.set(entry.sessionId, cloneEntry(entry));
    await this.#save();
  }

  /** Persist a changed title, activity timestamp, or permission preference. */
  async touch(
    sessionId: string,
    patch: Partial<Pick<SessionCatalogEntry, 'title' | 'updatedAt' | 'permissionPresetId'>>,
  ): Promise<SessionCatalogEntry | undefined> {
    await this.#ensureLoaded();
    const current = this.#entries.get(sessionId);
    if (current === undefined) return undefined;
    const next: SessionCatalogEntry = { ...current, ...patch };
    this.#entries.set(sessionId, next);
    await this.#save();
    return cloneEntry(next);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#store.close();
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    for (const entry of await this.#store.load()) this.#entries.set(entry.sessionId, entry);
  }

  async #save(): Promise<void> {
    await this.#store.save([...this.#entries.values()]);
  }
}
