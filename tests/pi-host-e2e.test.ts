/**
 * Real-stack dsh2pi acceptance test.
 *
 * This drives the *actual* chain end to end:
 *
 *   DSH GatewayTransport -> real Rust Gateway (owned fixture)
 *     -> real pi-rovewire adapter (this Node build) -> real Pi 1.8.0
 *
 * It is gated so the ordinary `npm test` never needs the Rust binaries, the
 * adapter, or a Pi install. Run it inside WSL with:
 *
 *   ROVEWIRE_RUN_PI_HOST_E2E=1 node --test .test-dist/tests/pi-host-e2e.test.js
 *
 * The adapter build and the Pi package are copied to a native Linux path under
 * /tmp (drvfs `/mnt/d` import of the Pi bundle takes ~90s, far over the Gateway
 * RPC timeout). No real Pi/DSH profile or credential is touched: every state
 * directory is an isolated temp dir and the model provider is a local mock.
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { ExchangePanel } from '../src/exchange-client.js';
import { detailId } from '../src/conversation-view.js';
import { GatewayTransport } from '../src/gateway-transport.js';
import { HostSessionRequester, type HostConversation } from '../src/host-session.js';
import { HostSessionRequesterUi } from '../src/host-session-ui.js';
import { resolveConfig } from '../src/index.js';
import { RemoteUiSettingsController } from '../src/remote-ui.js';
import { MemoryRemoteUiSettingsStore } from '../src/remote-ui-settings.js';
import { MemoryReplicaStore, SessionReplica } from '../src/session-replica.js';
import { repositoryRoot } from './support/paths.js';

const RUN = process.env.ROVEWIRE_RUN_PI_HOST_E2E === '1';
const PROVIDER = 'dsh2pi-e2e';
const MODEL = 'dsh2pi-e2e-model';
const WS = 'ws';
const NATIVE = 'native-e2e';
const STRICT = process.env.ROVEWIRE_PI_HOST_STRICT_ARTIFACT === '1';
const TEMP_ROOT = process.env.ROVEWIRE_PI_HOST_TEMP_ROOT ?? process.env.ROVEWIRE_PI_HOST_SCRATCH ?? process.env.TMPDIR ?? '/tmp';
const CACHE = join(TEMP_ROOT, 'dsh2pi-e2e-cache');

const target = process.env.ROVEWIRE_PI_HOST_GATEWAY_TARGET ?? join(repositoryRoot(), '.test-dist', 'rust-gateway-target', 'debug');
const bridge = join(target, 'rovewire-gateway-bridge');
const fixture = join(target, 'rovewire-gateway-fixture');

interface Record_ { [key: string]: any }

function adapterSource(): string | undefined {
  const candidate = process.env.PI_ROVEWIRE_DIR
    ? process.env.PI_ROVEWIRE_DIR
    : join(repositoryRoot(), '..', 'pi-Rovewire');
  const cli = join(candidate, 'dist', 'cli.js');
  const piCli = join(candidate, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  const piPkg = join(candidate, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
  return existsSync(cli) && existsSync(piCli) && existsSync(piPkg) ? candidate : undefined;
}

const source = adapterSource();
const skip = !RUN && !STRICT && 'set ROVEWIRE_RUN_PI_HOST_E2E=1 (Linux/WSL) to run the real Pi host stack';

/**
 * Wire-compat shim (ephemeral /tmp copy only; the pi-RoveWire repo and its dist
 * are untouched). The shipped adapter's dist/host.js serializes each live
 * frame's `native_checkpoint` as the raw integer, but the Gateway's
 * HostLiveFrame requires a string and the adapter's own checkpoints.ts
 * documents "checkpoints are strings on the wire" (encodeCheckpoint). This
 * two-line restoration emits encodeCheckpoint(frame.checkpoint) and derives
 * next_live_checkpoint from the raw page checkpoint. Set
 * ROVEWIRE_PI_HOST_STRICT_ARTIFACT=1 to skip it and reproduce the upstream
 * deserialization failure ("adapter returned an unusable live frame").
 */
function applyCheckpointShim(hostJs: string): void {
  if (STRICT) return;
  if (!existsSync(hostJs)) return;
  const before = readFileSync(hostJs, 'utf8');
  const patched = before
    .replace('native_checkpoint: frame.checkpoint,', 'native_checkpoint: encodeCheckpoint(frame.checkpoint),')
    .replace('next_live_checkpoint: encodeCheckpoint(frames.at(-1)?.native_checkpoint ?? after)',
      'next_live_checkpoint: encodeCheckpoint(page.at(-1)?.checkpoint ?? after)');
  if (patched !== before) writeFileSync(hostJs, patched);
}

/** Copy the adapter build and Pi package to a native Linux path, cached. */
function ensureCache(from: string, t: { diagnostic(message: string): void; after(fn: () => void): void }) {
  // Include the executed adapter build, requester build, and Gateway binaries
  // in the identity. Strict runs always copy fresh, even for identical inputs.
  const digest = createHash('sha256');
  function hash(path: string) {
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        digest.update(name + '\0');
        hash(join(path, name));
      }
    } else {
      digest.update(createHash('sha256').update(readFileSync(path)).digest());
    }
  }
  let directory = CACHE;
  if (STRICT) {
    for (const artifact of [bridge, fixture, join(repositoryRoot(), '.test-dist', 'src'), join(from, 'dist'),
      join(from, 'package-lock.json'), join(from, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist')]) {
      hash(artifact);
    }
    const artifactDigest = digest.digest('hex');
    directory = mkdtempSync(join(TEMP_ROOT, 'dsh2pi-strict-' + artifactDigest + '-'));
    const cleanup = directory;
    t.after(() => rmSync(cleanup, { recursive: true, force: true }));
    cpSync(bridge, join(directory, 'rovewire-gateway-bridge'));
    cpSync(fixture, join(directory, 'rovewire-gateway-fixture'));
    t.diagnostic('strict artifact sha256=' + artifactDigest + ' directory=' + directory);
  }
  const piVersion = JSON.parse(
    readFileSync(join(from, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'), 'utf8'),
  ).version as string;
  const marker = join(directory, 'marker');
  const stamp = String(statSync(join(from, 'dist', 'cli.js')).mtimeMs) + ':' + piVersion;
  if (!existsSync(marker) || readFileSync(marker, 'utf8') !== stamp) {
    if (!STRICT) rmSync(directory, { recursive: true, force: true });
    const adapter = join(directory, 'adapter');
    mkdirSync(join(adapter, 'dist'), { recursive: true });
    cpSync(join(from, 'dist'), join(adapter, 'dist'), { recursive: true });
    cpSync(join(from, 'package.json'), join(adapter, 'package.json'));
    const pirun = join(directory, 'pirun', 'node_modules');
    if (STRICT) {
      mkdirSync(join(directory, 'pirun'), { recursive: true });
      symlinkSync(join(from, 'node_modules'), pirun, 'dir');
    } else {
      mkdirSync(pirun, { recursive: true });
      cpSync(join(from, 'node_modules'), pirun, { recursive: true });
    }
    writeFileSync(marker, stamp);
  }
  applyCheckpointShim(join(directory, 'adapter', 'dist', 'host.js'));
  return {
    directory,
    bridge: STRICT ? join(directory, 'rovewire-gateway-bridge') : bridge,
    fixture: STRICT ? join(directory, 'rovewire-gateway-fixture') : fixture,
    adapterCli: join(directory, 'adapter', 'dist', 'cli.js'),
    piCli: join(directory, 'pirun', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'),
    piPackage: join(directory, 'pirun', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js'),
  };
}

/** A local OpenAI-compatible server that streams a slow text draft then a bash tool call. */
async function startMock(): Promise<{ baseUrl: string; requests: () => number; lastUser: () => string; release: () => void; close: () => Promise<void> }> {
  const requests: Record_[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sse = (payload: unknown): string => 'data: ' + JSON.stringify(payload) + '\n\n';
  const chunk = (delta: Record_, finish: string | null = null): Record_ => ({
    id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
    model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const textOf = (content: unknown): string =>
    typeof content === 'string' ? content
      : Array.isArray(content) ? content.map((p: Record_) => (p && typeof p.text === 'string' ? p.text : '')).join('')
        : '';
  const lastUser = (body: Record_): string => {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') return textOf(messages[i].content);
    }
    return '';
  };
  const hasTool = (body: Record_): boolean =>
    Array.isArray(body.messages) && body.messages.some((m: Record_) => m?.role === 'tool');

  const sockets = new Set<any>();
  const server: Server = createServer(async (req, res) => {
    const path = req.url ?? '/';
    if (req.method === 'GET' && path.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] }));
      return;
    }
    let body = '';
    await new Promise<void>((resolve) => { req.on('data', (c) => { body += c; }); req.on('end', () => resolve()); });
    const parsed = body ? JSON.parse(body) : {};
    requests.push(parsed);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.flushHeaders?.();
    const text = lastUser(parsed);
    const finish = (): void => {
      res.write(sse(chunk({}, 'stop')));
      res.write('data: [DONE]\n\n');
      res.end();
    };
    if (text === 'R2_ABORT') {
      await new Promise<void>(resolve => res.once('close', resolve));
      return;
    }
    if (text === 'R2_HOLD') await held;
    if (text.includes('E2E_TOOL') && !hasTool(parsed)) {
      res.write(sse(chunk({ role: 'assistant', reasoning_content: 'Planning the inspection.' })));
      await delay(300);
      res.write(sse(chunk({ content: 'Draft: reading ' })));
      await delay(300);
      res.write(sse(chunk({ content: 'the workspace. ' })));
      await delay(1600);
      res.write(sse(chunk({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_e2e_bash', type: 'function', function: { name: 'bash', arguments: '{"command":"sleep 1 && echo e2e-tool-ok"}' } }],
      })));
      res.write(sse(chunk({}, 'tool_calls')));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (text.includes('E2E_TOOL') && hasTool(parsed)) {
      await delay(1400);
      res.write(sse(chunk({ role: 'assistant', content: 'Final answer: inspected e2e-tool-ok.' })));
      finish();
      return;
    }
    res.write(sse(chunk({ role: 'assistant', content: 'ok' })));
    finish();
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock did not bind');
  return {
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    release, requests: () => requests.length,
    lastUser: () => lastUser(requests.at(-1) ?? {}),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function freePortAsync(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (address === null || typeof address === 'string') { srv.close(); reject(new Error('no port')); return; }
      const port = address.port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitTcp(address: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: address.split(':')[0]!, port: Number(address.split(':')[1]) });
      const done = (value: boolean): void => { socket.destroy(); resolve(value); };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      setTimeout(() => done(false), 500);
    });
    if (ok) return true;
    await delay(100);
  }
  return false;
}

/** One length-prefixed JSON request to the adapter's local loopback server. */
async function adapterRequest(
  address: string, token: string, peer: string, request: Record_, timeoutMs = 20000,
): Promise<Record_> {
  return await new Promise<Record_>((resolve, reject) => {
    const [host, portText] = address.split(':');
    const socket = connect({ host: host!, port: Number(portText) });
    const chunks: Buffer[] = [];
    let expected: number | undefined;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('adapter request timed out')); }, timeoutMs);
    socket.on('data', (data: Buffer) => {
      chunks.push(data);
      const buffer = Buffer.concat(chunks);
      if (expected === undefined && buffer.length >= 4) expected = buffer.readUInt32BE(0);
      if (expected !== undefined && buffer.length >= 4 + expected) {
        clearTimeout(timer);
        socket.destroy();
        resolve(JSON.parse(buffer.subarray(4, 4 + expected).toString('utf8')));
      }
    });
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
    const body = Buffer.from(JSON.stringify({ token, peer, request }), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    socket.write(Buffer.concat([header, body]));
  });
}

function seedSession(sessionDir: string, workspace: string, id: string, marker: string): void {
  const header = { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: workspace };
  const user = {
    type: 'message', id: 'entry-user', parentId: null, timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', content: marker, timestamp: Date.parse('2026-01-01T00:00:01.000Z') },
  };
  const assistant = {
    type: 'message', id: 'entry-assistant', parentId: 'entry-user', timestamp: '2026-01-01T00:00:02.000Z',
    message: {
      role: 'assistant', content: [{ type: 'text', text: 'prior answer' }], stopReason: 'stop',
      api: 'openai-completions', provider: PROVIDER, model: MODEL,
      timestamp: Date.parse('2026-01-01T00:00:02.000Z'),
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  };
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, id + '.jsonl'), JSON.stringify(header) + '\n' + JSON.stringify(user) + '\n' + JSON.stringify(assistant) + '\n');
}

function writeModels(agentDir: string, baseUrl: string): void {
  const models = {
    providers: {
      [PROVIDER]: {
        baseUrl, api: 'openai-completions', apiKey: 'dsh2pi-e2e-key',
        models: [{
          id: MODEL, name: 'DSH2PI E2E Mock', reasoning: false, input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
        }],
      },
    },
  };
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify(models));
}

function isolatedEnv(state: string): Record_ {
  const at = (name: string): string => join(state, name);
  return {
    PI_CODING_AGENT_DIR: at('agent'),
    PI_CODING_AGENT_SESSION_DIR: at('sessions'),
    HOME: at('home'),
    USERPROFILE: at('home'),
    XDG_CONFIG_HOME: at('home/.config'),
    XDG_DATA_HOME: at('home/.local/share'),
    XDG_STATE_HOME: at('home/.local/state'),
    XDG_CACHE_HOME: at('home/.cache'),
  };
}

interface Stack {
  state: string;
  workspace: string;
  identity: string;
  adapterAddress: string;
  token: string;
  gatewayJson: string;
  requesterJson: string;
  piHostFile: string;
  grants: 'enabled' | 'continue-only' | 'disabled';
  transport: GatewayTransport;
  replica: SessionReplica;
  requester: HostSessionRequester;
  adapter?: ChildProcess;
  hostRef?: string;
  gatewayPids: string[];
}

async function createStackOptions(
  ctx: { mockBaseUrl: string; cache: ReturnType<typeof ensureCache>; marker: string },
  grants: 'enabled' | 'continue-only' | 'disabled',
  r2 = false,
): Promise<Stack> {
  const state = mkdtempSync(join(TEMP_ROOT, 'dsh2pi-stack-'));
  const workspace = join(state, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const sessionDir = join(state, 'sessions');
  const agentDir = join(state, 'agent');
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(join(state, 'pdata'), { recursive: true });
  const token = 'a'.repeat(64);
  writeFileSync(join(state, 'token'), token);
  const identity = execFileSync(ctx.cache.bridge, ['prepare', state, WS], { encoding: 'utf8' }).trim();
  seedSession(sessionDir, workspace, NATIVE, ctx.marker);
  writeModels(agentDir, ctx.mockBaseUrl);
  if (r2) writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
  if (grants === 'enabled') {
    mkdirSync(join(agentDir, 'extensions'), { recursive: true });
    writeFileSync(join(agentDir, 'extensions', 'remote-check.ts'), [
      "import { appendFileSync } from 'node:fs';",
      'export default function(pi) {',
      '  pi.registerCommand("ask-live", { handler: async (_args, ctx) => {',
      '    const yes = await ctx.ui.confirm("R2 confirmation", "Continue?", {timeout: 12000});',
      '    const selected = await ctx.ui.select("Pick", ["Red","Green"], {timeout: 12000});',
      '    const text = await ctx.ui.input("Name", "placeholder", {timeout: 12000});',
      '    const edited = await ctx.ui.editor("Review", "draft");',
      '    appendFileSync(' + JSON.stringify(join(state, 'answers.log')) + ', JSON.stringify([yes,selected,text,edited]));',
      '  }});',
      '  pi.registerCommand("remote-check", { description: "Verify remote slash arguments",',
      '    handler: async (args, ctx) => {',
      '      appendFileSync(' + JSON.stringify(join(state, 'command.log')) + ', JSON.stringify(args) + "\\n");',
      '      ctx.ui.notify("PI-COMMAND-OUTPUT " + args, "info"); } });',
      '}',
    ].join('\n'));
  }

  let adapter: ChildProcess | undefined;
  let adapterAddress = '127.0.0.1:1';
  if (grants !== 'disabled') {
    const port = await freePortAsync();
    adapterAddress = '127.0.0.1:' + port;
    const workspaces = [{
      id: WS, title: 'E2E workspace', path: workspace,
      read_peers: [identity], continue_peers: [identity], create_peers: [identity],
    }];
    // Load Pi's public package before opening the adapter listener so cold
    // module evaluation on a mounted workspace does not consume the RPC budget.
    adapter = spawn('node', [
      '--import', pathToFileURL(ctx.cache.piPackage).href, ctx.cache.adapterCli, 'serve',
      '--address', adapterAddress,
      '--token-file', join(state, 'token'),
      '--instance-id', 'pi-e2e',
      '--data-dir', join(state, 'pdata'),
      '--agent-dir', agentDir,
      '--session-dir', sessionDir,
      '--workspaces-json', JSON.stringify(workspaces),
      '--pi-cli', ctx.cache.piCli,
      '--pi-package', ctx.cache.piPackage,
      '--provider', PROVIDER,
      '--model', MODEL,
      '--tools', 'bash',
      ...(grants === 'enabled' ? ['--extensions-json', JSON.stringify([join(agentDir, 'extensions', 'remote-check.ts')])] : []),
    ], { cwd: ctx.cache.directory, env: { ...process.env, ...isolatedEnv(state) }, stdio: ['ignore', 'ignore', 'inherit'] });
    if (!(await waitTcp(adapterAddress, 120000))) throw new Error('adapter did not become reachable');
  }

  const piHostFile = join(state, 'pi-host.json');
  writeFileSync(piHostFile, JSON.stringify({
    enabled: true,
    instance_id: 'pi-e2e',
    mode: 'attach',
    address: adapterAddress,
    token_file: join(state, 'token'),
    data_dir: join(state, 'pdata'),
    agent_dir: agentDir,
    session_dir: sessionDir,
  }));

  const env: Record_ = {};
  if (grants !== 'disabled') {
    env.ROVEWIRE_PI_HOST = piHostFile;
    if (r2) {
      env.ROVEWIRE_R2_BRIDGES = 'pi';
      env.ROVEWIRE_R2_CONTROL_GRANTS = JSON.stringify([{ peer: identity, workspace: WS,
        host: 'pi-rovewire:' + createHash('sha256').update('pi-e2e').digest('hex').slice(0, 24),
        operations: ['interaction.respond', 'extension.invoke'] }]);
    }
    env.ROVEWIRE_PI_HOST_GRANTS = grants === 'continue-only' ? 'continue-only' : 'enabled';
  }
  const gatewayPids: string[] = [];
  const transport = new GatewayTransport({
    gatewayCommand: ctx.cache.bridge,
    gatewayArgs: [ctx.cache.fixture, join(state, 'gateway.json'), join(state, 'requester.json')],
    env,
    identity,
    hostSessions: true,
    hostSessionR2: r2,
    requestTimeoutMs: 120000,
    connectTimeoutMs: 60000,
    shutdownTimeoutMs: 8000,
    onDiagnostic: (line: string) => {
      if (/^Owned Gateway pid=\d+$/.test(line)) gatewayPids.push(line.split('=')[1]!);
      if (/Error|panic/.test(line)) process.stderr.write('[gw] ' + line + '\n');
    },
  });
  const replica = new SessionReplica({ store: new MemoryReplicaStore(), transport });
  const requester = new HostSessionRequester(transport, replica);
  return {
    state, workspace, identity, adapterAddress, token, gatewayPids,
    gatewayJson: join(state, 'gateway.json'), requesterJson: join(state, 'requester.json'), piHostFile,
    grants, transport, replica, requester, ...(adapter === undefined ? {} : { adapter }),
  };
}

function countUserText(file: string, needle: string): number {
  if (!existsSync(file)) return 0;
  let count = 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record.type === 'message' && record.message?.role === 'user') {
        const content = record.message.content;
        const text = typeof content === 'string' ? content : JSON.stringify(content);
        if (text.includes(needle)) count += 1;
      }
    } catch { /* torn line */ }
  }
  return count;
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  await exited;
}

async function openSidebar(requester: HostSessionRequester, settings: RemoteUiSettingsController) {
  const ui = new HostSessionRequesterUi(requester, settings);
  const state = await ui.state() as Record_;
  const sessionId = state.sessions.find((session: Record_) => session.sessionId.includes(NATIVE))?.sessionId;
  assert.ok(sessionId, 'native session is visible in the Pi sidebar');
  const opened = await ui.action({ type: 'open', sessionId }) as Record_;
  assert.equal(opened.status, 'ok', JSON.stringify(opened));
  assert.ok(opened.submissionScope, 'both authenticated endpoint IDs are available');
  return { ui, sessionId, scope: opened.submissionScope };
}

test('real attachment chain: DSH requester -> Rust Gateway -> Pi 1.8.0', { skip, timeout: 300_000 }, async (t) => {
  assert.equal(process.platform, 'linux');
  assert.ok(source && existsSync(bridge) && existsSync(fixture), 'build the Pi adapter and Gateway first');
  const cache = ensureCache(source, t);
  const mock = await startMock();
  const stack = await createStackOptions({ mockBaseUrl: mock.baseUrl, cache, marker: 'ATTACHMENT_HISTORY' }, 'enabled');
  try {
    const settings = new RemoteUiSettingsController(resolveConfig({}), new MemoryRemoteUiSettingsStore());
    const sidebar = await openSidebar(stack.requester, settings);
    const nativeFile = join(stack.state, 'sessions', NATIVE + '.jsonl');
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwqLgEAAJWAXtCQbGjAAAAAElFTkSuQmCC', 'base64');
    const attachment = { sha256: createHash('sha256').update(image).digest('hex'), bytes: image.length, media_type: 'image/png', name: 'pixel.png' };
    const scoped = { sessionId: sidebar.sessionId, submissionScope: sidebar.scope };
    const note = Buffer.from('E2E_VERIFIED_FILE_CONTENT');
    const noteRef = { sha256: createHash('sha256').update(note).digest('hex'), bytes: note.length,
      media_type: 'application/octet-stream', name: 'note.txt' };
    const attachedTurn = { type: 'submit', ...scoped, prompt: 'E2E_ATTACHED_IMAGE', requestId: randomUUID(), attachments: [attachment, noteRef] };
    const beforeAttachment = mock.requests();
    const firstChunk = { type: 'attachmentChunk', ...scoped, attachment, offset: 0, data: image.subarray(0, 16).toString('base64') };
    assert.deepEqual(await sidebar.ui.action(firstChunk), { status: 'ok', nextOffset: 16 });
    const incomplete = await sidebar.ui.action(attachedTurn) as Record_;
    assert.equal(incomplete.code, 'invalid_request', JSON.stringify(incomplete));
    assert.equal(mock.requests(), beforeAttachment, 'partial attachment never starts a turn');
    assert.deepEqual(await sidebar.ui.action(firstChunk), { status: 'ok', nextOffset: 16 });
    assert.deepEqual(await sidebar.ui.action({ ...firstChunk, offset: 16, data: image.subarray(16).toString('base64') }),
      { status: 'ok', nextOffset: image.length });
    assert.deepEqual(await sidebar.ui.action({ ...firstChunk, attachment: noteRef, offset: 0, data: note.toString('base64') }),
      { status: 'ok', nextOffset: note.length });
    const attached = await sidebar.ui.action(attachedTurn) as Record_;
    assert.equal(attached.turnState, 'completed', JSON.stringify(attached));
    assert.match(readFileSync(nativeFile, 'utf8'), /E2E_ATTACHED_IMAGE/);
    const attachedUser = readFileSync(nativeFile, 'utf8').split('\n').filter(line => line.includes('E2E_ATTACHED_IMAGE'))
      .map(line => JSON.parse(line) as Record_).find(entry => entry.message?.role === 'user');
    assert.ok(attachedUser?.message.content.some((part: Record_) => part.type === 'image' && part.data),
      'Pi persisted its native image content');
    assert.match(JSON.stringify(attachedUser?.message.content), /E2E_VERIFIED_FILE_CONTENT/);
    assert.doesNotMatch(JSON.stringify(attached.view), /E2E_VERIFIED_FILE_CONTENT/);
    const attachedReplay = await sidebar.ui.action(attachedTurn) as Record_;
    assert.equal(attachedReplay.turnState, 'completed', JSON.stringify(attachedReplay));
    assert.equal(mock.requests(), beforeAttachment + 1, 'a replay did not call the provider twice');
    t.diagnostic('Attachments: partial refused, chunk replay stable, Pi wrote native image once');
  } finally {
    await stack.transport.close();
    await stopChild(stack.adapter);
    await mock.close();
  }
});

test('real chain: DSH requester -> Rust Gateway -> pi adapter -> Pi 1.8.0', { skip, timeout: 600_000 }, async (t) => {
  assert.equal(process.platform, 'linux', 'the real Pi host stack requires Linux/WSL');
  assert.ok(source, 'build the adapter and install Pi in PI_ROVEWIRE_DIR before running');
  assert.ok(existsSync(bridge) && existsSync(fixture), 'build the Gateway bridge and fixture before running');
  const cache = ensureCache(source, t);
  t.diagnostic('Gateway bridge=' + cache.bridge + ' fixture=' + cache.fixture + ' adapter=' + cache.adapterCli + ' Pi=' + cache.piCli);
  const mock = await startMock();
  const marker = 'HISTORY-MARKER-' + randomUUID().slice(0, 8);
  const ctx = { mockBaseUrl: mock.baseUrl, cache, marker };
  const stacks: Stack[] = [];
  const openStacks = async (grants: 'enabled' | 'continue-only' | 'disabled'): Promise<Stack> => {
    const stack = await createStackOptions(ctx, grants);
    stacks.push(stack);
    return stack;
  };

  try {
    // =============================================================== enabled
    const enabled = await openStacks('enabled');
    enabled.hostRef = await (async () => {
      const described = await enabled.requester.describe();
      assert.equal(described.status.kind, 'ready', 'host describe must be ready');
      assert.equal(described.hosts.length, 1);
      const host = described.hosts[0]!;
      assert.match(host.hostRef, /^pi-rovewire:/);
      return host.hostRef;
    })();
    assert.equal(await enabled.requester.capabilityNegotiated(), true);
    t.diagnostic('1) discovery: host=' + enabled.hostRef + ' adapter PID=' + enabled.adapter?.pid + ' native session=' + NATIVE);

    const catalog = await enabled.requester.catalog();
    t.diagnostic('2a) catalog status=' + JSON.stringify(catalog.status));
    if (catalog.status.kind !== 'ready') {
      const raw = await enabled.transport.hostCatalog({}).then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, code: (e as any).code, message: String((e as any).message) }));
      t.diagnostic('2b) raw hostCatalog=' + JSON.stringify(raw));
      const rawAdapter = await adapterRequest(enabled.adapterAddress, enabled.token, enabled.identity, { op: 'catalog' })
        .then((r) => r).catch((e) => ({ transportError: String(e) }));
      t.diagnostic('2c) adapter catalog=' + JSON.stringify(rawAdapter).slice(0, 800));
    }
    assert.equal(catalog.status.kind, 'ready', 'catalog status: ' + JSON.stringify(catalog.status));
    const group = catalog.groups.find((g) => g.workspaceId === WS);
    assert.ok(group, 'workspace group present');
    assert.equal(group!.canRead, true);
    assert.equal(group!.canContinue, true);
    assert.equal(group!.canCreate, true);
    assert.ok(group!.sessions.some((s) => s.nativeSessionId === NATIVE), 'seeded native session is catalogued');
    t.diagnostic('2) catalog: ' + group!.sessions.length + ' session(s) in ' + WS);

    const opened = await enabled.requester.open({ hostRef: enabled.hostRef!, nativeSessionId: NATIVE, mode: 'continue', workspaceId: WS });
    assert.equal(opened.status.kind, 'ready', 'open (continue) must succeed');
    const conversation = opened.conversation!;
    const bindingId = opened.detail!.bindingId;
    const coreSessionId = opened.detail!.sessionId;
    await conversation.refresh();
    const history = await conversation.read();
    assert.ok(history.durable.rows.some((r) => r.kind === 'user' && (r as any).text.includes(marker)),
      'imported history carries the unique marker');
    t.diagnostic('3) open: session ' + coreSessionId + ' imported marker ' + marker);

    // ---- slow reply: live draft + tool row before settlement; durable final once
    const runPrompt = 'E2E_TOOL please inspect';
    const requestId = randomUUID();
    const receipt = await conversation.submit(runPrompt, { requestId, admitOnly: true });
    assert.equal(receipt.state, 'running', 'the stdio submit reply precedes Pi settlement');
    const replayedAdmission = await conversation.submit(runPrompt, { requestId, admitOnly: true });
    assert.deepEqual(replayedAdmission, receipt, 'an admission retry returns the same task and attempt');
    await assert.rejects(
      conversation.submit('E2E_BUSY second submit', { admitOnly: true }),
      { code: 'session_busy' },
    );

    const seen = { text: false, thinking: false, tool: false };
    const liveTexts: string[] = [];
    const deadline = Date.now() + 120_000;
    let outcome = await conversation.recoverTurn(requestId);
    while (outcome?.state === 'running' && Date.now() < deadline) {
      await conversation.refresh({ reconnect: false });
      const view = await conversation.pollLive();
      const hasFinal = view.durable.rows.some((row) => row.kind === 'agent' && row.text.includes('Final answer'));
      if (!hasFinal) {
        seen.text ||= view.drafts.some((draft) => draft.kind === 'agent' && draft.attemptId === receipt.attempt_id);
        seen.thinking ||= view.drafts.some((draft) => draft.kind === 'reasoning'
          && draft.attemptId === receipt.attempt_id && draft.text.includes('Planning the inspection.'));
        seen.tool ||= view.runningTools.some((tool) => tool.attemptId === receipt.attempt_id);
      }
      liveTexts.push(...view.drafts.map((draft) => draft.text), ...view.runningTools.map((tool) => tool.summary));
      await delay(120);
      outcome = await conversation.recoverTurn(requestId);
    }
    assert.equal(outcome?.state, 'completed');
    assert.equal(outcome?.task_id, receipt.task_id);
    assert.equal(seen.text, true, 'the same stdio link renders text before durable settlement');
    assert.equal(seen.thinking, true, 'the same stdio link renders thinking without an opt-in');
    assert.equal(seen.tool, true, 'the same stdio link renders a tool before durable settlement');
    t.diagnostic('4) early receipt, idempotent replay, live thinking, draft and tool on the same stdio link');

    await conversation.refresh();
    const settledView = await conversation.read();
    const agents = settledView.durable.rows.filter((r) => r.kind === 'agent').map((r) => (r as any).text as string);
    assert.equal(agents.filter((text) => text.includes('Final answer')).length, 1, 'exactly one durable final');
    const tools = settledView.durable.rows.filter((r) => r.kind === 'tool') as any[];
    assert.equal(tools.filter((r) => r.status === 'completed').length, 1, 'exactly one durable tool result');
    assert.equal(countUserText(join(enabled.state, 'sessions', NATIVE + '.jsonl'), 'E2E_BUSY'), 0, 'busy submit did not write');
    t.diagnostic('5) settlement: one final, one tool result, no busy double-write');

    // ---- authorized get_detail verified; forged/unauthorized refused
    const toolRow = tools.find((r) => r.hasDetail);
    assert.ok(toolRow, 'tool row has a detail reference');
    const detail = await conversation.expandDetail(toolRow.cursor);
    assert.equal(detail.state, 'verified');
    const sha = createHash('sha256').update(detail.content).digest('hex');
    assert.equal(detail.state === 'verified' ? detail.sha256 : '', sha);
    await assert.rejects(
      enabled.replica.detail(coreSessionId, { id: 'sha256/' + sha, sha256: '0'.repeat(64) }),
      'a tampered digest must be refused by the reader',
    );
    await assert.rejects(
      enabled.transport.getDetail({ sessionId: coreSessionId, detailRef: 'sha256/' + '0'.repeat(64) }),
      'an unknown/unauthorized detail reference must be refused',
    );
    t.diagnostic('6) get_detail verified sha=' + sha.slice(0, 12) + '…; forged ref refused');

    // Private host context, credentials, and the absolute workspace path must
    // never surface in durable history, live frames, or tool detail.
    const visibleBlob = JSON.stringify({
      rows: settledView.durable.rows,
      detail: detail.state === 'verified' ? detail.content : '',
      live: liveTexts,
    });
    for (const secret of ['a'.repeat(64), 'b'.repeat(64), 'dsh2pi-e2e-key', enabled.workspace]) {
      assert.equal(visibleBlob.includes(secret), false,
        'credential/private path leaked into history/live/detail: ' + secret.slice(0, 10) + '…');
    }
    assert.equal(settledView.durable.rows.some((r) => r.kind === 'reasoning'), false,
      'transient thinking stays out of the default durable projection');
    t.diagnostic('6b) no credential or private path in history/live/detail; thinking was transient');

    // ---- reconnect after settlement: no duplicate final/tool
    const beforeReconnect = (await conversation.read()).durable;
    const report = await conversation.refresh();
    assert.equal(report.inserted, 0, 'reconnect inserts nothing new');
    const afterReconnect = (await conversation.read()).durable;
    assert.equal(afterReconnect.rows.filter((r) => r.kind === 'agent').length,
      beforeReconnect.rows.filter((r) => r.kind === 'agent').length);
    assert.equal(afterReconnect.rows.filter((r) => r.kind === 'tool').length,
      beforeReconnect.rows.filter((r) => r.kind === 'tool').length);
    t.diagnostic('7) reconnect: no duplicate final or tool result');

    // ---- lost receipt: same id once, new id executes again
    const fixedPrompt = 'E2E_FIXED ' + marker;
    const first = await conversation.submit(fixedPrompt, { requestId: 'fixed-1' });
    const replay = await conversation.submit(fixedPrompt, { requestId: 'fixed-1' });
    assert.equal(replay.task_id, first.task_id, 'same request id resolves the original task');
    const second = await conversation.submit(fixedPrompt, { requestId: 'fixed-2' });
    assert.notEqual(second.task_id, first.task_id, 'a new request id executes again');
    await conversation.refresh();
    const fixedCount = countUserText(join(enabled.state, 'sessions', NATIVE + '.jsonl'), fixedPrompt);
    assert.equal(fixedCount, 2, 'same id wrote once; new id wrote once (2 total)');
    t.diagnostic('8) lost receipt: replay stable, new id ran again, native user rows=' + fixedCount);

    // ---- durability across separate adapter + gateway restarts (no re-run)
    const nativeFile = join(enabled.state, 'sessions', NATIVE + '.jsonl');
    const executedBeforeRestart = countUserText(nativeFile, runPrompt);
    assert.equal(executedBeforeRestart, 1, 'the native tool turn ran once');
    const settings = new RemoteUiSettingsController(resolveConfig({}), new MemoryRemoteUiSettingsStore());
    const sidebar = await openSidebar(enabled.requester, settings);
    const lostRequestId = randomUUID();
    const lostPrompt = 'e2e Pi sidebar lost reply ' + lostRequestId;
    const lost = await sidebar.ui.action({
      type: 'submit', sessionId: sidebar.sessionId, submissionScope: sidebar.scope,
      requestId: lostRequestId, prompt: lostPrompt,
    }) as Record_;
    // Drop the admission reply and wait for settlement without replaying the submit.
    assert.equal(lost.turnState, 'running', JSON.stringify(lost));
    const lostDeadline = Date.now() + 30_000;
    let lostOutcome = await conversation.recoverTurn(lostRequestId);
    while (lostOutcome?.state === 'running' && Date.now() < lostDeadline) {
      await delay(120);
      lostOutcome = await conversation.recoverTurn(lostRequestId);
    }
    assert.equal(lostOutcome?.state, 'completed');
    assert.equal(lostOutcome?.task_id, lost.taskId);
    assert.equal(countUserText(nativeFile, lostPrompt), 1);
    const originalProc = execFileSync('ps', ['--ppid', String(enabled.adapter?.pid), '-o', 'pid=,args='],
      { encoding: 'utf8' }).trim();
    // Pi may replace its argv display with its process title after startup.
    assert.match(originalProc, /^\d+\s+(?:pi$|.*--mode rpc)/m);
    t.diagnostic('bridge PID=' + enabled.transport.pid + ' Gateway PID=' + enabled.gatewayPids.join(',')
      + ' Pi process=' + originalProc);
    const providerCallsBefore = mock.requests();
    const finalAgents = afterReconnect.rows.filter((r) => r.kind === 'agent' && (r as any).text.includes('Final answer')).length;
    const finalTools = afterReconnect.rows.filter((r) => r.kind === 'tool' && (r as any).status === 'completed').length;
    await stopChild(enabled.adapter);
    // Restart the adapter at the same address/state.
    const workspaces = [{ id: WS, title: 'E2E workspace', path: enabled.workspace,
      read_peers: [enabled.identity], continue_peers: [enabled.identity], create_peers: [enabled.identity] }];
    const restartedAdapter = spawn('node', [
      '--import', cache.piPackage, cache.adapterCli, 'serve', '--address', enabled.adapterAddress, '--token-file', join(enabled.state, 'token'),
      '--instance-id', 'pi-e2e', '--data-dir', join(enabled.state, 'pdata'), '--agent-dir', join(enabled.state, 'agent'),
      '--session-dir', join(enabled.state, 'sessions'), '--workspaces-json', JSON.stringify(workspaces),
      '--pi-cli', cache.piCli, '--pi-package', cache.piPackage, '--provider', PROVIDER, '--model', MODEL, '--tools', 'bash',
    ], { cwd: cache.directory, env: { ...process.env, ...isolatedEnv(enabled.state) }, stdio: ['ignore', 'ignore', 'inherit'] });
    enabled.adapter = restartedAdapter;
    assert.ok(await waitTcp(enabled.adapterAddress, 120000), 'restarted adapter reachable');
    // Restart the Gateway with the same state/database.
    await enabled.transport.close();
    const restarted = new GatewayTransport({
      gatewayCommand: cache.bridge,
      gatewayArgs: [cache.fixture, enabled.gatewayJson, enabled.requesterJson],
      env: { ROVEWIRE_PI_HOST: enabled.piHostFile, ROVEWIRE_PI_HOST_GRANTS: 'enabled' },
      identity: enabled.identity, hostSessions: true,
      onDiagnostic: (line) => { if (/^Owned Gateway pid=\d+$/.test(line)) t.diagnostic('restarted ' + line); },
      requestTimeoutMs: 120000, connectTimeoutMs: 60000, shutdownTimeoutMs: 8000,
    });
    t.after(() => restarted.close());
    await restarted.connect();
    const reopened = await openSidebar(new HostSessionRequester(restarted,
      new SessionReplica({ store: new MemoryReplicaStore(), transport: restarted })), settings);
    assert.equal(reopened.scope, sidebar.scope);
    assert.equal(reopened.sessionId, sidebar.sessionId);
    const restored = await reopened.ui.action({
      type: 'recoverTurn', sessionId: reopened.sessionId, submissionScope: reopened.scope, requestId: lostRequestId,
    }) as Record_;
    assert.equal(restored.status, 'ok', JSON.stringify(restored));
    assert.equal(restored.turnState, 'completed');
    assert.equal(restored.settled, true);
    assert.equal(countUserText(nativeFile, runPrompt), executedBeforeRestart);
    assert.equal(countUserText(nativeFile, lostPrompt), 1, 'lost-reply turn executed exactly once after restart');
    const snapshot = await restarted.getSessionSnapshot({ sessionId: coreSessionId, afterCursor: 0, maxEntries: 256 });
    const snapAgents = snapshot.log.filter((e) => e.event_kind === 'agent_output' && (e.payload as any).text?.includes('Final answer')).length;
    const snapTools = snapshot.log.filter((e) => e.event_kind === 'tool_call').length;
    assert.equal(snapAgents, finalAgents, 'durable final reconciled after restart');
    assert.equal(snapTools >= finalTools, true, 'durable tool result reconciled after restart');
    assert.equal(mock.requests(), providerCallsBefore, 'restart reconciliation made no new provider calls');
    await restarted.close();
    t.diagnostic('9) restarted adapter PID=' + restartedAdapter.pid + ' native session=' + NATIVE
      + ' receipt=' + restored.turnState + ' lost-reply executions=' + countUserText(nativeFile, lostPrompt)
      + ' provider requests before/after=' + providerCallsBefore + '/' + mock.requests());

    await enabled.transport.close();

    // ============================================================ continue-only
    const cont = await openStacks('continue-only');
    const contDesc = await cont.requester.describe();
    const contRef = contDesc.hosts[0]!.hostRef;
    const contCatalog = await cont.requester.catalog();
    assert.equal(contCatalog.status.kind, 'ready');
    assert.ok(contCatalog.groups.length > 0, 'continue-only catalog is not empty');
    const contOpen = await cont.requester.open({ hostRef: contRef, nativeSessionId: NATIVE, mode: 'continue', workspaceId: WS });
    assert.equal(contOpen.status.kind, 'ready');
    const contConv = contOpen.conversation!;
    await contConv.submit('E2E_CONT_ONE first message');
    await contConv.submit('E2E_CONT_TWO second message');
    const contNative = join(cont.state, 'sessions', NATIVE + '.jsonl');
    assert.equal(countUserText(contNative, 'E2E_CONT_ONE'), 1);
    assert.equal(countUserText(contNative, 'E2E_CONT_TWO'), 1);
    const created = await cont.requester.create({ hostRef: contRef, workspaceId: WS, profileJson: '{}' });
    assert.ok(['grant_denied', 'unsupported_operation'].includes(created.status.kind),
      'create refused with a typed status: ' + created.status.kind);
    t.diagnostic('10) continue-only: two messages on one native session; create=' + created.status.kind);
    await cont.transport.close();

    // =============================================================== disabled
    const disabled = await openStacks('disabled');
    assert.equal(await disabled.requester.capabilityNegotiated(), false, 'disabled gateway does not offer host_session_v1');
    const disabledDescribe = await disabled.requester.describe();
    assert.equal(disabledDescribe.status.kind, 'unavailable');
    let hostOpError: unknown;
    try { await disabled.transport.hostDescribe(); } catch (error) { hostOpError = error; }
    assert.ok(hostOpError instanceof Error && (hostOpError as any).code === 'unsupported_capability',
      'disabled host operation answers unsupported_capability');
    const callsBeforeDisabled = mock.requests();
    await assert.rejects(disabled.transport.hostCatalog(), (e: any) => e.code === 'unsupported_capability');
    assert.equal(mock.requests(), callsBeforeDisabled, 'disabled mode makes zero provider calls');
    t.diagnostic('11) disabled: capability absent, host ops unsupported, zero provider calls');
    await disabled.transport.close();

    t.diagnostic('ALL ACCEPTANCE CHECKS PASSED');
  } finally {
    for (const stack of stacks) {
      await stopChild(stack.adapter);
      try { await stack.transport.close(); } catch { /* already closed */ }
    }
    await mock.close();
  }
});

test('remote Pi input: slash and references run through the real stack', { skip, timeout: 180_000 }, async (t) => {
  assert.ok(source, 'build the adapter and install Pi in PI_ROVEWIRE_DIR before running');
  assert.ok(existsSync(bridge) && existsSync(fixture), 'build the Gateway bridge and fixture before running');
  const cache = ensureCache(source, t);
  const mock = await startMock();
  t.after(() => mock.close());
  const enabled = await createStackOptions({ mockBaseUrl: mock.baseUrl, cache, marker: 'composer target' }, 'enabled');
  t.after(async () => {
    try { await enabled.transport.close(); } finally { await stopChild(enabled.adapter); }
  });
  const workspace = join(enabled.state, 'workspace');
  const fileMarker = 'FILE-CONTEXT-' + randomUUID();
  const sessionMarker = 'SESSION-CONTEXT-' + randomUUID();
  writeFileSync(join(workspace, 'reference with spaces.txt'), fileMarker);
  seedSession(join(enabled.state, 'sessions'), workspace, 'native-reference', sessionMarker);

  const inputUi = new HostSessionRequesterUi(
    enabled.requester, new RemoteUiSettingsController(resolveConfig({}), new MemoryRemoteUiSettingsStore()),
  );
  const state = await inputUi.state() as Record_;
  const sessionId = state.sessions.find((session: Record_) => session.sessionId.endsWith('::' + NATIVE))?.sessionId;
  assert.ok(sessionId);
  const opened = await inputUi.action({ type: 'open', sessionId }) as Record_;
  assert.equal(opened.status, 'ok', JSON.stringify(opened));
  const scope = opened.submissionScope;
  const query = async (kind: string, query: string): Promise<Record_[]> => {
    const result = await inputUi.action({ type: 'inputCandidates', sessionId, kind, query }) as Record_;
    assert.equal(result.status, 'ok');
    return result.candidates;
  };
  // The host UI admits a turn immediately and reports it as running; poll the
  // durable receipt until the turn settles before reading its view.
  const send = async (prompt: string, requestId = randomUUID()): Promise<Record_> => {
    let result = await inputUi.action({
      type: 'submit', sessionId, requestId, submissionScope: scope, prompt,
    }) as Record_;
    const deadline = Date.now() + 90_000;
    while (result.turnState === 'running' && Date.now() < deadline) {
      await delay(120);
      result = await inputUi.action({
        type: 'recoverTurn', sessionId, requestId, submissionScope: scope,
      }) as Record_;
    }
    return result;
  };
  const command = (await query('command', 'remote-ch'))[0];
  assert.equal(command?.id, 'remote-check');
  assert.deepEqual(await query('command', 'unknown-command'), []);
  const beforeCommand = mock.requests();
  const commandRequest = randomUUID();
  const commandPrompt = '/' + command!.id + ' argument with spaces';
  const commandResult = await send(commandPrompt, commandRequest);
  assert.equal(commandResult.turnState, 'completed', JSON.stringify(commandResult));
  assert.match(JSON.stringify(commandResult.view), /PI-COMMAND-OUTPUT argument with spaces/);
  assert.equal((await send(commandPrompt, commandRequest)).turnState, 'completed');
  assert.equal(mock.requests(), beforeCommand, 'Pi handled the command without a model call');

  const file = (await query('file', 'reference with'))[0];
  const reference = (await query('session', 'native-reference'))[0];
  assert.equal(file?.id, 'reference with spaces.txt');
  assert.equal(reference?.id, 'native-reference');
  assert.deepEqual(await query('session', NATIVE), []);
  const referenceToken = (kind: string, id: string) => '[rovewire-ref:' + kind + ':' + encodeURIComponent(id) + ']';
  const referenceResult = await send('Use ' + referenceToken('file', file!.id) + ' and ' + referenceToken('session', reference!.id));
  assert.equal(referenceResult.turnState, 'completed', JSON.stringify(referenceResult));
  assert.ok(mock.lastUser().includes(fileMarker), 'the Pi provider received the selected file content');
  assert.ok(mock.lastUser().includes(sessionMarker), 'the Pi provider received the selected session text');
  assert.match(JSON.stringify(referenceResult.view), /@reference with spaces\.txt/);
  assert.doesNotMatch(JSON.stringify(referenceResult.view), /\[rovewire-ref:/);
  t.diagnostic('remote input: Pi command directory, handled result and replay, file and session snapshots reached Pi');
});

// Collect only correlated successes. Each exercised operation also gets a pre-effect schema refusal.
function traceOperations(transport: GatewayTransport) {
  const exchange = transport.hostExchange.bind(transport);
  const seen = new Set<string>();
  transport.hostExchange = async (input, options) => {
    if (!seen.has(input.op)) {
      await assert.rejects(exchange({ ...input, request_id: randomUUID(), body: { ...input.body, invalid_field: true } }, options),
        { code: 'invalid_request' });
    }
    const reply = await exchange(input, options);
    assert.equal(reply.request_id, input.request_id);
    assert.equal(reply.op, input.op);
    assert.ok(reply.result && typeof reply.result === 'object' && !Array.isArray(reply.result));
    seen.add(input.op);
    return reply;
  };
  return (host: string, expected: number, manifest: string) => {
    const version = JSON.parse(readFileSync(manifest, 'utf8')).version;
    assert.equal(typeof version, 'string');
    console.log('R2 paths', host, version, [...seen].sort().join(','));
    assert.equal(seen.size, expected);
  };
}

test('R2 paired DSH requester to Pi through real Gateway', {
  skip: process.env.ROVEWIRE_R2_E2E !== '1', timeout: 180000,
}, async t => {
  assert.ok(source);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const agent = process.env.ROVEWIRE_R2_PI_DIST ?? join(source, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist');
  const cache = { directory: source, bridge: bridge + suffix, fixture: fixture + suffix,
    adapterCli: join(source, 'dist/cli.js'), piCli: join(agent, 'bundle/cli.js'), piPackage: join(agent, 'index.js') };
  const mock = await startMock();
  t.after(() => mock.close());
  const marker = 'r2-' + randomUUID();
  const stack = await createStackOptions({ cache, mockBaseUrl: mock.baseUrl, marker }, 'enabled', true);
  t.after(async () => {
    try { await stack.transport.close(); } finally { await stopChild(stack.adapter); }
  });
  const call = async (op: string, target: Record_, body: Record_, request_id: string = randomUUID()): Promise<Record_> => {
    const result = await stack.transport.hostExchange({ op, request_id, target, body });
    return result.result as Record_;
  };
  const waitForCompletion = async (requestId: string, taskId: string, deadline: number, target: Record_ = {}) => {
    assert.ok(taskId, 'expected a task receipt');
    do {
      const lookup = await call('request.lookup', target, { original_request_id: requestId });
      assert.equal(lookup.found, true);
      assert.equal(lookup.outcome.task_id, taskId);
      const state = lookup.outcome.state;
      if (state === 'completed') return;
      assert.ok(['accepted', 'queued', 'running'].includes(state), `unexpected task outcome: ${state}`);
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail(`task ${taskId} did not complete before the deadline`);
  };
  const coverage = traceOperations(stack.transport);
  const panel = new ExchangePanel(stack.transport,
    new RemoteUiSettingsController(resolveConfig({}), new MemoryRemoteUiSettingsStore()));
  const state = await panel.state();
  const sessionId = (state.sessions as Record_[])[0]!.sessionId;
  const initial = await panel.action({ type: 'open', sessionId, sessionRoute: state.sessionRoute }) as Record_;
  assert.equal(initial.view.revision, 2);
  assert.ok(JSON.stringify(initial.view.rows).includes(marker));
  const described = await call('host.describe', {}, {});
  const h = { host_ref: described.hosts[0].host_ref };
  const catalog = await call('catalog.list', h, {});
  assert.equal((await call('catalog.search', h, { query: 'absent-' + randomUUID() })).sessions.length, 0);
  const open = await call('session.bind', h, { mode: 'continue', native_handle: catalog.sessions[0].native_handle });
  const { session_id, binding_id } = open.binding;
  assert.equal(initial.submissionSessionId, session_id);
  assert.equal(initial.summary.sessionId, catalog.sessions[0].native_handle);
  const bound = { session_id, binding_id };
  const createTarget = { ...h, workspace_id: WS };
  await assert.rejects(call('session.create', createTarget, { profile: { preset: 'unknown' } }),
    { code: 'unsupported_semantics' });
  const createId = randomUUID();
  const profile = { tools: ['bash'], streaming: 'final_only', approval_policy: 'never' };
  const created = await call('session.create', createTarget, { profile }, createId);
  assert.notEqual(created.session.session_id, session_id);
  assert.deepEqual(await call('session.create', createTarget, { profile }, createId), created);
  const resumed = await call('session.resume', bound, {});
  assert.equal(resumed.session.session_id, session_id);
  const rename = randomUUID();
  const renamed = await call('session.rename', bound, { title: 'Portal' }, rename);
  assert.equal(renamed.session.title, 'Portal');
  assert.deepEqual(await call('session.rename', bound, { title: 'Portal' }, rename), renamed);
  await assert.rejects(call('session.rename', bound, { title: 'Different' }, rename), { code: 'conflict' });
  const choices = await call('model.list', bound, {});
  assert.ok(choices.models.length);
  const chosen = await call('model.select', bound, { scope: 'session', model: choices.models[0] });
  assert.equal(chosen.session.model.model_id, choices.models[0].model_id);
  const snap = await call('sync.snapshot', bound, {});
  assert.ok(JSON.stringify(snap).includes(marker));
  assert.ok(JSON.stringify((await call('history.page', bound, { through: snap.snapshot_cursor })).records).includes(marker));
  const baseline = await call('live.baseline', bound, {});
  assert.ok(Array.isArray((await call('live.pull', bound, { epoch: baseline.epoch, after: baseline.revision })).frames));
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwqLgEAAJWAXtCQbGjAAAAAElFTkSuQmCC', 'base64');
  const sha256 = createHash('sha256').update(image).digest('hex');
  const { upload_id } = await call('resource.begin', bound, {
    media_type: 'image/png', bytes: String(image.length), kind: 'image', name: 'pixel.png', sha256,
  });
  for (let n = 0; n < 2; n++) {
    const write = await call('resource.write', bound, {
      upload_id, offset: '0', data: image.toString('base64'), chunk_sha256: sha256,
    });
    assert.equal(write.next_offset, String(image.length));
  }
  const { resource_id } = await call('resource.finish', bound, { upload_id });
  const read = await call('resource.read', bound, { resource_id, offset: '0', max_bytes: 256, expected_sha256: sha256 });
  assert.deepEqual(Buffer.from(read.data, 'base64'), image);
  const content = [{ id: 'p', type: 'text', text: 'R2_E2E' }, { id: 'i', type: 'image', resource_id }];
  const body = { client_message_id: 'echo', mode: 'start', content };
  await assert.rejects(call('message.submit', bound, { ...body, content: [...content, { id: 'q', type: 'text', text: 'tail' }] }),
    { code: 'unsupported_semantics' });
  assert.equal(mock.requests(), 0);
  const id = randomUUID();
  const receipt = await call('message.submit', bound, body, id);
  assert.ok(receipt.task_id);
  assert.deepEqual(await call('message.submit', bound, body, id), receipt);
  assert.equal((await call('request.lookup', {}, { original_request_id: id })).found, true);
  const deadline = Date.now() + 60000;
  let events: Record_[] = [];
  do {
    await delay(300);
    const page = await call('sync.pull', bound, { view_id: snap.view_id, after: events.at(-1)?.cursor ?? snap.snapshot_cursor });
    for (const event of page.events) {
      assert.equal(BigInt(event.cursor), BigInt(events.at(-1)?.cursor ?? snap.snapshot_cursor) + 1n);
      events.push(event);
    }
  } while (Date.now() < deadline && !events.some(e => e.payload.role === 'assistant'));
  assert.ok(events.some(e => e.payload.role === 'assistant'));
  assert.equal(mock.requests(), 1);
  const rendered = await panel.action({ type: 'sync', sessionId }) as Record_;
  assert.equal(rendered.view.rows.filter((row: Record_) => row.kind === 'user' && row.text.includes('R2_E2E')).length, 1);
  assert.ok(rendered.view.rows.some((row: Record_) => row.kind === 'agent' && row.text === 'ok'));
  const native = readFileSync(join(stack.state, 'sessions', NATIVE + '.jsonl'), 'utf8');
  assert.ok(native.includes(image.toString('base64')));
  const cursor = events.at(-1)!.cursor;
  assert.equal((await call('sync.ack', bound, { view_id: snap.view_id, cursor })).acknowledged, cursor);
  // The assistant row can be visible before Pi releases the active attempt.
  await waitForCompletion(id, receipt.task_id, deadline);
  await assert.rejects(call('context.compact', bound, { expected_range: {} }), { code: 'unsupported_semantics' });
  assert.equal(mock.requests(), 1);
  const compactId = randomUUID();
  const instructions = { instructions: 'Focus on R2_COMPACT_FOCUS' };
  const compacted = await call('context.compact', bound, instructions, compactId);
  assert.equal(compacted.receipt.state, 'completed');
  assert.equal(compacted.receipt.entity_id, compacted.compaction.id);
  assert.equal(compacted.compaction.summary_availability, 'restricted');
  assert.deepEqual(await call('context.compact', bound, instructions, compactId), compacted);
  await assert.rejects(call('context.compact', bound, {}, compactId), { code: 'conflict' });
  const page = await call('sync.pull', bound, { view_id: snap.view_id, after: cursor });
  const observed = page.events.filter((e: Record_) => e.payload.key === 'compaction');
  assert.equal(observed.length, 1);
  assert.equal(observed[0].payload.value.id, compacted.compaction.id);
  assert.equal(observed[0].payload.value.first_kept, compacted.compaction.first_kept);
  assert.equal(observed[0].payload.value.tokens_before, compacted.compaction.tokens_before);
  assert.equal(observed[0].payload.value.summary, undefined);
  assert.match(mock.lastUser(), /R2_COMPACT_FOCUS/);
  const stored = readFileSync(join(stack.state, 'sessions', NATIVE + '.jsonl'), 'utf8');
  assert.equal(stored.split('\n').filter(line => line && JSON.parse(line).type === 'compaction').length, 1);
  assert.ok(stored.includes(marker));
  const count = mock.requests();
  const commands = await call('input.candidates', bound, { kind: 'command', query: 'remote-check' });
  const command_id = commands.candidates[0].id;
  assert.equal(command_id, 'remote-check');
  await assert.rejects(call('command.invoke', bound, { command_id: 'missing-command', arguments: '' }),
    { code: 'unsupported_capability' });
  await assert.rejects(call('command.invoke', bound, { command_id, arguments: '[rovewire-ref:file:foo]' }),
    { code: 'unsupported_semantics' });
  await assert.rejects(call('message.submit', bound, { client_message_id: 'slash', mode: 'start',
    content: [{ id: 'a', type: 'text', text: '/remote-check literal' }] }), { code: 'unsupported_semantics' });
  const commandId = randomUUID();
  const invoke = () => panel.action({ type: 'command', sessionId, submissionScope: initial.submissionScope,
    requestId: commandId, commandId: command_id, arguments: 'argument with spaces' }) as Promise<Record_>;
  const accepted = await invoke();
  assert.ok(accepted.task_id);
  assert.deepEqual(await invoke(), accepted);
  await waitForCompletion(commandId, accepted.task_id, Date.now() + 30000);
  assert.equal(readFileSync(join(stack.state, 'command.log'), 'utf8'), '"argument with spaces"\n');
  assert.equal(mock.requests(), count);
  const stats = { namespace: 'rovewire.pi.stats', version: 1, action: 'read', value: {} };
  await assert.rejects(call('extension.invoke', bound, { ...stats, action: 'unknown' }), { code: 'unsupported_semantics' });
  const counters = await call('extension.invoke', bound, stats);
  assert.ok(Number(counters.value.user_messages) >= 2);
  const panelStats = { type: 'control', sessionId, submissionScope: initial.submissionScope,
    requestId: randomUUID(), operation: 'extension.invoke', input: stats };
  assert.ok(initial.features.includes('extension.invoke'));
  assert.deepEqual((await panel.action(panelStats) as Record_).value, counters.value);
  await assert.rejects(panel.action({ ...panelStats, operation: 'message.submit' }), { code: 'unsupported_capability' });
  await assert.rejects(panel.action({ ...panelStats, submissionScope: 'foreign' }), { code: 'invalid_request' });
  assert.doesNotMatch(JSON.stringify(counters), /sessionFile|jsonl/);
  const ask = randomUUID();
  const dialog = await call('command.invoke', bound, { command_id: 'ask-live', arguments: '' }, ask);
  for (const [kind, value] of [['confirm', false], ['select', '1'], ['input', 'name'], ['editor', 'edited']]) {
    const by = Date.now() + 8000;
    let item;
    do {
      await delay(60);
      item = (await call('state.read', bound, { keys: ['session.interactions'] })).pending[0];
    } while (!item && Date.now() < by);
    assert.equal(item?.kind, kind);
    const answer = { interaction_id: item.interaction_id, revision: item.revision, value };
    const key = randomUUID();
    if (kind === 'confirm') await assert.rejects(call('interaction.respond', bound, { ...answer, value: 'false' }),
      { code: 'invalid_request' });
    const delivered = await call('interaction.respond', bound, answer, key);
    assert.equal(delivered.receipt.state, 'accepted');
    assert.deepEqual(await call('interaction.respond', bound, answer, key), delivered);
    await assert.rejects(call('interaction.respond', bound, answer), { code: 'interaction_expired' });
  }
  await waitForCompletion(ask, dialog.task_id, Date.now() + 15000);
  assert.deepEqual(JSON.parse(readFileSync(join(stack.state, 'answers.log'), 'utf8')), [false, 'Green', 'name', 'edited']);
  assert.equal(mock.requests(), count);
  const holdId = randomUUID();
  const running = await call('message.submit', bound, { mode: 'start', client_message_id: 'held',
    content: [{ type: 'text', id: 'start', text: 'R2_HOLD' }] }, holdId);
  assert.ok(running.attempt_id);
  const heldUntil = Date.now() + 15000;
  while (mock.lastUser() !== 'R2_HOLD' && Date.now() < heldUntil) await delay(100);
  assert.equal(mock.lastUser(), 'R2_HOLD');
  const enqueue = (mode: string, attempt_id: string, request_id: string = randomUUID()) =>
    stack.transport.hostExchange({ op: 'message.submit', request_id, target: bound,
      if_match: { attempt_id }, body: { mode, client_message_id: mode, content: [{ type: 'text', id: 't', text: 'test-' + mode }] } });
  try {
    await assert.rejects(enqueue('steer', 'obsolete'), { code: 'stale_revision' });
    await assert.rejects(call('context.compact', bound, {}), { code: 'session_busy' });
    for (const mode of ['steer', 'follow_up']) {
      const key = randomUUID();
      const queued = await enqueue(mode, running.attempt_id, key);
      assert.equal((queued.result as Record_).state, 'queued');
      assert.deepEqual(await enqueue(mode, running.attempt_id, key), queued);
      assert.equal((await call('request.lookup', {}, { original_request_id: key })).outcome.mode, mode);
    }
  } finally { mock.release(); }
  const settleBy = Date.now() + 30000;
  while (Date.now() < settleBy && mock.lastUser() !== 'test-follow_up') await delay(150);
  assert.equal(mock.lastUser(), 'test-follow_up');
  const contentLog = readFileSync(join(stack.state, 'sessions', NATIVE + '.jsonl'), 'utf8');
  for (const mode of ['steer', 'follow_up']) assert.equal(contentLog.split('test-' + mode).length, 2);
  assert.ok(contentLog.indexOf('test-steer') < contentLog.indexOf('test-follow_up'));
  const cancelDeadline = Date.now() + 15000;
  await waitForCompletion(holdId, running.task_id, cancelDeadline, bound);
  assert.equal((await call('state.read', bound, { keys: ['session.state','session.interactions'] })).projections[0].value, 'idle');
  const submitted = await call('message.submit', bound, { mode: 'start', client_message_id: 'cancel-test',
    content: [{ type: 'text', id: 'text', text: 'R2_ABORT' }] });
  while (mock.lastUser() !== 'R2_ABORT' && Date.now() < cancelDeadline) await delay(100);
  assert.equal(mock.lastUser(), 'R2_ABORT');
  const cancel = randomUUID();
  const target = { attempt_id: submitted.attempt_id };
  const cancelled = await call('attempt.cancel', bound, target, cancel);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.evidence.attempt_id, submitted.attempt_id);
  assert.deepEqual(await call('attempt.cancel', bound, target, cancel), cancelled);
  coverage('pi', 28, join(agent, '../package.json'));
});

// Use the actual DSH stream controller with synthetic session storage and admission.
test('R2 paired DSH requester to DSH controller through real Gateway', {
  skip: !process.env.ROVEWIRE_TEST_DSH_CONTROLLER, timeout: 120000,
}, async t => {
  const base = process.env.ROVEWIRE_TEST_DSH_CONTROLLER!;
  const { WebController } = await import(pathToFileURL(join(base, 'web/controller.js')).href);
  const { HistoryController } = await import(pathToFileURL(join(base, 'history/controller.js')).href);
  const { EventEmitter } = await import('node:events');
  const plugin = await import('../src/dsh-host.js');
  const { Context } = await import(pathToFileURL(join(base, '../../../cordis/lib/index.js')).href);
  const state = mkdtempSync(join(TEMP_ROOT, 'r2-dsh-'));
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const identity = execFileSync(bridge + suffix, ['prepare', state, WS], { encoding: 'utf8' }).trim();
  const port = await freePortAsync();
  const tokenFile = join(state, 'dsh-token');
  writeFileSync(tokenFile, randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''), { mode: 0o600 });
  const workspace = { id: WS, path: 'private-path', sessionIds: ['demo'] };
  const bus = new EventEmitter();
  const session = { id: 'demo', seq: 1, header: { cwd: workspace.path } };
  const pending = (id: string) => ({ id, role: 'user', source: { kind: 'user', rpcId: 'private-rpc-' + id },
    content: [{ type: 'text', text: 'queued text' }] });
  const nextTurn: Record_[] = [pending('private-id')];
  const nextStep: Record_[] = [{ ...pending('internal'), source: { kind: 'internal' },
    content: [{ type: 'text', text: 'private-context' }] }];
  const mutations: string[] = [];
  const agent = { session, status: 'running', inbox: { nextTurn, nextStep,
    replace(id: string, item: Record_) { mutations.push('edit'); nextTurn[nextTurn.findIndex(i => i.id === id)] = item; },
    remove(id: string) {
      mutations.push('remove');
      const list = nextTurn.some(i => i.id === id) ? nextTurn : nextStep;
      list.splice(list.findIndex(i => i.id === id), 1);
    } },
    steer(item: Record_) { mutations.push('steer'); nextStep.push(item); } };
  const projections = { asOfSeq: 0, values: { title: 'Demo', tokenUsage: {
    uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } };
  const events = [{ type: 'user/message', data: { role: 'user', id: 'local', source: { kind: 'user', rpcId: 'local' },
    content: [{ type: 'text', text: 'Initial' }] }, seq: 0, time: 101, surfaceOp: 'append' }];
  const prompts: Record_[] = [];
  const dispose: (() => void)[] = [];
  const ctx: Record_ = {
    fiber: { effect(start: () => () => void) { dispose.push(start()); } },
    on(key: string, fn: () => void) { bus.on(key, fn); return () => bus.off(key, fn); },
    effect: (f: () => void) => f(), sessions: { list: () => [session] },
    logger: () => ({ warn() {} }),
    workspaceRegistry: { get: (key: string) => key === WS ? workspace : undefined, list: () => [workspace] },
    sessionProjections: { snapshot: () => projections, onEventChanged: (f: () => void) => ctx.on('proj', f) },
    sessionQuery: { observeSession: async () => ({ header: { id: 'demo', version: 4, createdAt: 100,
      cwd: workspace.path, isSeeded: false }, cursor: 0, inheritedEventCount: 0, events, projections, [Symbol.dispose]() {} }) }
  };
  const web = new WebController(ctx, new HistoryController(ctx), () => {});
  const { StateController } = await import(pathToFileURL(join(base, 'state/controller.js')).href);
  const { SessionCommandController } = await import(pathToFileURL(join(base, 'commands.js')).href);
  ctx.agents = new Map([['demo', agent]]);
  ctx.typertGateway = { getPendingRemoteEvents: () => [] };
  ctx.fileUploads = { retirePrompt() {} };
  const reader = new StateController(ctx, new HistoryController(ctx));
  const commands = new SessionCommandController(ctx, {}, workspace.path);
  const sibling = (name: string, file: string) => import(pathToFileURL(join(base, '../../..', name, 'lib/types', file)).href);
  const { WorkspaceCommands } = await sibling('dsh-api-workspace-controller', 'commands.js');
  const { JobController } = await sibling('dsh-api-job-controller', 'index.js');
  const { continuationProjectionDefinition } = await import(pathToFileURL(join(base, 'continuation.js')).href);
  const archived = new Set<string>();
  Object.assign(ctx.workspaceRegistry, { archivedSessionIds: archived,
    archiveSession: async (id: string, opts: object) => { assert.deepEqual(opts, {}); archived.add(id); },
    unarchiveSession: async (id: string) => { archived.delete(id); } });
  ctx.workspaceController = new WorkspaceCommands(ctx);
  const effects: string[] = [];
  const registry = { events: { subscribe: () => () => effects.push('unsubscribe') },
    list: () => [{ id: 'private-job', owner: 'demo', kind: 'task', status: 'running', startedAt: 10, detail: 'private-path' },
      { id: 'other-job', kind: 'task', status: 'running', startedAt: 10 }] };
  ctx.jobs = { ...registry,
    get: (job: string, owner: string) => assert.deepEqual([job, owner], ['private-job','demo']),
    kill: (job: string, owner: string, reason: string) => {
      assert.deepEqual([job, owner, reason], ['private-job','demo','cancelled by the user']);
      effects.push('kill');
      return 'requested';
    },
  };
  const jobsContext = { ctx, observeFlushMs: 10 };
  ctx.jobController = {
    list: JobController.prototype.list.bind(jobsContext),
    kill: JobController.prototype.kill.bind(jobsContext),
  };
  const children: Record_[] = [];
  ctx.subagents = {
    startActivation: async (input: Record_) => {
      assert.equal(input.parent, agent);
      assert.equal(input.provider, 'spawn');
      assert.equal(input.delivery, 'parent');
      children.push({ kind: 'child', mode: 'continuable', id: 'private-child', parentId: 'demo', depth: 1, activity: 'running' });
      return { childId: 'private-child', name: 'child', result: Promise.resolve({}) };
    },
    listDescendants: async () => [...children, { kind: 'diagnostic', id: 'hidden' }],
    prompt: async (input: Record_) => {
      assert.equal(input.childSessionId, 'private-child');
      assert.equal(input.content[0].text, 'child task');
      effects.push('sent'); return { messageId: 'private-message' };
    },
    interruptByUser: (child: string) => { assert.equal(child, 'private-child'); effects.push('interrupt'); return { accepted: true }; }
  };
  const append = (type: string, data: object) => {
    const e = { seq: events.length, type, data };
    (events as Record_[]).push(e); session.seq++; return e;
  };
  Object.assign(session, { append, snapshotEvents: (offset: number) => events.slice(offset), inheritedEventCount: 0 });
  const continuation = () => events.reduce<Record_>(continuationProjectionDefinition.apply, continuationProjectionDefinition.init());
  const retried: Record_[] = [];
  Object.assign(agent, { runMaintenance: (f: () => unknown) => f(), followup: (message: Record_) => retried.push(message) });
  ctx.sessionProjections.register = () => ({ stateOf: continuation });
  const retryController = new SessionCommandController(ctx, { resolveAgent: async () => ({ agent }) }, workspace.path);
  await retryController.initialize();
  const forks: Record_[] = [];
  ctx.sessionController = {
    list: async () => ({ items: workspace.sessionIds.map(sessionId => ({ sessionId, cwd: workspace.path, projections })) }),
    modelCatalog: async () => ({ routableProviders: ['provider'], groups: [
      { id: 'provider', models: [{ id: 'm', name: 'Demo', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }
    ], failures: [{ id: 'disabled', message: 'private-path' }] }),
    rename: async ({ title }: Record_) => ({ title, seq: 1 }),
    fork: async (input: Record_) => {
      forks.push(input);
      const sessionId = 'demo-child-' + forks.length;
      workspace.sessionIds.push(sessionId);
      return { sessionId };
    },
    observeEvent: async function* () { yield { type: 'ready' }; },
    state: reader.state.bind(reader),
    wait: reader.wait.bind(reader),
    create: async ({ sessionId }: Record_) => { workspace.sessionIds.push(sessionId); return { sessionId }; },
    cancel: commands.cancel.bind(commands),
    updateQueue: commands.updateQueue.bind(commands),
    projections: async () => ({ kind: 'sequenced', asOfSeq: events.length - 1, values: { conversationContinuation: continuation().ending } }),
    prompt: async (input: Record_) => {
      if (!input.content.length) return retryController.prompt(input, { kind: 'retry', rpcId: input.requestId });
      prompts.push(input); return { accepted: true };
    },
    follow: web.follow.bind(web)
  };
  const cordis = new Context();
  for (const key of [...plugin.inject, 'agents', 'workspaceController', 'jobController', 'subagents']) {
    cordis.provide(key, ctx[key]);
  }
  const fiber = await cordis.plugin(plugin, { tokenFile, port });
  t.after(async () => { await fiber.dispose(); });
  const transport = new GatewayTransport({
    gatewayCommand: bridge + suffix,
    gatewayArgs: [fixture + suffix, join(state, 'gateway.json'), join(state, 'requester.json')],
    env: { ROVEWIRE_R2_BRIDGES: 'dsh', ROVEWIRE_R2_CONTROL_GRANTS: JSON.stringify([{ peer: identity,
      workspace: WS, host: 'dsh:local', operations: ['session.archive','session.clone','agent.list','agent.start',
        'agent.send','agent.interrupt','job.list','job.cancel','plan.update','interaction.respond','attempt.retry','attempt.cancel'] }]),
      ROVEWIRE_TEST_DSH_ADDRESS: '127.0.0.1:' + port },
    hostSessions: true, hostSessionR2: true, identity, requestTimeoutMs: 30000, connectTimeoutMs: 30000,
  });
  t.after(async () => {
    try { await transport.close(); } finally { for (const f of dispose) f(); }
  });
  const coverage = traceOperations(transport);
  async function call(op: string, target: Record_, body: Record_, request_id: string = randomUUID()) {
    const result = await transport.hostExchange({ op, request_id, target, body });
    assert.doesNotMatch(JSON.stringify(result), /private-path/);
    return result.result as Record_;
  }
  const described = await call('host.describe', {}, {});
  const host = { host_ref: described.hosts[0].host_ref };
  const catalog = await call('catalog.list', host, {});
  assert.equal((await call('catalog.search', host, { query: 'absent-' + randomUUID() })).sessions.length, 0);
  const made = await call('session.create', { ...host, workspace_id: WS }, { profile: {} });
  assert.ok(made.binding.session_id);
  assert.equal(prompts.length, 0);
  const open = await call('session.bind', host, { mode: 'continue', native_handle: catalog.sessions[0].native_handle });
  const { session_id, binding_id } = open.binding;
  const bound = { session_id, binding_id };
  assert.notEqual(open.binding.profile.profile_id, described.hosts[0].profile_id);
  assert.deepEqual(open.binding.profile.features.find((f: Record_) => f.name === 'interaction.respond').directions, ['respond']);
  await assert.rejects(transport.hostExchange({ op: 'state.read', target: bound, request_id: randomUUID(),
    body: { keys: ['session.interactions'] }, if_match: { profile_epoch: '1' } }), { code: 'stale_revision' });
  const snapshot = await call('sync.snapshot', bound, {});
  assert.equal(snapshot.records[0].payload.content[0].text, 'Initial');
  for (const op of ['history.revert','workspace.restore']) {
    assert.ok(!open.binding.profile.features.some((f: Record_) => f.name === op));
    await assert.rejects(call(op, bound, { anchor: { kind: 'message', ref: 'm', revision: '1', boundary: 'before' } }),
      { code: 'unsupported_capability' });
  }
  assert.equal(forks.length, 0);
  assert.equal((await call('history.page', bound, { through: snapshot.snapshot_cursor })).records.length, 1);
  assert.equal((await call('sync.ack', bound, { view_id: snapshot.view_id, cursor: snapshot.snapshot_cursor })).acknowledged,
    snapshot.snapshot_cursor);
  const wait = await call('state.wait', bound, { timeout_ms: 100 });
  assert.equal(wait.reason, 'timeout');
  const bytes = Buffer.from('DSH');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { upload_id } = await call('resource.begin', bound, { kind: 'file', bytes: '3', media_type: 'text/plain', sha256 });
  assert.equal((await call('resource.write', bound, { upload_id, offset: '0', data: bytes.toString('base64'),
    chunk_sha256: sha256 })).next_offset, '3');
  const { resource_id } = await call('resource.finish', bound, { upload_id });
  assert.equal((await call('resource.read', bound, { resource_id, offset: '0', max_bytes: 3 })).data, bytes.toString('base64'));
  const queued = await call('state.read', bound, { keys: ['session.queue'] });
  assert.doesNotMatch(JSON.stringify(queued), /private-|queue_proof/);
  assert.equal(queued.queue.length, 1);
  const item_id = queued.queue[0].queue_id;
  const update = async (action: string, entity_revision: string, request_id: string = randomUUID()) => {
    const body = { action, item_id, ...(action === 'edit' ? { content: [{ id: 'b', type: 'text', text: 'edited' }] } : {}) };
    return (await transport.hostExchange({ op: 'queue.update', request_id, target: bound, body,
      if_match: { entity_revision } })).result as Record_;
  };
  await assert.rejects(call('queue.update', bound, { action: 'remove', item_id }), { code: 'invalid_request' });
  await assert.rejects(update('clear', queued.queue_revision), { code: 'unsupported_semantics' });
  assert.deepEqual(mutations, []);
  const editId = randomUUID();
  const edited = await update('edit', queued.queue[0].revision, editId);
  assert.equal(edited.queue[0].content[0].text, 'edited');
  assert.deepEqual(await update('edit', queued.queue_revision, editId), edited);
  await assert.rejects(update('remove', queued.queue_revision), { code: 'stale_revision' });
  assert.deepEqual(mutations, ['edit']);
  const steered = await update('steer', edited.queue_revision);
  assert.equal(steered.queue[0].placement, 'next_step');
  await assert.rejects(update('steer', steered.queue_revision), { code: 'session_busy' });
  const removed = await update('remove', steered.queue_revision);
  assert.deepEqual(removed.queue, []);
  assert.deepEqual(mutations, ['edit', 'remove', 'steer', 'remove']);
  assert.equal(nextStep[0]!.id, 'internal');
  assert.equal(nextStep.length, 1);
  const message = snapshot.records[0].payload;
  const anchor = { kind: 'message', ref: message.message_id, revision: message.revision, boundary: 'through' };
  await assert.rejects(call('session.fork', bound, { anchor: { ...anchor, revision: '2' } }), { code: 'stale_revision' });
  assert.equal(forks.length, 0);
  const forkId = randomUUID();
  const forked = await call('session.fork', bound, { anchor }, forkId);
  assert.notEqual(forked.session.session_id, session_id);
  assert.equal(forked.session.branch.source_session_id, session_id);
  assert.deepEqual(await call('session.fork', bound, { anchor }, forkId), forked);
  assert.deepEqual(forks, [{ sessionId: 'demo', atSeq: 0, allowMigration: false }]);
  const renamed = await call('session.rename', bound, { title: 'Revised' });
  assert.equal(renamed.session.title, 'Revised');
  const choices = await call('model.list', bound, {});
  assert.equal(choices.models[0].efforts[0].id, 'high');
  await assert.rejects(call('model.select', bound, { model: choices.models[0], scope: 'session' }),
    { code: 'unsupported_capability' });
  const initial = await call('live.baseline', bound, {});
  let revision = 0;
  function emit(frame: Record_) {
    bus.emit('agent/assistant-stream', { agent, frame: { ...frame, attemptId: 'a', revision: ++revision } });
  }
  emit({ type: 'start', turn: 1, step: 1 });
  emit({ type: 'chunk', index: 0, time: 110, chunk: { type: 'block-start', index: 0, blockType: 'text' } });
  emit({ type: 'chunk', index: 1, time: 111, chunk: { type: 'text-delta', index: 0, text: 'A' } });
  const first = await call('live.pull', bound, { epoch: initial.epoch, after: initial.revision });
  assert.equal(first.frames.at(-1).payload.text, 'A');
  const reconnect = await call('live.baseline', bound, {});
  assert.notEqual(initial.epoch, reconnect.epoch);
  assert.equal(reconnect.active[0].blocks[0].text, 'A');
  await assert.rejects(call('live.pull', bound, { epoch: initial.epoch, after: first.next }), { code: 'stale_cursor' });
  emit({ type: 'end', index: 2, outcome: { kind: 'abandoned' } });
  const ended = await call('live.pull', bound, { epoch: reconnect.epoch, after: reconnect.revision });
  assert.equal(ended.frames[0].payload.state, 'abandoned');
  assert.equal((await call('sync.pull', bound, { view_id: snapshot.view_id, after: snapshot.snapshot_cursor })).events.length, 0);
  const request = randomUUID();
  for (let i = 0; i < 2; i++) {
    const answer = await call('message.submit', bound, {
      mode: 'queue', client_message_id: 'echo', content: [{ id: 'p', type: 'text', text: 'test' }],
    }, request);
    assert.equal(answer.state, 'queued');
  }
  assert.equal((await call('request.lookup', bound, { original_request_id: request })).found, true);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.content[0].text, 'test');
  const steer = randomUUID();
  for (let i = 0; i < 2; i++) {
    const answer = await call('message.submit', bound, {
      mode: 'steer', client_message_id: 'guide', content: [{ id: 's', type: 'text', text: 'guide' }],
    }, steer);
    assert.equal(answer.mode, 'steer');
  }
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1]!.mode, 'steer');
  for (const value of [true, false]) {
    const result = await call('session.archive', bound, { archived: value });
    assert.equal(result.session.archived, value);
    assert.equal(archived.has('demo'), value);
  }
  const jobs = await call('job.list', bound, {});
  assert.equal(jobs.jobs.length, 1);
  assert.doesNotMatch(JSON.stringify(jobs), /private-|other-job/);
  await assert.rejects(call('job.cancel', bound, { job_id: 'other-job' }), { code: 'not_found' });
  const cancelId = randomUUID();
  for (let i = 0; i < 2; i++) {
    assert.equal((await call('job.cancel', bound, { job_id: jobs.jobs[0].job_id }, cancelId)).outcome, 'requested');
  }
  assert.equal(effects.filter(s => s === 'kill').length, 1);
  const content = [{ id: 'text', type: 'text', text: 'child task' }];
  const started = await call('agent.start', bound, { profile: { label: 'verify' }, content });
  const agents = await call('agent.list', bound, {});
  const agent_id = started.agent.agent_id;
  assert.equal(agents.agents.length, 1);
  assert.equal(agents.agents[0].agent_id, agent_id);
  assert.doesNotMatch(JSON.stringify(agents), /private-|hidden/);
  await assert.rejects(call('agent.interrupt', bound, { agent_id: 'hidden' }), { code: 'not_found' });
  await call('agent.send', bound, { agent_id, content });
  await call('agent.interrupt', bound, { agent_id });
  assert.deepEqual(effects.slice(-2), ['sent','interrupt']);
  const controls = async () => (await call('state.read', bound, { keys: ['session.controls'] })).controls;
  const firstControl = await controls();
  const plan = { plan_id: firstControl.plan.plan_id, items: [{ text: 'verify', state: 'in_progress' }] };
  const change = { revision: firstControl.plan.revision, plan };
  const updated = await call('plan.update', bound, change);
  assert.deepEqual((await controls()).plan, updated.plan);
  await assert.rejects(call('plan.update', bound, change), { code: 'stale_revision' });
  await assert.rejects(call('session.clone', bound, { anchor: firstControl.head }), { code: 'stale_revision' });
  const cloned = await call('session.clone', bound, { anchor: (await controls()).head });
  assert.notEqual(cloned.session.session_id, session_id);
  assert.equal(forks[1]!.atSeq, events.length - 1);
  const pendingItems = async () => (await call('state.read', bound, { keys: ['session.interactions'] })).pending;
  assert.deepEqual(await pendingItems(), []);
  const ask = (name: string, input: Record_) => cordis.waterfall(name, input, () => Promise.resolve('local'));
  const approval = ask('approval/request', { agent, toolName: 'inspect', reason: 'test' });
  const live = (await pendingItems())[0];
  const answer = { interaction_id: live.interaction_id, revision: live.revision, decision: 'reject' };
  await assert.rejects(call('interaction.respond', bound, { ...answer, decision: 'always' }), { code: 'invalid_request' });
  await call('interaction.respond', bound, answer);
  assert.equal(await approval, 'rejected');
  await assert.rejects(call('interaction.respond', bound, answer), { code: 'interaction_expired' });
  const question = ask('user-questions/request', { agent, questions: [{ id: 'q', question: 'Pick',
    options: [{ label: 'first' }, { label: 'second' }] }] });
  const dialog = (await pendingItems())[0];
  await call('interaction.respond', bound, { interaction_id: dialog.interaction_id, revision: dialog.revision,
    answers: [{ id: 'q', selected_ids: ['1'] }] });
  assert.deepEqual(await question, { answers: [{ id: 'q', selected: ['second'] }] });
  agent.status = 'idle';
  append('assistant/attempt', {});
  append('turn/end', { reason: { kind: 'error', error: { code: 'SERVER' } } });
  const retry = { attempt_id: (await controls()).retry_attempt_id };
  await assert.rejects(call('attempt.retry', bound, { attempt_id: 'old' }), { code: 'stale_revision' });
  const attempt = randomUUID();
  for (let i = 0; i < 2; i++) assert.equal((await call('attempt.retry', bound, retry, attempt)).receipt.state, 'queued');
  assert.equal(retried.length, 1);
  assert.equal(retried[0]!.source.kind, 'retry');
  assert.deepEqual(retried[0]!.content, []);
  agent.status = 'running';
  let cancelled = 0;
  Object.assign(agent, { cancel: (reason: unknown, opts: unknown) => {
    assert.deepEqual(opts, { keepInbox: true });
    assert.deepEqual(reason, { kind: 'user' });
    cancelled++;
    append('turn/end', { turn: 7, reason: { kind: 'aborted', reason } });
  } });
  append('turn/start', { turn: 7 });
  const target = { attempt_id: (await controls()).active_attempt_id };
  await assert.rejects(call('attempt.cancel', bound, { attempt_id: 'old' }), { code: 'stale_revision' });
  assert.equal((await call('attempt.cancel', bound, target)).state, 'cancelled');
  await assert.rejects(call('attempt.cancel', bound, target), { code: 'stale_revision' });
  assert.equal(cancelled, 1);
  const read = await call('session.bind', host, { mode: 'read', native_handle: catalog.sessions[0].native_handle });
  const readerTarget = { session_id: read.binding.session_id, binding_id: read.binding.binding_id };
  assert.ok(!read.binding.profile.features.some((f: Record_) => f.name === 'interaction.respond'));
  await assert.rejects(call('state.read', readerTarget, { keys: ['session.interactions'] }), { code: 'grant_denied' });
  await assert.rejects(call('session.archive', readerTarget, { archived: true }), { code: 'grant_denied' });
  assert.equal(archived.size, 0);
  coverage('dsh', 35, join(base, '../../package.json'));
  append('turn/start', { turn: 8 });
  await assert.rejects(call('attempt.cancel', bound, { attempt_id: (await controls()).active_attempt_id }),
    { code: 'outcome_unknown' });
});
