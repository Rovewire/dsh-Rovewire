/**
 * Test stand-in for the native `relay-probe` executable.
 *
 * It performs the same job as `native/relay-probe`: forwards stdin lines to a
 * TCP worker and worker lines back to stdout. The real ELF64 probe is built and
 * exercised on the Android host; this Node twin lets the adapter test run on a
 * developer machine and in CI without a cross toolchain.
 */
import { connect } from 'node:net';

const argv = process.argv.slice(2);
const relayIndex = argv.indexOf('--relay');
const relay = relayIndex >= 0 ? argv[relayIndex + 1] : undefined;
if (relay === undefined) {
  process.stderr.write('stdio-tcp-bridge: --relay host:port is required\n');
  process.exit(2);
}

const separator = relay.lastIndexOf(':');
const host = relay.slice(0, separator);
const port = Number(relay.slice(separator + 1));
const socket = connect({ host, port });
socket.setNoDelay(true);
socket.on('error', (error) => {
  process.stderr.write(`stdio-tcp-bridge: ${error.message}\n`);
  process.exit(3);
});
socket.on('connect', () => {
  process.stdin.on('data', (chunk) => {
    socket.write(chunk);
  });
  process.stdin.on('end', () => {
    socket.end();
  });
});
socket.on('data', (chunk) => {
  process.stdout.write(chunk);
});