/**
 * Test double for the R0 native probe.
 *
 * Speaks the same long-lived NDJSON contract as the `x86_64` probe: request
 * frames on stdin, responses and events on stdout, diagnostics on stderr. It is
 * a fixture, not a reference implementation, but two of its behaviours are
 * deliberately faithful to the real probe because the connection layer depends
 * on them:
 *
 * - task state outlives the process (persisted under `--state <path>`), so a
 *   restart can answer a lookup for a request submitted by a previous process;
 * - a stream carries a cursor per event, so a resume continues after the last
 *   cursor the host persisted instead of replaying.
 *
 * Extra `__`-prefixed operations exist only to exercise framing behaviour
 * (split writes, bursts, garbage, stderr noise, abrupt death).
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';

/** Identity this fixture reports for the connected host. */
const REQUESTER_ID = '3f'.repeat(32);

/** Capabilities the fixture can serve. */
const CAPABILITIES = new Set(['lookup_receipt', 'resume_events', 'fetch_artifact', 'fixture.report']);

/** Complete artifact size served by `fetch_artifact`. */
const ARTIFACT_TOTAL_BYTES = 3000;
/** Chunk size served by `fetch_artifact`. */
const CHUNK_BYTES = 1000;
/** Number of events produced for every submitted request. */
const EVENT_COUNT = 5;
/** Exit code used to simulate a crash. */
const CRASH_EXIT_CODE = 7;

/**
 * Exit status recorded for a cancelled task.
 *
 * 125 is the canonical cooperative-stop code from `lookup-receipts-v1.json`;
 * the fixture never reports the shell's ad-hoc `130`. Tests that need the
 * signal path set `MOCK_PEER_CANCEL_EXIT=-9`.
 */
const CANCEL_EXIT_CODE = (() => {
  const raw = process.env.MOCK_PEER_CANCEL_EXIT;
  if (raw === undefined) return 125;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < -2_147_483_648 || parsed > 2_147_483_647) {
    throw new Error(`MOCK_PEER_CANCEL_EXIT must be a signed 32-bit integer, got '${raw}'`);
  }
  return parsed;
})();

interface StoredEvent {
  cursor: string;
  name: string;
  data: unknown;
}

interface StoredRequest {
  taskId: string;
  exitCode: number | null;
  events: StoredEvent[];
}

interface StoredState {
  requests: Record<string, StoredRequest>;
}

const argv = process.argv.slice(2);
const stateIndex = argv.indexOf('--state');
const statePath = stateIndex >= 0 ? argv[stateIndex + 1] : undefined;
const listenIndex = argv.indexOf('--listen');
const listenAddress = listenIndex >= 0 ? argv[listenIndex + 1] : undefined;

const state: StoredState = loadState();
/** Frame sink; stdio by default, one socket per connection in `--listen` mode. */
let emit: (line: string) => void = (line) => {
  process.stdout.write(line);
};

function loadState(): StoredState {
  if (statePath === undefined) return { requests: {} };
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as unknown;
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as StoredState).requests === 'object') {
      return parsed as StoredState;
    }
  } catch {
    // A missing or unreadable state file simply starts empty.
  }
  return { requests: {} };
}

function persist(): void {
  if (statePath === undefined) return;
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state), 'utf8');
}

function send(frame: unknown): void {
  emit(`${JSON.stringify(frame)}\n`);
}

function reply(id: string, body: unknown): void {
  send({ type: 'response', id, ok: true, body });
}

function fail(id: string, code: string, message: string): void {
  send({ type: 'response', id, ok: false, error: { code, message } });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

function requireString(id: string, source: Record<string, unknown>, key: string): string | undefined {
  const value = readString(source, key);
  if (value === undefined) fail(id, 'bad_request', `missing ${key}`);
  return value;
}

function artifactBytes(total: number): Buffer {
  const bytes = Buffer.alloc(total);
  for (let index = 0; index < total; index += 1) bytes[index] = (index * 31 + 7) & 0xff;
  return bytes;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function cursorOf(index: number): string {
  return `c${index}`;
}

function cursorIndex(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const match = /^c([0-9]{1,6})$/.exec(cursor);
  return match === null ? -1 : Number(match[1]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function submit(id: string, body: Record<string, unknown>): void {
  const requestId = requireString(id, body, 'requestId');
  if (requestId === undefined) return;
  const events: StoredEvent[] = [];
  for (let index = 1; index <= EVENT_COUNT; index += 1) {
    events.push({ cursor: cursorOf(index), name: 'progress', data: { step: index } });
  }
  const taskId = randomUUID();
  state.requests[requestId] = { taskId, exitCode: null, events };
  persist();
  reply(id, { requestId, taskId, cursor: cursorOf(0) });
}

function lookup(id: string, body: Record<string, unknown>): void {
  const requestId = requireString(id, body, 'requestId');
  if (requestId === undefined) return;
  const stored = state.requests[requestId];
  let value = 'not_found';
  if (stored !== undefined) {
    value = stored.exitCode === null ? `${stored.taskId} running` : `${stored.taskId} ${stored.exitCode}`;
  }
  reply(id, { receipt: `id=${REQUESTER_ID}\nreceipt=${value}\n` });
}

async function resume(id: string, body: Record<string, unknown>): Promise<void> {
  const requestId = requireString(id, body, 'requestId');
  if (requestId === undefined) return;
  const stored = state.requests[requestId];
  if (stored === undefined) {
    fail(id, 'unknown_request', 'no such request');
    return;
  }
  const from = cursorIndex(readString(body, 'cursor'));
  if (from < 0) {
    fail(id, 'cursor_unknown', 'unknown cursor');
    return;
  }
  const crashAfterRaw = body.crashAfter;
  const crashAfter = typeof crashAfterRaw === 'number' ? crashAfterRaw : Number.POSITIVE_INFINITY;
  reply(id, { accepted: true, cursor: cursorOf(from) });
  let emitted = 0;
  for (const event of stored.events) {
    if (cursorIndex(event.cursor) <= from) continue;
    await sleep(1);
    send({ type: 'event', id, seq: cursorIndex(event.cursor), cursor: event.cursor, name: event.name, data: event.data });
    emitted += 1;
    if (emitted >= crashAfter) {
      persist();
      process.exit(CRASH_EXIT_CODE);
    }
  }
  send({
    type: 'stream_end',
    id,
    reason: 'complete',
    cursor: cursorOf(stored.events.length),
  });
}

function fetchArtifact(id: string, body: Record<string, unknown>): void {
  const offsetRaw = body.offset;
  const offset = typeof offsetRaw === 'number' && Number.isInteger(offsetRaw) ? offsetRaw : 0;
  const bytes = artifactBytes(ARTIFACT_TOTAL_BYTES);
  const chunk = bytes.subarray(offset, Math.min(offset + CHUNK_BYTES, ARTIFACT_TOTAL_BYTES));
  reply(id, {
    offset,
    length: chunk.length,
    totalBytes: ARTIFACT_TOTAL_BYTES,
    sha256: sha256Hex(bytes),
    chunkDigest: sha256Hex(chunk),
    chunkBase64: chunk.toString('base64'),
  });
}

function cancel(id: string, body: Record<string, unknown>): void {
  const requestId = requireString(id, body, 'requestId');
  if (requestId === undefined) return;
  const stored = state.requests[requestId];
  if (stored !== undefined) {
    stored.exitCode = CANCEL_EXIT_CODE;
    persist();
  }
  reply(id, { requestId, accepted: true, state: 'cancelling' });
}

function splitReply(id: string): void {
  const line = `${JSON.stringify({ type: 'response', id, ok: true, body: { split: true } })}\n`;
  const middle = Math.floor(line.length / 2);
  process.stdout.write(line.slice(0, middle));
  setTimeout(() => {
    process.stdout.write(line.slice(middle));
  }, 5);
}

function garbageThenReply(id: string): void {
  process.stdout.write('this line is not a frame\n');
  reply(id, { survived: true });
}

function badResponse(id: string): void {
  process.stdout.write(`${JSON.stringify({ type: 'response', id })}\n`);
}

function burst(id: string): void {
  const first = JSON.stringify({ type: 'response', id, ok: true, body: { burst: true } });
  const second = JSON.stringify({ type: 'response', id: 'unknown-frame', ok: true, body: {} });
  process.stdout.write(`${first}\n${second}\n`);
}

function stderrNoise(id: string): void {
  process.stderr.write('probe: diagnostic one\nprobe: diagnostic two\n');
  reply(id, { noisy: true });
}

async function handle(frame: Record<string, unknown>): Promise<void> {
  if (frame.type !== 'request' || typeof frame.id !== 'string' || typeof frame.op !== 'string') return;
  const id = frame.id;
  const op = frame.op;
  const body = asRecord(frame.body);
  switch (op) {
    case 'negotiate': {
      const offered = Array.isArray(body.capabilities) ? body.capabilities : [];
      const capabilities = offered.filter((entry): entry is string => typeof entry === 'string' && CAPABILITIES.has(entry));
      reply(id, { protocol: 'rovewire.r0', version: 1, capabilities, requesterId: REQUESTER_ID });
      return;
    }
    case 'submit':
      submit(id, body);
      return;
    case 'lookup_receipt':
      lookup(id, body);
      return;
    case 'resume_events':
      await resume(id, body);
      return;
    case 'fetch_artifact':
      fetchArtifact(id, body);
      return;
    case 'cancel':
      cancel(id, body);
      return;
    case '__echo':
      reply(id, { body });
      return;
    case '__crash':
      persist();
      process.exit(CRASH_EXIT_CODE);
      return;
    case '__split':
      splitReply(id);
      return;
    case '__garbage':
      garbageThenReply(id);
      return;
    case '__bad_response':
      badResponse(id);
      return;
    case '__burst':
      burst(id);
      return;
    case '__stderr':
      stderrNoise(id);
      return;
    default:
      fail(id, 'unsupported_operation', `unknown operation ${op}`);
  }
}

function dispatch(line: string): void {
  if (line.trim().length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  void handle(asRecord(parsed));
}

if (listenAddress === undefined) {
  const output = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  output.on('line', dispatch);
  output.on('close', () => {
    process.exit(0);
  });
} else {
  // `--listen host:port` serves the same frames over one TCP connection, so the
  // relay-probe adapter can be exercised without an Android device.
  const separator = listenAddress.lastIndexOf(':');
  const host = separator < 0 ? '127.0.0.1' : listenAddress.slice(0, separator);
  const port = Number(listenAddress.slice(separator + 1));
  const server = createServer((socket: Socket) => {
    emit = (line) => socket.write(line);
    const lines = createInterface({ input: socket, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on('line', dispatch);
    socket.on('error', () => undefined);
  });
  server.listen(port, host, () => {
    process.stderr.write(`mock-peer listening on ${host}:${String((server.address() as { port: number }).port)}\n`);
  });
}
