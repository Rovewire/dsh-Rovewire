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
  /** No independent Pi report. A live host catalog may refresh the cached layer. */
  readonly piUnconfirmed?: true;
  /** Full configured start command, ready to copy. */
  readonly command: string | null;
  /** True when a configured start command exists and the Gateway is stopped. */
  readonly canStart: boolean;
  /** True when this process already holds a live link to the Gateway. */
  readonly linked: boolean;
  /**
   * True when a ready, unlinked Gateway may be attached through the normal
   * transport entry without creating one. The web host uses it to open the
   * panel on the first mount; a spawned-bridge configuration sets it only when
   * the bridge itself is attach-only.
   */
  readonly canAttach?: boolean;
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
  /** Internal stdio bridge used for owned launches. */
  readonly gatewayCommand?: string;
  readonly gatewayArgs?: readonly string[];
  /**
   * Official terminal entry displayed while the Gateway is stopped. When set
   * it is used for the copyable command instead of the internal bridge.
   */
  readonly startCommand?: string;
  readonly startArgs?: readonly string[];
  readonly hostSessions?: boolean;
  /** Registry/lock file path. Absent means only the live link is observable. */
  readonly registryPath?: string;
  /** Upper bound for one check. The sidebar budget is one second. */
  readonly timeoutMs?: number;
  /** Optional read-only control-endpoint probe, merged over the registry. */
  readonly probe?: () => Promise<Partial<GatewayStatusSnapshot>>;
  /**
   * Last catalog observation, consulted when a live link has no independent
   * Pi report. Implementations must not connect or spawn.
   */
  readonly piProbe?: () => Promise<PiLayerState | undefined> | PiLayerState | undefined;
  /**
   * Release a link that the control probe proved dead. A bundled bridge can
   * outlive the Gateway for a moment, so a `running` transport getter alone is
   * not proof of a live Gateway; dropping the stale link keeps the next status
   * read and the next attach honest. Must not start or stop a process.
   */
  readonly detach?: () => Promise<void> | void;
  /**
   * True when the configured transport entry only attaches to an existing
   * Gateway and can never start one. Only then may a status read open the
   * link; otherwise it must stay store-only so it cannot spawn.
   */
  readonly attachOnReady?: boolean;
}

/** A bounded read-only status provider consumed by the web host routes. */
export interface GatewayStatusProvider {
  check(): Promise<GatewayStatusSnapshot>;
  /**
   * Open the attach-only link to a ready Gateway. This spawns the configured
   * bridge when it is not already running, so it is a privileged local action
   * budgeted separately from the status read; the browser itself never calls
   * a shell. A provider without this method keeps the store-only behavior.
   */
  attach?(): Promise<void>;
  /**
   * Execute the configured start command through the normal transport entry.
   * Only a host that actually owns local execution authority may expose this
   * to the panel; the browser route must never call it.
   */
  start?(): Promise<GatewayStatusSnapshot>;
  /** True only when the front end holding this provider may launch locally. */
  readonly canLaunch?: boolean;
}

// Must exceed the control probe budget: the Gateway replies to `status` only
// after its own 500 ms Pi reachability check, and a shorter deadline would
// report a running Gateway as stopped exactly when the adapter is offline.
const DEFAULT_STATUS_TIMEOUT_MS = 800;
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
    return {
      gateway: 'ready', pi, command: null, canStart: false, linked: false,
      ...(value.pi === undefined ? { piUnconfirmed: true } : {}),
    };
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
  readonly #attach: (() => Promise<void>) | undefined;
  /** One in-flight attach shared by concurrent panel requests. */
  #attaching: Promise<void> | undefined;
  /** Desktop hosts opt in explicitly; the browser default stays read-only. */
  readonly canLaunch: boolean;

  constructor(options: GatewayStatusCheckerOptions, start?: () => Promise<void>, canLaunch = false,
    attach?: () => Promise<void>) {
    this.#options = options;
    this.#start = start;
    this.canLaunch = canLaunch;
    this.#attach = attach;
  }

  /** Full configured start command, independent of the current state. */
  commandLine(): string | null {
    // Prefer the official terminal entry over the internal stdio bridge: the
    // user must be able to paste a command that starts the Gateway the same
    // way the packaged install documents.
    return gatewayCommandLine(
      this.#options.startCommand ?? this.#options.gatewayCommand,
      this.#options.startCommand === undefined ? this.#options.gatewayArgs : this.#options.startArgs,
    );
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
    // A positive "stopped" from the control probe is authoritative: the lock
    // names a dead process. A bridge that has not noticed yet must not make
    // the sidebar claim a ready Gateway or an attached adapter.
    const probeStopped = probed?.gateway === 'stopped';
    if (probeStopped && linked && this.#options.detach !== undefined) {
      try {
        await deadline(Promise.resolve(this.#options.detach()), 100);
      } catch {
        // Detaching is best effort; the layer state below is still "stopped".
      }
    }
    const gateway: GatewayLayerState = probeStopped
      ? 'stopped'
      : linked || registryReady || probeReady ? 'ready' : 'stopped';
    const liveLink = gateway === 'ready' && this.#options.transport?.running === true;
    // A cached observation cannot override a current report or prevent the
    // first catalog read that would populate the cache.
    const registryPi = registryReady && !registry.piUnconfirmed ? registry.pi : undefined;
    const reportedPi = probed?.pi ?? registryPi;
    const cachedPi = liveLink && reportedPi === undefined && this.#options.piProbe !== undefined
      ? await deadline(Promise.resolve(this.#options.piProbe()), 100)
      : undefined;
    const pi = this.#piState(gateway, reportedPi ?? cachedPi);
    const configured = this.#options.gatewayMode !== 'attached' && command !== null;
    return {
      gateway, pi, command,
      ...(liveLink && reportedPi === undefined && pi !== 'disabled' ? { piUnconfirmed: true } : {}),
      canStart: configured && gateway === 'stopped',
      linked: liveLink,
      canAttach: gateway === 'ready' && !liveLink && this.#options.attachOnReady === true,
    };
  }

  /**
   * Open the attach-only link. This is the cold-start connect (bridge spawn
   * plus Hello), so it carries the transport's own connect timeout instead of
   * the panel's read budget. Concurrent requests share one attempt.
   */
  async attach(): Promise<void> {
    if (this.#attach === undefined) return;
    if (this.#options.transport?.running === true) return;
    const inFlight = this.#attaching;
    if (inFlight !== undefined) return await inFlight;
    const attempt = this.#attach();
    this.#attaching = attempt;
    try {
      await attempt;
    } finally {
      if (this.#attaching === attempt) this.#attaching = undefined;
    }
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
