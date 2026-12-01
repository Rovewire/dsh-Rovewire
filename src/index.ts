/**
 * Cordis plugin entry for the Rovewire connection layer.
 *
 * `apply` wires exactly three things and nothing else: a request store, a
 * transport, and the client that ties them together. Nothing is spawned and no
 * storage handle is opened until a caller actually talks to a peer, so loading
 * the plugin into a host that never uses it costs nothing.
 *
 * Teardown is tied to the owning fiber. The registered effect closes the client,
 * which terminates the child process, waits for it to exit, and then closes the
 * storage handle — so a dispose, unload, or config reload leaves no orphan
 * process and no dangling KV unit behind.
 *
 * @module
 */

import { defaultProbePath } from './bridge.js';
import { Service, type Context, type Plugin } from '@deepseek-ai/cordis';
import { createPeerClient, type PeerClient } from './client.js';
import { isInteger, isNonEmptyString, isRecord, isStringArray } from './json.js';
import {
  CordisKvRequestStore,
  FileRequestStore,
  MemoryRequestStore,
  isStorageHub,
  type RequestStateStore,
  type StorageHub,
} from './storage.js';
import { REQUESTER_ID_PATTERN } from './receipts.js';
import { DEFAULT_CAPABILITIES } from './client.js';
import { StdioNdjsonTransport } from './transport.js';
import { GATEWAY_CAPABILITIES } from './gateway-wire.js';
import { GatewayTransport } from './gateway-transport.js';
import { FileReplicaStore, MemoryReplicaStore, SessionReplica, type ReplicaStore } from './session-replica.js';

export * from './bridge.js';
export * from './json.js';
export * from './receipts.js';
export * from './storage.js';
export * from './transport.js';
export * from './client.js';
export * from './gateway-wire.js';
export * from './gateway-transport.js';
export * from './session-replica.js';

/** Service name the plugin registers on the context. */
export const ROVEWIRE_SERVICE_NAME = 'rovewire';

/** Which local store the plugin decided to use. */
export type StoreKind = 'cordis-kv' | 'file' | 'memory';

/** Plugin configuration accepted from the host. */
export interface Config {
  /**
   * Wire the plugin talks over. 'stdio' is the R0 probe; 'gateway' is the R1
   * Gateway transport with a persistent session replica.
   */
  readonly transport?: 'stdio' | 'gateway';
  /** Peer executable to spawn for this connection. */
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** Extra environment entries merged over `process.env`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Store selection; `auto` prefers the host KV backend. */
  readonly storage?: 'auto' | 'memory' | 'file' | 'cordis-kv';
  /** File store path; required for `file`. */
  readonly storagePath?: string;
  /** DSH storage backend route; defaults to `json`. */
  readonly backendName?: string;
  /** Expected host identity; negotiation must agree when set. */
  readonly requesterId?: string;
  readonly requestTimeoutMs?: number;
  readonly capabilities?: readonly string[];
  /** R1: Gateway executable to spawn (owned mode). */
  readonly gatewayCommand?: string;
  readonly gatewayArgs?: readonly string[];
  /** R1: authenticated Gateway identity; receipts are addressed to it. */
  readonly identity?: string;
  /** R1: directory holding the durable session replica. */
  readonly replicaPath?: string;
}

/** Validated configuration with every default resolved. */
export interface ResolvedConfig {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly storage: 'auto' | 'memory' | 'file' | 'cordis-kv';
  readonly storagePath: string | undefined;
  readonly backendName: string;
  readonly requesterId: string | undefined;
  readonly requestTimeoutMs: number;
  readonly capabilities: readonly string[];
  readonly transport: 'stdio' | 'gateway';
  readonly gatewayCommand: string | undefined;
  readonly gatewayArgs: readonly string[];
  readonly identity: string | undefined;
  readonly replicaPath: string | undefined;
}

/** Raised when plugin configuration is unusable. */
export class ConfigError extends Error {
  readonly code = 'config_invalid';

  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const BACKEND_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * Validate host configuration.
 *
 * Called from `apply`, so a bad configuration fails the plugin fiber with a
 * message that names the offending field instead of surfacing later as a
 * spawn error or a storage surprise.
 *
 * @param config — raw configuration.
 * @returns configuration with defaults applied.
 * @throws {ConfigError} when any field is missing or mistyped.
 */
export function resolveConfig(config: unknown = {}): ResolvedConfig {
  if (!isRecord(config)) throw new ConfigError('Plugin config must be an object');
  const command = config.command === undefined ? defaultProbePath() : config.command;
  if (!isNonEmptyString(command)) throw new ConfigError('config.command must be a non-empty string');
  const args = config.args;
  if (args !== undefined && !isStringArray(args)) {
    throw new ConfigError('config.args must be an array of strings');
  }
  const cwd = config.cwd;
  if (cwd !== undefined && !isNonEmptyString(cwd)) throw new ConfigError('config.cwd must be a non-empty string');
  const env = config.env;
  if (env !== undefined) {
    if (!isRecord(env) || !Object.values(env).every((value) => typeof value === 'string')) {
      throw new ConfigError('config.env must map names to strings');
    }
  }
  const storage = config.storage ?? 'auto';
  if (storage !== 'auto' && storage !== 'memory' && storage !== 'file' && storage !== 'cordis-kv') {
    throw new ConfigError("config.storage must be 'auto', 'memory', 'file', or 'cordis-kv'");
  }
  const storagePath = config.storagePath;
  if (storagePath !== undefined && !isNonEmptyString(storagePath)) {
    throw new ConfigError('config.storagePath must be a non-empty string');
  }
  if (storage === 'file' && storagePath === undefined) {
    throw new ConfigError("config.storagePath is required when config.storage is 'file'");
  }
  const backendName = config.backendName ?? 'json';
  if (!isNonEmptyString(backendName) || !BACKEND_NAME_PATTERN.test(backendName)) {
    throw new ConfigError('config.backendName must match ^[a-z][a-z0-9_]*$');
  }
  const requesterId = config.requesterId;
  if (requesterId !== undefined && (typeof requesterId !== 'string' || !REQUESTER_ID_PATTERN.test(requesterId))) {
    throw new ConfigError('config.requesterId must be 64 lowercase hex characters');
  }
  const requestTimeoutMs = config.requestTimeoutMs ?? 15_000;
  if (!isInteger(requestTimeoutMs, 1, 600_000)) {
    throw new ConfigError('config.requestTimeoutMs must be an integer between 1 and 600000');
  }
  const transport = config.transport ?? 'stdio';
  if (transport !== 'stdio' && transport !== 'gateway') {
    throw new ConfigError("config.transport must be 'stdio' or 'gateway'");
  }
  const gatewayCommand = config.gatewayCommand;
  if (gatewayCommand !== undefined && !isNonEmptyString(gatewayCommand)) {
    throw new ConfigError('config.gatewayCommand must be a non-empty string');
  }
  if (transport === 'gateway' && gatewayCommand === undefined) {
    throw new ConfigError("config.gatewayCommand is required when config.transport is 'gateway'");
  }
  const gatewayArgs = config.gatewayArgs;
  if (gatewayArgs !== undefined && !isStringArray(gatewayArgs)) {
    throw new ConfigError('config.gatewayArgs must be an array of strings');
  }
  const identity = config.identity;
  if (identity !== undefined && (typeof identity !== 'string' || !REQUESTER_ID_PATTERN.test(identity))) {
    throw new ConfigError('config.identity must be 64 lowercase hex characters');
  }
  const replicaPath = config.replicaPath;
  if (replicaPath !== undefined && !isNonEmptyString(replicaPath)) {
    throw new ConfigError('config.replicaPath must be a non-empty string');
  }
  const capabilities =
    config.capabilities ?? (transport === 'gateway' ? GATEWAY_CAPABILITIES : DEFAULT_CAPABILITIES);
  if (!isStringArray(capabilities)) throw new ConfigError('config.capabilities must be an array of strings');
  return {
    command,
    args: args ?? [],
    cwd,
    env: env as Readonly<Record<string, string>> | undefined,
    storage,
    storagePath,
    backendName,
    requesterId,
    requestTimeoutMs,
    capabilities,
    transport,
    gatewayCommand,
    gatewayArgs: gatewayArgs ?? [],
    identity,
    replicaPath,
  };
}

/**
 * Cordis service exposing the connection to other plugins as `ctx.rovewire`.
 *
 * Registration and removal are handled by {@link Service}; the client teardown
 * is registered separately by `apply` so it runs before the service is
 * withdrawn from the context.
 */
export class RovewireConnectionService extends Service {
  readonly client: PeerClient;
  readonly storeKind: StoreKind;
  readonly config: ResolvedConfig;
  /** Gateway transport in 'gateway' mode; null for the R0 stdio probe. */
  readonly gateway: GatewayTransport | null;
  /** Durable session replica in 'gateway' mode; null for the R0 stdio probe. */
  readonly replica: SessionReplica | null;

  constructor(ctx: Context, config: ResolvedConfig) {
    super(ctx, ROVEWIRE_SERVICE_NAME);
    const { store, kind } = createRequestStore(ctx, config);
    if (config.transport === 'gateway') {
      const gatewayCommand = config.gatewayCommand;
      if (gatewayCommand === undefined) {
        throw new ConfigError('Gateway transport requires config.gatewayCommand');
      }
      const transport = new GatewayTransport({
        gatewayCommand,
        gatewayArgs: config.gatewayArgs,
        ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
        ...(config.env === undefined ? {} : { env: config.env }),
        ...(config.identity === undefined ? {} : { identity: config.identity }),
        requestTimeoutMs: config.requestTimeoutMs,
      });
      this.gateway = transport;
      this.replica = new SessionReplica({ store: createReplicaStore(ctx, config), transport });
      this.client = createPeerClient({
        transport,
        store,
        capabilities: config.capabilities,
        ...(config.identity === undefined ? {} : { requesterId: config.identity }),
      });
    } else {
      const transport = new StdioNdjsonTransport({
        command: config.command,
        args: config.args,
        ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
        ...(config.env === undefined ? {} : { env: config.env }),
        requestTimeoutMs: config.requestTimeoutMs,
      });
      this.gateway = null;
      this.replica = null;
      this.client = createPeerClient({
        transport,
        store,
        capabilities: config.capabilities,
        ...(config.requesterId === undefined ? {} : { requesterId: config.requesterId }),
      });
    }
    this.storeKind = kind;
    this.config = config;
  }

  /** True while the peer process is alive. */
  get connected(): boolean {
    const transport = this.client.transport;
    return transport.running;
  }

  /** Peer process id, when a peer has been spawned. */
  get pid(): number | undefined {
    const transport = this.client.transport;
    if (transport instanceof StdioNdjsonTransport) return transport.pid;
    if (transport instanceof GatewayTransport) return transport.pid;
    return undefined;
  }

  /** Close the peer and every store. Idempotent. */
  async dispose(): Promise<void> {
    try {
      await this.client.close();
    } finally {
      await this.replica?.close();
    }
  }
}

/**
 * Replica storage for 'gateway' mode.
 *
 * A configured directory survives a restart; without one the replica still
 * works but stays process-local, which is a correctness downgrade rather than
 * a failure, so it is logged instead of refused.
 */
function createReplicaStore(ctx: Context, config: ResolvedConfig): ReplicaStore {
  if (config.replicaPath !== undefined) return new FileReplicaStore(config.replicaPath);
  ctx
    .logger('rovewire')
    .warn('Gateway mode without replicaPath; the session replica will not survive a restart');
  return new MemoryReplicaStore();
}

function createRequestStore(ctx: Context, config: ResolvedConfig): { store: RequestStateStore; kind: StoreKind } {
  const hub = readStorageHub(ctx);
  if (config.storage === 'memory') return { store: new MemoryRequestStore(), kind: 'memory' };
  if (config.storage === 'file') {
    if (config.storagePath === undefined) throw new ConfigError('File storage requires config.storagePath');
    return { store: new FileRequestStore(config.storagePath), kind: 'file' };
  }
  if (config.storage === 'cordis-kv') {
    if (hub === undefined) throw new ConfigError('Cordis KV storage requires the ctx.storage service');
    return { store: new CordisKvRequestStore(hub, config.backendName), kind: 'cordis-kv' };
  }
  if (hub !== undefined) return { store: new CordisKvRequestStore(hub, config.backendName), kind: 'cordis-kv' };
  if (config.storagePath !== undefined) {
    return { store: new FileRequestStore(config.storagePath), kind: 'file' };
  }
  ctx.logger('rovewire').warn('No ctx.storage service and no storagePath; request bindings will not survive a restart');
  return { store: new MemoryRequestStore(), kind: 'memory' };
}

function readStorageHub(ctx: Context): StorageHub | undefined {
  const candidate = ctx.reflect.get('storage', false);
  return isStorageHub(candidate) ? candidate : undefined;
}

/**
 * Load the connection layer into a host context.
 *
 * @param ctx — owning Cordis context.
 * @param config — peer command and storage selection.
 * @throws {ConfigError} when configuration is invalid.
 */
export function apply(ctx: Context, config?: Config): void {
  const resolved = resolveConfig(config);
  const service = new RovewireConnectionService(ctx, resolved);
  ctx.fiber.effect(() => () => service.dispose(), 'rovewire:connection');
}

/** Cordis plugin object; load with `ctx.plugin(RovewirePlugin, config)`. */
export const RovewirePlugin: Plugin.Object<Config> = {
  name: ROVEWIRE_SERVICE_NAME,
  apply,
};

export default RovewirePlugin;
