/**
 * Local-lab wiring for the real dsh2pi host stack.
 *
 * `owned-host`, `owned-continue-only`, and `owned-disabled` start the real Rust
 * Gateway fixture (native/owned-gateway) against a real pi-rovewire adapter and
 * an isolated real Pi. The adapter build and the Pi package are copied to a
 * native Linux path under /tmp because importing the Pi bundle straight off the
 * WSL /mnt/d drvfs takes ~90s, far over the Gateway RPC timeout.
 *
 * Every state directory is a temp dir under the lab state, the model provider is
 * a local mock, and no real Pi/DSH profile or credential is read.
 */
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const here = join(fileURLToPath(import.meta.url), '..');
const repo = join(here, '..', '..');
const adapterDir = join(repo, '..', 'pi-Rovewire');
const target = join(repo, '.test-dist', 'rust-gateway-target', 'debug');
const bridge = join(target, 'rovewire-gateway-bridge');
const fixture = join(target, 'rovewire-gateway-fixture');
const CACHE = '/tmp/dsh2pi-lab-cache';
const PROVIDER = 'dsh2pi-lab';
const MODEL = 'dsh2pi-lab-model';
const NATIVE = 'native-lab';

const OWNED_PI_MODES = new Set(['owned-host', 'owned-continue-only', 'owned-disabled']);

/** True when the requested lab mode needs the real Pi host stack helper. */
export function isOwnedPiMode(mode) {
  return OWNED_PI_MODES.has(mode);
}

/**
 * Cache stamp for the /tmp adapter copy: the Pi package version plus the adapter
 * dist build identity, so a rebuilt adapter is never served from the stale cache.
 */
export function adapterCacheStamp(adapterDir) {
  const piVersion = JSON.parse(
    readFileSync(join(adapterDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'), 'utf8'),
  ).version;
  const cli = statSync(join(adapterDir, 'dist', 'cli.js'));
  const host = readFileSync(join(adapterDir, 'dist', 'host.js'));
  const hostHash = createHash('sha256').update(host).digest('hex');
  return piVersion + ':' + cli.size + '-' + Math.round(cli.mtimeMs) + '-' + hostHash;
}

/**
 * Require the cached adapter to be the shipped build: pi-Rovewire already emits
 * string checkpoints (`native_checkpoint: encodeCheckpoint(`). A numeric
 * checkpoint build is refused instead of being silently rewritten.
 */
export function assertShippedAdapter(hostJsText) {
  if (!hostJsText.includes('native_checkpoint: encodeCheckpoint(')) {
    throw new Error(
      'cached adapter is not the shipped build: missing "native_checkpoint: encodeCheckpoint(" '
      + '(refusing to patch a numeric-checkpoint adapter)',
    );
  }
}

/** Copy the adapter build and Pi package to a native path for the lab. */
function ensureCache() {
  const marker = join(CACHE, 'marker');
  const stamp = adapterCacheStamp(adapterDir);
  if (!existsSync(marker) || readFileSync(marker, 'utf8') !== stamp) {
    cpSync(join(adapterDir, 'dist'), join(CACHE, 'adapter', 'dist'), { recursive: true });
    cpSync(join(adapterDir, 'package.json'), join(CACHE, 'adapter', 'package.json'));
    cpSync(join(adapterDir, 'node_modules'), join(CACHE, 'pirun', 'node_modules'), { recursive: true });
    writeFileSync(marker, stamp);
  }
  assertShippedAdapter(readFileSync(join(CACHE, 'adapter', 'dist', 'host.js'), 'utf8'));
  return {
    adapterCli: join(CACHE, 'adapter', 'dist', 'cli.js'),
    piCli: join(CACHE, 'pirun', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'),
    piPackage: join(CACHE, 'pirun', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js'),
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') { server.close(); reject(new Error('no port')); return; }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitTcp(address, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const [host, port] = address.split(':');
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const socket = connect({ host, port: Number(port) });
      const done = (value) => { socket.destroy(); resolve(value); };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      setTimeout(() => done(false), 500);
    });
    if (ok) return true;
    await delay(100);
  }
  return false;
}

/** Local OpenAI-compatible mock so the isolated Pi never reaches a real provider. */
function startMock() {
  const sockets = new Set();
  const sse = (payload) => 'data: ' + JSON.stringify(payload) + '\n\n';
  const chunk = (delta, finish = null) => ({
    id: 'chatcmpl-lab', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
    model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const textOf = (content) => (typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('') : '');
  const lastUser = (body) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]?.role === 'user') return textOf(messages[i].content);
    return '';
  };
  const hasTool = (body) => Array.isArray(body?.messages) && body.messages.some((m) => m?.role === 'tool');
  const server = createHttpServer(async (req, res) => {
    const path = req.url ?? '/';
    if (req.method === 'GET' && path.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] }));
      return;
    }
    let raw = '';
    await new Promise((resolve) => { req.on('data', (c) => { raw += c; }); req.on('end', () => resolve()); });
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.flushHeaders?.();
    const text = lastUser(body);
    const finish = () => { res.write(sse(chunk({}, 'stop'))); res.write('data: [DONE]\n\n'); res.end(); };
    if (text.includes('INSPECT') && !hasTool(body)) {
      res.write(sse(chunk({ role: 'assistant', content: 'Looking at the workspace… ' })));
      await delay(400);
      res.write(sse(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_lab_bash', type: 'function', function: { name: 'bash', arguments: '{"command":"echo lab-tool-ok"}' } }] })));
      res.write(sse(chunk({}, 'tool_calls'))); res.write('data: [DONE]\n\n'); res.end();
      return;
    }
    if (text.includes('INSPECT') && hasTool(body)) {
      await delay(500);
      res.write(sse(chunk({ role: 'assistant', content: 'Inspected the workspace: lab-tool-ok.' }))); finish(); return;
    }
    res.write(sse(chunk({ role: 'assistant', content: 'Lab reply: ' + (text || 'hello').slice(0, 80) }))); finish();
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') { reject(new Error('mock did not bind')); return; }
      resolve({
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
        close: async () => { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(() => r())); },
      });
    });
  });
}

function seedSession(sessionDir, workspace, id, marker) {
  const header = { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: workspace };
  const user = { type: 'message', id: 'entry-user', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: marker } };
  const assistant = { type: 'message', id: 'entry-assistant', parentId: 'entry-user', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'previous answer' }], stopReason: 'stop' } };
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, id + '.jsonl'),
    JSON.stringify(header) + '\n' + JSON.stringify(user) + '\n' + JSON.stringify(assistant) + '\n');
}

function writeModels(agentDir, baseUrl) {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      [PROVIDER]: {
        baseUrl, api: 'openai-completions', apiKey: 'lab-key',
        models: [{ id: MODEL, name: 'Lab Mock', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  }));
}

function isolatedEnv(state) {
  const at = (name) => join(state, name);
  return {
    PI_CODING_AGENT_DIR: at('agent'), PI_CODING_AGENT_SESSION_DIR: at('sessions'),
    HOME: at('home'), USERPROFILE: at('home'), XDG_CONFIG_HOME: at('home/.config'),
    XDG_DATA_HOME: at('home/.local/share'), XDG_STATE_HOME: at('home/.local/state'), XDG_CACHE_HOME: at('home/.cache'),
  };
}

/**
 * Start the real Pi host stack for one lab mode and return the endpoint
 * additions for the Rovewire plugin plus a cleanup function.
 */
export async function startOwnedPiHost(mode, directory) {
  // Loaded lazily so the pure cache helpers above can be imported (and tested)
  // without booting the gateway fixture stack.
  const { WORKSPACE_ID } = await import('./gateway.mjs');
  const cache = ensureCache();
  const state = join(directory, 'owned-pi');
  mkdirSync(state, { recursive: true });
  const identity = execFileSync(bridge, ['prepare', state, WORKSPACE_ID], { encoding: 'utf8' }).trim();
  const workspace = realpathSync(join(state, 'workspace'));
  const sessionDir = join(state, 'sessions');
  const agentDir = join(state, 'agent');
  const dataDir = join(state, 'pdata');
  const gwData = join(state, 'gwdata');
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(gwData, { recursive: true });
  writeFileSync(join(state, 'token'), 'b'.repeat(64));
  const marker = 'LAB-PI-MARKER-' + randomUUID().slice(0, 8);
  seedSession(sessionDir, workspace, NATIVE, marker);
  const mock = await startMock();
  writeModels(agentDir, mock.baseUrl);

  let adapter;
  let adapterAddress = '127.0.0.1:1';
  if (mode !== 'owned-disabled') {
    adapterAddress = '127.0.0.1:' + await freePort();
    const workspaces = [{ id: WORKSPACE_ID, title: 'Pi workspace', path: workspace,
      read_peers: [identity], continue_peers: [identity], create_peers: [identity] }];
    adapter = spawn('node', [
      cache.adapterCli, 'serve', '--address', adapterAddress, '--token-file', join(state, 'token'),
      '--instance-id', 'pi-lab', '--data-dir', dataDir, '--agent-dir', agentDir, '--session-dir', sessionDir,
      '--workspaces-json', JSON.stringify(workspaces), '--pi-cli', cache.piCli, '--pi-package', cache.piPackage,
      '--provider', PROVIDER, '--model', MODEL, '--tools', 'bash',
    ], { cwd: CACHE, env: { ...process.env, ...isolatedEnv(state) }, stdio: ['ignore', 'ignore', 'inherit'] });
    if (!(await waitTcp(adapterAddress, 15000))) throw new Error('Pi adapter did not become reachable');
  }

  const piHostFile = join(state, 'pi-host.json');
  writeFileSync(piHostFile, JSON.stringify({
    enabled: true, instance_id: 'pi-lab', mode: 'attach', address: adapterAddress,
    token_file: join(state, 'token'), data_dir: gwData, agent_dir: agentDir, session_dir: sessionDir,
  }));
  const env = mode === 'owned-disabled'
    ? {}
    : { ROVEWIRE_PI_HOST: piHostFile, ROVEWIRE_PI_HOST_GRANTS: mode === 'owned-continue-only' ? 'continue-only' : 'enabled' };

  return {
    marker,
    identity,
    endpoint: {
      gatewayMode: 'owned',
      gatewayCommand: bridge,
      gatewayArgs: [fixture, join(state, 'gateway.json'), join(state, 'requester.json')],
      identity,
      env,
    },
    async dispose() {
      if (adapter && adapter.exitCode === null && adapter.signalCode === null) {
        const exited = new Promise((resolve) => adapter.once('exit', () => resolve()));
        adapter.kill('SIGKILL');
        await exited;
      }
      await mock.close();
    },
  };
}
