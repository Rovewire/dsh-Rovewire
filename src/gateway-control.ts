/**
 * Read-only probe of a running Gateway's loopback control endpoint.
 *
 * The terminal entry point writes `gateway.lock` beside the configuration and
 * serves a one-line JSON control protocol on a loopback port. This module only
 * reads the lock and asks `{"op":"status"}`; it never starts, stops, or
 * otherwise changes the Gateway, and it never spawns a process.
 *
 * The reply is the Gateway's own report, so the Pi layer reflects the adapter
 * the Gateway is configured to attach to rather than a guess made here.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { PiLayerState } from './gateway-status.js';

/** Lock document written by the Gateway instance lock. */
export interface GatewayLockRecord {
  readonly version?: number;
  readonly pid?: number;
  readonly control_address?: string;
  readonly pi_address?: string | null;
}

/** One probed control status, narrowed to the fields the sidebar uses. */
export interface GatewayControlStatus {
  readonly gateway: 'ready' | 'stopped';
  readonly pid: number;
  readonly pi: PiLayerState;
}

// The Gateway answers `status` only after its own bounded Pi reachability
// check (500 ms in the official binary). A shorter client bound turns a
// running Gateway with an offline adapter into a false "stopped".
const PROBE_TIMEOUT_MS = 700;

/** Read `gateway.lock` from a data directory, or `undefined` when absent. */
export async function readGatewayLock(dataDir: string): Promise<GatewayLockRecord | undefined> {
  let text: string;
  try {
    text = await readFile(join(dataDir, 'gateway.lock'), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as GatewayLockRecord;
  } catch {
    return undefined;
  }
}

function parseAddress(value: string): { host: string; port: number } | undefined {
  const split = value.lastIndexOf(':');
  if (split <= 0) return undefined;
  const host = value.slice(0, split);
  const port = Number(value.slice(split + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

function piLayer(value: unknown): PiLayerState {
  if (value === 'available' || value === 'connected' || value === 'online') return 'connected';
  if (value === 'disabled') return 'disabled';
  return 'unavailable';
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

/**
 * Ask one running Gateway for its status.
 *
 * A missing `gateway.lock` in the configured data directory is a positive
 * `stopped`: a running Gateway publishes the lock before it is reachable and
 * deletes it on a graceful stop. A live lock whose recorded process is gone is
 * also `stopped`. Only an unreadable reply from a live-looking lock is treated
 * as inconclusive (`undefined`), so an old or foreign lock can never fake
 * readiness but also never tears down a healthy link.
 */
export async function probeGatewayControl(dataDir: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<GatewayControlStatus | undefined> {
  const lock = await readGatewayLock(dataDir);
  if (lock === undefined) return { gateway: 'stopped', pid: 0, pi: 'unavailable' };
  const pid = typeof lock.pid === 'number' ? lock.pid : 0;
  const address = typeof lock.control_address === 'string' ? parseAddress(lock.control_address) : undefined;
  if (address === undefined) return undefined;
  if (pid > 0 && !processAlive(pid)) {
    // The lock names a process that no longer exists. A bundled bridge may
    // still hold a stale link, but the Gateway itself is gone: report the
    // proven stopped state rather than leaving the sidebar on "ready".
    return { gateway: 'stopped', pid, pi: 'unavailable' };
  }
  return await new Promise<GatewayControlStatus | undefined>((resolve) => {
    let settled = false;
    const finish = (value: GatewayControlStatus | undefined): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    const socket = connect({ host: address.host, port: address.port });
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref();
    let buffer = '';
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write('{"op":"status"}\n'));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        const parsed: unknown = JSON.parse(buffer.slice(0, newline));
        if (typeof parsed !== 'object' || parsed === null) return finish(undefined);
        const reply = parsed as Record<string, unknown>;
        const status = reply.status;
        if (typeof status !== 'object' || status === null) return finish(undefined);
        const value = status as Record<string, unknown>;
        if (value.gateway !== 'running') return finish(undefined);
        const pid = typeof value.pid === 'number' ? value.pid : 0;
        finish({ gateway: 'ready', pid, pi: piLayer(value.pi) });
      } catch {
        finish(undefined);
      }
    });
    socket.once('error', () => finish(undefined));
    socket.once('close', () => finish(undefined));
    socket.once('timeout', () => finish(undefined));
  });
}
