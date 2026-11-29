/**
 * R0 relay-probe adapter: `StdioNdjsonTransport` over the native Android probe.
 *
 * The packaged plugin ships a small ELF64 probe (`bin/relay-probe`, built for
 * `x86_64-linux-android`) that speaks the exact stdio NDJSON contract the
 * transport expects and forwards every line to a worker reachable on a TCP
 * loopback port. On a phone that port is exposed by
 * `adb -s <serial> reverse tcp:19301 tcp:19301`, so the probe makes real
 * native calls against a worker running on the development host while the
 * connection layer above it stays completely unaware of the hop.
 *
 * This module only assembles the spawn options. Frame semantics, timeouts, and
 * teardown remain the transport's responsibility, so R1 can replace the probe
 * with the formal gateway client without touching {@link PeerClient}.
 *
 * @module
 */

import { fileURLToPath } from 'node:url';
import { createStdioTransport, TransportError, type ConnectionTransport, type StdioTransportOptions } from './transport.js';

/** Relay port used by the R0 development forward (inside the P6 port range). */
export const DEFAULT_RELAY_ADDRESS = '127.0.0.1:19301';

/**
 * `host:port` relay endpoint.
 *
 * The host may be a hostname, an IPv4 literal, or a bracketed IPv6 literal; the
 * port must be a decimal number in 1..65535 with no leading zero.
 */
const RELAY_ADDRESS_PATTERN = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:]+\]):([1-9][0-9]{0,4})$/i;

/** Validate a relay endpoint before it becomes an argument of the probe. */
export function isRelayAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = RELAY_ADDRESS_PATTERN.exec(value);
  if (match === null) return false;
  const port = Number(match[1]);
  return port >= 1 && port <= 65_535;
}

/**
 * Build the probe's argument vector.
 *
 * @param relay — `host:port` endpoint; defaults to {@link DEFAULT_RELAY_ADDRESS}.
 */
export function relayProbeArgs(relay: string = DEFAULT_RELAY_ADDRESS): readonly string[] {
  if (!isRelayAddress(relay)) {
    throw new TransportError('transport_spawn_failed', `Relay address must be host:port, got ${JSON.stringify(relay)}`);
  }
  return ['--relay', relay];
}

/** Packaged probe location, relative to the built module (`dist/bridge.js`). */
export function defaultProbePath(): string {
  return fileURLToPath(new URL('../bin/relay-probe', import.meta.url));
}

/** Options for {@link createRelayProbeTransport}. */
export interface RelayProbeTransportOptions extends Omit<StdioTransportOptions, 'command' | 'args'> {
  /** Probe executable; defaults to the packaged `bin/relay-probe`. */
  readonly probePath?: string;
  /** Worker endpoint exposed by the reverse forward. */
  readonly relay?: string;
}

/**
 * Create a transport that spawns the native probe against a relayed worker.
 *
 * @param options — probe path, relay endpoint, and standard transport tuning.
 * @returns a transport indistinguishable from any other {@link ConnectionTransport}.
 * @throws {TransportError} `transport_spawn_failed` for a malformed relay endpoint.
 */
export function createRelayProbeTransport(options: RelayProbeTransportOptions = {}): ConnectionTransport {
  const { probePath, relay, ...transport } = options;
  const resolvedRelay = relay ?? DEFAULT_RELAY_ADDRESS;
  return createStdioTransport({
    ...transport,
    command: probePath ?? defaultProbePath(),
    args: relayProbeArgs(resolvedRelay),
  });
}
