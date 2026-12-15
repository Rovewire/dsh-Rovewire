import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = fileURLToPath(new URL('../../', import.meta.url));

async function attachmentBinding(sender: object, timeout: () => AbortSignal = () => new AbortController().signal) {
  const bundle = (await text('client.js')).replace(/\r\n/g, '\n');
  const source = bundle.slice(bundle.indexOf('    var ATTACHMENT_FILE_LIMIT'), bundle.indexOf('    /**\n     * Session binding adapter'));
  const binding = bundle.slice(bundle.indexOf('    function createBinding('), bundle.indexOf('    function useStoreValue'));
  const fileUpload = { upload() { throw Error('unexpected native upload'); }, uploadImage() {} };
  const ctx = { get: () => fileUpload };
  const rig = runInNewContext(source + binding + `
    installPiFileStaging(ctx);
    createBinding(ctx, { sessionId: 'pi' }, { kind: 'host' }, null, () => {}, sender, () => {});
  `, {
    ctx, sender, crypto: webcrypto, Blob, Uint8Array, atob, btoa, AbortController,
    AbortSignal: { timeout },
    createScope: () => ({ ctx }), setTimeout: () => 1, clearTimeout: () => {},
    createSnapshotStore: (value: unknown) => ({
      getSnapshot: () => value, set: (next: unknown) => { value = next; },
    }),
    MutableSessionEventSource: class { replace() {} },
    console,
    sessionBindingAdapter: { register: () => () => {} },
  });
  return { ...rig, fileUpload: fileUpload as unknown as {
    upload(sessionId: string, data: Blob, name: string): Promise<{ ok: boolean; value: { receiptId: string } }>;
  } };
}

test('composer stages native file receipts, retries the same chunk, and blocks later submissions', async () => {
  const calls: { offset: number; data: string }[] = [];
  const submitted: { prompt: string; refs: unknown[] }[] = [];
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const rig = await attachmentBinding({
    pending: () => [],
    async uploadChunk(_ref: unknown, offset: number, data: string) {
      calls.push({ offset, data });
      if (calls.length === 1) {
        await waiting;
        throw Object.assign(new Error('connection lost'), { code: 'disconnected' });
      }
      return { status: 'ok', nextOffset: offset + Buffer.from(data, 'base64').length };
    },
    async submit(prompt: string, _id: string, refs: unknown[]) {
      submitted.push({ prompt, refs });
      return { status: 'ok' };
    },
  });
  const staged = await rig.fileUpload.upload(rig.sessionId, new Blob(['file content']), 'note.txt');
  assert.equal(staged.ok, true);
  const first = rig.session.beginSubmission({});
  const sending = rig.session.prompt([{ type: 'file', receiptId: staged.value.receiptId }], 'queue', undefined, first.requestId);
  const later = rig.session.beginSubmission({});
  assert.equal((await rig.session.prompt([{ type: 'text', text: 'later' }], 'steer', undefined, later.requestId)).ok, false);
  assert.equal(submitted.length, 0);
  release();
  assert.equal((await sending).ok, true);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]?.refs.length, 1);
  assert.doesNotMatch(JSON.stringify(submitted), /file content|ZmlsZSBjb250ZW50/);
  rig.release();
});

test('an attachment deadline retires the failed turn and allows the next text prompt', async () => {
  const trigger = new AbortController();
  let submitCount = 0;
  let retired: string | undefined;
  const rig = await attachmentBinding({
    pending: () => [],
    uploadChunk(_ref: unknown, _offset: number, _data: string, signal: AbortSignal) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        trigger.abort();
      });
    },
    async submit() { submitCount++; return { status: 'ok' }; },
  }, () => trigger.signal);
  const first = rig.session.beginSubmission({ onRetire: (entry: { reason: string }) => { retired = entry.reason; } });
  const failure = await rig.session.prompt([{ type: 'image', data: 'aGVsbG8=', mediaType: 'image/png' }], 'queue', undefined, first.requestId);
  assert.equal(failure.ok, false);
  assert.match(failure.error.message, /超时/);
  assert.equal(retired, 'failed');
  assert.equal(submitCount, 0);
  const next = rig.session.beginSubmission({});
  assert.equal((await rig.session.prompt([{ type: 'text', text: 'next' }], 'queue', undefined, next.requestId)).ok, true);
  assert.equal(submitCount, 1);
  rig.release();
});

async function text(relative: string): Promise<string> {
  return await readFile(join(root, relative), 'utf8');
}

async function installBrowserBindings(sessions: object) {
  const bundle = await text('client.js');
  const start = bundle.indexOf('    function installSessionBindingAdapter(');
  const end = bundle.indexOf('    function registerPiInputSources(', start);
  assert.ok(start >= 0 && end > start);
  const install = runInNewContext('(' + bundle.slice(start, end).trim() + ')', {
    createSnapshotStore(value: unknown) {
      const listeners = new Set<() => void>();
      return {
        getSnapshot: () => value,
        subscribe(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        set(next: unknown) {
          value = next;
          listeners.forEach(listener => listener());
        },
      };
    },
  });
  return install({ sessions }) as { register(binding: { sessionId: string }): () => void };
}

test('only the active remote binding keeps the native conversation feed live', async () => {
  const id = 'rovewire-remote-test';
  const local = {
    getSnapshot: () => ({ referenceCount: 0, retainedFacets: {} as { conversation?: number } }),
    subscribe: (_listener: () => void) => () => {},
  };
  const sessions = {
    binding: (_id: string): unknown => undefined,
    scope() {}, sessionOf() {},
    retainInfo(_id: string) { assert.equal(this, sessions); return local; },
  };
  const adapter = await installBrowserBindings(sessions);
  const owner = { sessionId: id };
  const release = adapter.register(owner);
  const info = sessions.retainInfo(id);
  const follows = () => sessions.binding(id) === owner && (info.getSnapshot().retainedFacets?.conversation ?? 0) > 0;
  assert.ok(follows());
  assert.equal(info.getSnapshot().referenceCount, 1);
  assert.equal(sessions.retainInfo(id), info);
  assert.equal(sessions.retainInfo('local-session'), local);
  assert.throws(() => adapter.register({ sessionId: id }), /already registered/);

  const observed: boolean[] = [];
  const unsubscribe = info.subscribe(() => observed.push(follows()));
  release();
  assert.deepEqual(observed, [false]);
  assert.equal(info.getSnapshot().referenceCount, 0);
  assert.equal(sessions.retainInfo(id), local);

  const next = adapter.register({ sessionId: id });
  release();
  assert.notEqual(sessions.retainInfo(id), info);
  assert.equal(sessions.retainInfo(id).getSnapshot().retainedFacets?.conversation, 1);
  assert.equal(info.getSnapshot().referenceCount, 0);
  next();
  unsubscribe();
  assert.deepEqual(observed, [false]);
});

test('older session controllers keep their original binding and retention interfaces', async () => {
  const sessions = { binding() {}, scope() {}, sessionOf() {} };
  const adapter = await installBrowserBindings(sessions);
  const release = adapter.register({ sessionId: 'legacy' });
  assert.equal('retainInfo' in sessions, false);
  release();
  let released = false;
  const host = { registerRovewireLabBinding() { return () => { released = true; }; } };
  const native = await installBrowserBindings(host);
  native.register({ sessionId: 'native' })();
  assert.equal(released, true);
});

async function clickFooter(activePanelId: string | null, options: { bound?: boolean; hasSession?: boolean } = {}) {
  const { bound = false, hasSession = true } = options;
  const bundle = await text('client.js');
  const source = bundle.slice(bundle.indexOf('    function FooterEntry('), bundle.indexOf('    function SectionTabs('));
  const actions: string[] = [];
  let mounted = hasSession && activePanelId === null;
  const footer = runInNewContext(`(${source})`, {
    useStoreValue: () => ({ binding: bound ? {} : undefined }),
    h: (_tag: string, attributes: object) => attributes,
    tokenStyle: (style: object) => style,
    REMOTE_PANEL: 'rovewire.remote',
    TAB_KIND: 'rovewire',
    reactDom: {
      flushSync(update: () => void) {
        update();
        mounted = hasSession && activePanelId === null;
      },
    },
    ctxRef: {
      layout: {
        panelInfo: { getSnapshot: () => ({ activePanelId }) },
        selectPanel(id: string | null) {
          activePanelId = id;
          actions.push(`panel:${id ?? 'conversation'}`);
        },
      },
      sidebarRight: {
        mounted: { getSnapshot: () => mounted ? 'current-session' : undefined },
        openTab(kind: string) {
          assert.ok(mounted, 'the conversation must commit before opening a session tab');
          actions.push(`tab:${kind}`);
        },
      },
    },
  }) as (props: { wide: boolean }) => { onClick(): void };
  footer({ wide: true }).onClick();
  return actions;
}

test('Connect returns from a global panel before opening the session tab', async () => {
  assert.deepEqual(await clickFooter('plugins'), ['panel:conversation', 'tab:rovewire']);
});

test('remote session rows distinguish missing counts from zero and confirmed cursors', async () => {
  const bundle = await text('client.js');
  const source = bundle.slice(bundle.indexOf('    function SessionRow('), bundle.indexOf('    function NewSessionForm('));
  const render = runInNewContext('(' + source.trim() + ')', {
    useStoreValue: () => ({}),
    tokenStyle: (style: object) => style,
    h: (_tag: string, _props: object, ...children: unknown[]) => children.flat().filter(value => value != null),
  }) as (props: { session: object }) => string[];
  const row = (fields: object) => render({ session: { sessionId: 'pi', title: 'Example', ...fields } });
  assert.deepEqual(row({}), ['Example']);
  assert.deepEqual(row({ messageCount: null }), ['Example']);
  assert.deepEqual(row({ messageCount: 0 }), ['Example', '0 条']);
  assert.deepEqual(row({ messageCount: 2 }), ['Example', '2 条']);
  assert.deepEqual(row({ messageCount: 2, confirmedCursor: 0 }), ['Example', '#0']);
  assert.deepEqual(row({ confirmedCursor: '9007199254740993' }), ['Example', '#9007199254740993']);
});

test('Connect preserves the current conversation or returns to the bound remote panel', async () => {
  assert.deepEqual(await clickFooter(null), ['tab:rovewire']);
  assert.deepEqual(await clickFooter('plugins', { bound: true }), ['panel:rovewire.remote']);
});

test('Connect opens management without requiring a local workspace or session', async () => {
  assert.deepEqual(await clickFooter(null, { hasSession: false }), ['panel:rovewire.remote']);
  assert.deepEqual(await clickFooter('plugins', { hasSession: false }), ['panel:conversation', 'panel:rovewire.remote']);
  assert.deepEqual(await clickFooter('rovewire.remote', { hasSession: false }), []);
});

test('the local-lab bundle is the packaged bundle with only its module id changed', async () => {
  const packaged = await text('client.js');
  const lab = await text('scripts/local-lab/client.js');
  const packagedLines = packaged.split(/\r?\n/);
  const labLines = lab.split(/\r?\n/);
  const differing = packagedLines
    .map((line, index) => (line === labLines[index] ? undefined : index))
    .filter((index): index is number => index !== undefined);
  assert.deepEqual(differing, [1]);
  assert.equal(packagedLines[1], "  id: '@rovewire-labs/dsh-rovewire',");
  assert.equal(labLines[1], "  id: 'dsh-rovewire-local-lab',");
  assert.equal(packaged.endsWith('\n'), true);
  assert.equal(lab.endsWith('\n'), true);
});

test('the package publishes the browser bundle and stays on a 0.0.x version', async () => {
  const manifest = JSON.parse(await text('package.json')) as {
    version: string;
    files: string[];
    exports: Record<string, string>;
  };
  assert.match(manifest.version, /^0\.0\.\d+$/);
  assert.ok(manifest.files.includes('client.js'));
  assert.ok(manifest.files.includes('dist'));
  assert.equal(manifest.exports['./client'], './client.js');
});

test('the settings card states the replicaPath restart and the middle header stays minimal', async () => {
  const packaged = await text('client.js');
  assert.match(packaged, /修改保存后需重启 DSH 才会按新目录重新绑定运行中的 ReplicaStore/);
  assert.doesNotMatch(packaged, /远端会话 · 只读副本 · 游标/);
  assert.match(packaged, /'Remote'/);
});

test('the remote main panel keeps an embedded management column and releases local state on the layout snapshot', async () => {
  const packaged = await text('client.js');
  assert.match(packaged, /data-rovewire-management/);
  assert.match(packaged, /panelInfo.getSnapshot/);
  assert.match(packaged, /localSessionSelected/);
  assert.doesNotMatch(packaged, /rovewire-debug/);
});

test('an unconfigured Gateway shows setup instructions without polling or launch controls', async () => {
  const bundle = await text('client.js');
  const factory = bundle.slice(bundle.indexOf('    function createRemoteStore('), bundle.indexOf('    function isAccessFailure('));
  const panel = bundle.slice(bundle.indexOf('    function RemotePanel('), bundle.indexOf('    function RemotePermissionControl('));
  const requests: string[] = [];
  let gateway = 'unconfigured';
  const store = runInNewContext(factory + '\ncreateRemoteStore({})', {
    ROUTE: '/rovewire-connect', device: null, createDshMutationSender: () => ({}),
    action() { assert.fail('unexpected action'); },
    async fetch(path: string) {
      requests.push(path);
      return { ok: true, json: async () => ({ gateway, linked: gateway === 'ready', device: { id: 'worker' } }) };
    },
  });
  let intervals = 0;
  const render = runInNewContext(panel + '\nRemotePanel', {
    store: { refresh() {} },
    useStoreValue: store.getSnapshot, useState: (value: unknown) => [value],
    useEffect: (effect: () => void) => effect(),
    setInterval: () => ++intervals,
    tokenStyle: (style: unknown) => style,
    h: (tag: string, props: unknown, ...children: unknown[]) => ({ tag, props, children }),
    GatewayStoppedView: 'stopped',
  });
  assert.doesNotMatch(JSON.stringify(render()), /stopped|button/);
  await store.refresh();
  assert.equal(store.getSnapshot().gateway, 'unconfigured');
  const view = JSON.stringify(render());
  assert.match(view, /transport/);
  assert.match(view, /gateway/);
  assert.doesNotMatch(view, /stopped|button/);
  assert.equal(intervals, 0);
  gateway = 'stopped';
  await store.refresh();
  assert.equal(render().tag, 'stopped');
  assert.equal(intervals, 1);
  gateway = 'ready';
  await store.refresh();
  assert.equal(store.getSnapshot().device.id, 'worker');
  gateway = 'unconfigured';
  await store.checkStatus();
  assert.equal(store.getSnapshot().gateway, 'unconfigured');
  assert.equal(store.getSnapshot().device, null);
  assert.equal(store.getSnapshot().attach, 'none');
  assert.deepEqual(requests, ['/rovewire-connect/state', '/rovewire-connect/state',
    '/rovewire-connect/state', '/rovewire-connect/check-status']);
});

test('the stopped Gateway view keeps only the explanation and the two actions', async () => {
  const packaged = await text('client.js');
  assert.match(packaged, /data-gateway-stopped/);
  assert.match(packaged, /data-gateway-start/);
  assert.match(packaged, /data-gateway-check/);
  assert.match(packaged, /data-gateway-command/);
  assert.match(packaged, /浏览器无法启动本机进程/);
  // The stopped branch returns before any device/session toolbar renders.
  assert.match(packaged, /if \(snapshot\.gateway !== 'ready'\) return h\(GatewayStoppedView/);
});

test('follow loops are bounded and do not loop forever after a failure', async () => {
  const packaged = await text('client.js');
  assert.match(packaged, /var FOLLOW_LIMIT = 5;/);
  assert.match(packaged, /if \(followFailures\.host < FOLLOW_LIMIT\) hostWatch = setTimeout\(followHost, 1500\)/);
  assert.match(packaged, /if \(followFailures\.dsh < FOLLOW_LIMIT\) dshWatch = setTimeout\(followDsh, 1000\)/);
  assert.equal(packaged.split('setTimeout(followHost, 1500)').length - 1, 1, 'no unguarded host retry remains');
  assert.equal(packaged.split('setTimeout(followDsh, 1000)').length - 1, 1, 'no unguarded DSH retry remains');
});

test('Pi history projects real millisecond dates and closes imported turns after reload', async () => {
  const bundle = await text('client.js');
  const projector = bundle.slice(bundle.indexOf('function buildHostEntries('), bundle.indexOf('function projectHost('));
  const build = runInNewContext('(' + projector.trim() + ')', { sessionId: 'pi-remote', detailRefs: new Map() }) as (
    snapshot: object,
  ) => { event: { type: string; time: number; data: Record<string, unknown> } }[];
  const entries = build({
    running: false,
    rows: [
      { kind: 'user', text: 'hello', occurredAt: 1_797_000_000 },
      { kind: 'agent', text: '## A heading\n\n**strong**', occurredAt: 1_797_000_002 },
    ],
  }).map(({ event }) => event);
  assert.equal(entries.find((event) => event.type === 'user/message')?.time, 1_797_000_000_000);
  const answer = entries.find((event) => event.type === 'assistant/message');
  assert.equal(answer?.time, 1_797_000_002_000);
  assert.match(JSON.stringify(answer?.data), /## A heading/);
  assert.equal(entries.at(-1)?.type, 'turn/end');
  assert.equal(entries.at(-1)?.time, answer?.time);
});

test('Pi send renders a local echo before the receipt and replaces it with one durable row', async () => {
  const bundle = await text('client.js');
  const factory = bundle.slice(bundle.indexOf('function createBinding('), bundle.indexOf('function unsupported()'));
  let rendered: { event: { type: string } }[] = [];
  const create = runInNewContext('(' + factory.trim() + ')', {
    createScope: () => ({ ctx: {} }),
    createSnapshotStore: (initial: unknown) => {
      let value = initial;
      return { getSnapshot: () => value, set: (next: unknown) => { value = next; } };
    },
    MutableSessionEventSource: class {
      replace(entries: typeof rendered) { rendered = entries; }
    },
    sessionBindingAdapter: { register: () => () => {} },
    unsupported: () => { throw new Error('Unexpected unsupported action'); },
    crypto: { randomUUID: () => 'request-1' },
    setTimeout: () => 1,
    clearTimeout: () => {},
    ATTACHMENT_FILE_LIMIT: 8 * 1024 * 1024,
    ATTACHMENT_TOTAL_LIMIT: 16 * 1024 * 1024,
    ATTACHMENT_CHUNK: 16 * 1024,
    piFileStagers: new Map(),
  });
  const idle = { kind: 'host', confirmedCursor: 0, running: false, rows: [] };
  let resolve!: (receipt: object) => void;
  const receipt = new Promise<object>((done) => { resolve = done; });
  const binding = create({}, { sessionId: 'pi' }, idle, null, () => {}, {
    pending: () => [],
    submit: () => receipt,
  });
  const countUser = () => rendered.filter(({ event }) => event.type === 'user/message').length;
  const sending = binding.session.prompt([{ type: 'text', text: 'hello Pi' }]);
  assert.equal(countUser(), 1);
  assert.equal(binding.session.getSnapshot().running, true);
  resolve({ status: 'ok', settled: false, taskId: 'task-1' });
  await sending;
  binding.project({
    ...idle, confirmedCursor: 1, running: true,
    rows: [{ kind: 'user', taskId: 'task-1', text: 'hello Pi' }],
  });
  assert.equal(countUser(), 1);
  binding.release();
});

test('Pi sources select scoped commands and serialize real reference identities', async () => {
  const bundle = await text('client.js');
  const start = bundle.indexOf('    function registerPiInputSources(');
  const end = bundle.indexOf('    function createRemoteStore(', start);
  assert.ok(start >= 0 && end > start);
  const requests: unknown[] = [];
  const prompts: string[] = [];
  const binding = {
    isHostBinding: true, sessionId: 'remote', serverId: 'bound-pi',
    submit: async (prompt: string) => { prompts.push(prompt); },
  };
  const action = async (type: string, input: { kind: string }) => {
    requests.push({ type, ...input });
    return { status: 'ok', candidates: input.kind === 'file'
      ? [{ id: 'docs/a b%.txt', label: 'a b%.txt' }]
      : input.kind === 'session'
        ? [{ id: 'native-session', label: 'Other conversation' }]
        : [{ id: 'remote-check', label: 'remote-check' }] };
  };
  const register = runInNewContext(bundle.slice(start, end) + '\nregisterPiInputSources', { action });
  const sources: any[] = [];
  register({ registerSource: (source: unknown) => { sources.push(source); } }, () => binding);
  const signal = new AbortController().signal;
  const request = { query: 'remote', position: 'leading', signal };
  assert.equal((await sources[0].candidates({ sessionId: 'local' }, request)).length, 0);
  assert.equal(requests.length, 0);
  const session = { sessionId: 'remote' };
  const commands = await sources[0].candidates(session, request);
  const { claim } = sources[0].onPick({ session, candidate: commands[0] });
  assert.equal(claim.token, '/remote-check ');
  assert.equal((await claim.submit('two words')).kind, 'success');
  assert.deepEqual(prompts, ['/remote-check two words']);
  for (const [source, token] of [
    [sources[1], '[rovewire-ref:file:docs%2Fa%20b%25.txt]'],
    [sources[2], '[rovewire-ref:session:native-session]'],
  ]) {
    assert.equal(source.trigger, '@');
    const candidates = await source.candidates(session, request);
    const { insert } = source.onPick({ session, candidate: candidates[0] });
    assert.equal(await source.codec.serialize(insert.ref), token);
  }
  assert.equal(requests.length, 3);
});

for (const op of ['open', 'create'] as const) {
  test(`Gateway setup invalidates an in-flight ${op}, even if the same route returns`, async () => {
    const bundle = await text('client.js');
    const factory = bundle.slice(bundle.indexOf('    function createRemoteStore('), bundle.indexOf('    function isAccessFailure('));
    for (const route of ['r2/worker', undefined]) {
      const panels: (string | null)[] = [];
      const calls: string[] = [];
      let gateway = 'ready';
      let finish!: () => void;
      const held = new Promise<void>(resolve => { finish = resolve; });
      const ctx = {
        layout: { selectPanel: (id: string | null) => panels.push(id) },
        slots: { inject: () => () => {} },
      };
      const store = runInNewContext(factory + '\ncreateRemoteStore(ctx)', {
        ctx, ROUTE: '/rovewire-connect', REMOTE_PANEL: 'remote', device: null,
        createDshMutationSender: () => () => ({}), createBinding: () => ({ project() {}, release() {} }),
        async fetch() {
          const data = gateway === 'ready'
            ? { gateway, linked: true, sessionRoute: route, device: { id: 'worker' }, hostSessions: true }
            : { gateway };
          return { ok: true, json: async () => data };
        },
        async action(type: string, body: { sessionRoute?: string }) {
          calls.push(type);
          assert.equal(body.sessionRoute, route);
          const stale = calls.length === 1;
          if (stale) await held;
          return { status: 'ok', summary: { sessionId: stale ? 'old' : 'fresh' }, view: { kind: 'host' } };
        },
      });
      await store.refresh();
      const pending = op === 'open' ? store.open('old') : store.create({});
      gateway = 'unconfigured';
      if (op === 'open') await store.checkStatus();
      else await store.refresh();
      assert.equal(store.getSnapshot().sessionRoute, undefined);
      assert.equal(store.getSnapshot().creating, false);
      assert.equal(store.getSnapshot().activeSessionId, undefined);
      assert.equal(store.binding, null);
      await assert.rejects(store.submit('stale'), /Open a remote session/);
      if (route === undefined || op === 'create') {
        gateway = 'ready';
        await store.refresh();
      }
      finish();
      await assert.rejects(pending, /连接已变化/);
      assert.equal(store.getSnapshot().sessions.length, 0);
      assert.equal(store.getSnapshot().view, undefined);
      assert.equal(store.getSnapshot().error, '');
      assert.equal(store.binding, null);
      assert.equal(panels.includes('remote'), false);
      gateway = 'ready';
      await store.refresh();
      await store.open('fresh');
      assert.equal(store.getSnapshot().activeSessionId, 'fresh');
      assert.equal(panels.at(-1), 'remote');
      assert.deepEqual(calls, [op, 'open']);
    }
  });
}

test('a late catalog refresh cannot restore the previous Gateway after setup', async () => {
  const bundle = await text('client.js');
  const factory = bundle.slice(bundle.indexOf('    function createRemoteStore('), bundle.indexOf('    function isAccessFailure('));
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const store = runInNewContext(factory + '\ncreateRemoteStore({})', {
    ROUTE: '/rovewire-connect', device: null, createDshMutationSender: () => ({}),
    action() { assert.fail('setup must not dispatch actions'); },
    async fetch(path: string) {
      if (path.endsWith('/check-status')) return { ok: true, json: async () => ({ gateway: 'unconfigured' }) };
      await held;
      return { ok: true, json: async () => ({
        gateway: 'ready', linked: true, sessionRoute: 'old', sessions: [{ sessionId: 'old' }],
      }) };
    },
  });
  const stale = store.refresh();
  await store.checkStatus();
  finish();
  await stale;
  assert.equal(store.getSnapshot().gateway, 'unconfigured');
  assert.equal(store.getSnapshot().sessionRoute, undefined);
  assert.equal(store.getSnapshot().sessions.length, 0);
  await assert.rejects(store.open('old'), /Gateway/);
  await assert.rejects(store.create({}), /Gateway/);
});

async function selectionStore() {
  const bundle = await text('client.js');
  const factory = bundle.slice(bundle.indexOf('    function createRemoteStore('), bundle.indexOf('    function isAccessFailure('));
  const panels: Array<string | null> = [];
  const releases: string[] = [];
  const replies: Array<(result: object) => void> = [];
  const ctx = {
    layout: { selectPanel: (id: string | null) => panels.push(id) },
    slots: { inject: () => () => {} },
  };
  const store = runInNewContext(factory + '\ncreateRemoteStore(ctx)', {
    ctx, ROUTE: '/rovewire-connect', REMOTE_PANEL: 'remote', device: null,
    createDshMutationSender: () => () => ({}),
    createBinding: (_ctx: unknown, { sessionId }: { sessionId: string }) => ({
      project() {}, release() { releases.push(sessionId); }, submit() { return sessionId; },
    }),
    async fetch() {
      return { ok: true, json: async () => ({ gateway: 'ready', linked: true, hostSessions: true }) };
    },
    action: () => new Promise(resolve => replies.push(resolve)),
  });
  await store.refresh();
  function respond(index: number, body: object) {
    const deliver = replies[index];
    assert.ok(deliver, `Expected request ${index}`);
    deliver(body);
  }
  function finish(id: string, index = 0) {
    respond(index, { status: 'ok', summary: { sessionId: id }, view: { kind: 'host' } });
  }
  return { store, panels, releases, respond, finish };
}

for (const op of ['open', 'create'] as const) {
  test(`switching to a local draft cancels a pending remote ${op} before it can bind`, async () => {
    const { store, panels, finish } = await selectionStore();
    const late = op === 'open' ? store.open('old') : store.create({});
    store.localSessionSelected();
    finish('old');
    await assert.rejects(late, /selection changed/);
    assert.equal(store.binding, null);
    assert.equal(store.getSnapshot().activeSessionId, undefined);
    assert.equal(store.getSnapshot().creating, false);
    assert.equal(store.getSnapshot().error, '');
    assert.ok(!panels.includes('remote'));
  });
}

test('reopening the same session cannot let the first response replace its newer binding', async () => {
  const { store, panels, releases, finish } = await selectionStore();
  const first = store.open('same');
  const second = store.open('same');
  finish('same', 1);
  await second;
  const current = store.binding;
  finish('same');
  await assert.rejects(first, /selection changed/);
  assert.equal(store.binding, current);
  assert.deepEqual(releases, []);
  assert.deepEqual(panels, ['remote']);
});

test('a stale create failure does not overwrite the selected conversation or its error state', async () => {
  const { store, respond, finish } = await selectionStore();
  const pending = store.create({});
  const open = store.open('new');
  finish('new', 1);
  await open;
  assert.equal(store.getSnapshot().creating, false);
  respond(0, { status: 'error', message: 'late failure' });
  await assert.rejects(pending);
  assert.equal(store.getSnapshot().error, '');
  assert.equal(await store.submit('current'), 'new');
});

test('the panel title and permission target follow the displayed binding until a new open succeeds', async () => {
  const { store, respond, finish } = await selectionStore();
  const open = store.open('visible');
  finish('visible');
  await open;
  const permission = store.selectPermission('read');
  const next = store.open('next');
  assert.equal(store.getSnapshot().activeSessionId, 'visible');
  finish('next', 2);
  await next;
  respond(1, { status: 'ok', permission: { label: 'old' } });
  await permission;
  assert.equal(store.getSnapshot().permission?.label, undefined);
  assert.equal(store.getSnapshot().activeSessionId, 'next');
});

test('disposing the store leaves an outstanding open unable to install a panel', async () => {
  const { store, panels, finish } = await selectionStore();
  const pending = store.open('late');
  store.dispose();
  finish('late');
  await assert.rejects(pending, /selection changed/);
  assert.equal(store.binding, null);
  assert.deepEqual(panels, []);
});
