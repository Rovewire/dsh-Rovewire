/**
 * Read-only Gateway/adapter status for the sidebar.
 *
 * The panel must be able to answer "is the Gateway running, and is the Pi
 * adapter attached?" without starting anything. This module therefore only
 * reads a status registry (lock file) or an injected control probe; it never
 * calls `GatewayTransport.connect()` and never spawns a child process.
 *
 * Registry shape (written by whoever owns the local Gateway):
 *
 * ```json
 * { "version": 1, "gateway": "ready", "pid": 1234, "pi": "connected" }
 * ```
 *
 * A registry whose `pid` no longer exists is treated as stopped: a stale lock
 * is evidence of a crash, not of a running Gateway.
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import type { HostUiStatus } from './host-session.js';

/** Gateway layer as shown in the sidebar. */
export type GatewayLayerState = 'stopped' | 'ready';
/** Pi adapter layer as shown in the sidebar. */
export type PiLayerState = 'connected' | 'unavailable' | 'disabled';

/** One status snapshot. `command` is display text, never executed here. */
export interface GatewayStatusSnapshot {
  readonly gateway: GatewayLayerState;
  readonly pi: PiLayerState;
  /** Full configured start command, ready to copy. */
  readonly command: string | null;
  /** True when a configured start command exists and the Gateway is stopped. */
  readonly canStart: boolean;
  /** True when this process already holds a live link to the Gateway. */
  readonly linked: boolean;
}

/** Structural view of the transport; deliberately excludes connect(). */
export interface GatewayStatusTransport {
  readonly running: boolean;
  readonly state: string;
}

/** Registry document read from the lock file. */
export interface GatewayStatusRegistry {
  readonly version?: number;
  readonly gateway?: GatewayLayerState;
  readonly pid?: number;
  readonly pi?: PiLayerState;
  readonly updatedAt?: string;
}

export interface GatewayStatusCheckerOptions {
  /** Live transport, used only for its `running`/`state` getters. */
  readonly transport?: GatewayStatusTransport;
  readonly gatewayMode?: 'owned' | 'attached';
  readonly gatewayCommand?: string;
  readonly gatewayArgs?: readonly string[];
  readonly hostSessions?: boolean;
  /** Registry/lock file path. Absent means only the live link is observable. */
  readonly registryPath?: string;
  /** Upper bound for one check. The sidebar budget is one second. */
  readonly timeoutMs?: number;
  /** Optional read-only control-endpoint probe, merged over the registry. */
  readonly probe?: () => Promise<Partial<GatewayStatusSnapshot>>;
  /**
   * Read-only Pi adapter probe, called only while this process already holds
   * a live link. Implementations must not connect or spawn.
   */
  readonly piProbe?: () => Promise<PiLayerState | undefined> | PiLayerState | undefined;
}

/** A bounded read-only status provider consumed by the web host routes. */
export interface GatewayStatusProvider {
  check(): Promise<GatewayStatusSnapshot>;
  /**
   * Execute the configured start command through the normal transport entry.
   * Only a host that actually owns local execution authority may expose this
   * to the panel; the browser route must never call it.
   */
  start?(): Promise<GatewayStatusSnapshot>;
  /** True only when the front end holding this provider may launch locally. */
  readonly canLaunch?: boolean;
}

const DEFAULT_STATUS_TIMEOUT_MS = 600;
const PI_STATES: readonly PiLayerState[] = ['connected', 'unavailable', 'disabled'];

/**
 * Map a host-session status onto the Pi layer. `ready` is the only status that
 * proves an adapter is attached; every other state is reported as a distinct
 * degraded layer instead of collapsing into one "offline".
 */
export function piStateForHostStatus(status: HostUiStatus): PiLayerState {
  if (status.kind === 'ready') return 'connected';
  if (status.kind === 'disabled') return 'disabled';
  return 'unavailable';
}

/** Last known Pi state, fed by HostSessionRequesterUi after a gated read. */
export class PiStatusRegistry {
  #state: PiLayerState = 'unavailable';

  record(status: HostUiStatus): void {
    this.#state = piStateForHostStatus(status);
  }

  get(): PiLayerState {
    return this.#state;
  }
}

/** Human-readable label that keeps the Gateway and Pi layers separate. */
export function gatewayStatusLabel(status: GatewayStatusSnapshot): string {
  if (status.gateway === 'stopped') return 'Gateway 已停止';
  if (status.pi === 'disabled') return 'Gateway 已就绪 · Pi 适配器已禁用';
  if (status.pi === 'unavailable') return 'Gateway 已就绪 · Pi 适配器未连接';
  return 'Gateway 已就绪 · Pi 适配器已连接';
}

/** Quote one argument for display. This text is never executed by this module. */
function quoteArgument(value: string): string {
  if (value.length > 0 && !/[\s"']/u.test(value)) return value;
  return '"' + value.replaceAll('"', '\\"') + '"';
}

/** Build the full start command line from the configured entry point. */
export function gatewayCommandLine(command: string | undefined, args: readonly string[] = []): string | null {
  if (command === undefined || command.trim().length === 0) return null;
  return [command, ...args].map(quoteArgument).join(' ');
}

function readPiState(value: unknown): PiLayerState | undefined {
  return PI_STATES.includes(value as PiLayerState) ? value as PiLayerState : undefined;
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Read the registry, treating malformed or stale documents as stopped. */
export async function readGatewayStatusRegistry(path: string): Promise<GatewayStatusSnapshot | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const value = parsed as Record<string, unknown>;
  const pi = readPiState(value.pi) ?? 'unavailable';
  const gateway = value.gateway === 'ready' || value.gateway === 'stopped' ? value.gateway : undefined;
  const pid = typeof value.pid === 'number' ? value.pid : undefined;
  if (gateway === 'stopped') return { gateway: 'stopped', pi, command: null, canStart: false, linked: false };
  if (pid !== undefined && !processAlive(pid)) {
    return { gateway: 'stopped', pi, command: null, canStart: false, linked: false };
  }
  if (gateway === 'ready' || pid !== undefined) {
    return { gateway: 'ready', pi, command: null, canStart: false, linked: false };
  }
  return undefined;
}

function deadline<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    // The timer is intentionally ref'ed: the returned promise is awaited, so
    // it must be what keeps the process alive until the bound is reached.
    const timer = setTimeout(() => resolve(undefined), Math.max(1, ms));
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

/**
 * Status checker used by `/state` and `/check-status`.
 *
 * `check()` performs a bounded read of the registry and optional probe. The
 * live transport is consulted only through its getters, so no connection is
 * opened and no child process is produced.
 */
export class GatewayStatusChecker implements GatewayStatusProvider {
  readonly #options: GatewayStatusCheckerOptions;
  readonly #start: (() => Promise<void>) | undefined;
  /** Desktop hosts opt in explicitly; the browser default stays read-only. */
  readonly canLaunch: boolean;

  constructor(options: GatewayStatusCheckerOptions, start?: () => Promise<void>, canLaunch = false) {
    this.#options = options;
    this.#start = start;
    this.canLaunch = canLaunch;
  }

  /** Full configured start command, independent of the current state. */
  commandLine(): string | null {
    return gatewayCommandLine(this.#options.gatewayCommand, this.#options.gatewayArgs);
  }

  async check(): Promise<GatewayStatusSnapshot> {
    const timeoutMs = this.#options.timeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
    const command = this.commandLine();
    // Both reads share one budget: together they must fit inside the sidebar's
    // one-second status window, so they run concurrently rather than in series.
    const [registry, probed] = await Promise.all([
      this.#options.registryPath === undefined
        ? Promise.resolve(undefined)
        : deadline(readGatewayStatusRegistry(this.#options.registryPath), timeoutMs),
      this.#options.probe === undefined ? Promise.resolve(undefined) : deadline(this.#options.probe(), timeoutMs),
    ]);
    const linked = this.#options.transport?.running === true;
    const registryReady = registry?.gateway === 'ready';
    const probeReady = probed?.gateway === 'ready';
    const gateway: GatewayLayerState = linked || registryReady || probeReady ? 'ready' : 'stopped';
    // Only a live link can answer the adapter question without opening one.
    const reportedPi = gateway === 'ready' && linked && this.#options.piProbe !== undefined
      ? await deadline(Promise.resolve(this.#options.piProbe()), 100)
      : undefined;
    const pi = this.#piState(gateway, probed?.pi ?? reportedPi ?? registry?.pi);
    const configured = this.#options.gatewayMode !== 'attached' && command !== null;
    return {
      gateway, pi, command,
      canStart: configured && gateway === 'stopped',
      linked,
    };
  }

  /**
   * Start through the same transport entry normal operation uses.
   *
   * Only a privileged host launcher calls this; the browser route never does,
   * because a browser has no permission to execute local commands.
   */
  async start(): Promise<GatewayStatusSnapshot> {
    const before = await this.check();
    if (before.gateway !== 'stopped') return before;
    if (this.#start === undefined) return before;
    await this.#start();
    return await this.check();
  }

  #piState(gateway: GatewayLayerState, reported: PiLayerState | undefined): PiLayerState {
    if (this.#options.hostSessions !== true) return 'disabled';
    if (gateway === 'stopped') return 'unavailable';
    return reported ?? 'unavailable';
  }
}
