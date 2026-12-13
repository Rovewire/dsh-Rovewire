/**
 * HTTP action bridge between the packaged browser module and the plugin.
 *
 * DSH's typed Remote gateway is generated from a Typert registry; this bundle
 * has no generated descriptors, so the panel uses the host web server the same
 * way the isolated lab does. The route is loopback-only, rejects foreign Host
 * and Origin headers, requires JSON, and bounds the request body.
 *
 * `/state` is a status read first: it reports the Gateway and Pi layers from
 * the read-only {@link GatewayStatusProvider} and never lets a status probe
 * spawn a Gateway. Full panel state is only attached once this process already
 * holds a live link.
 */
import type { RemoteUiBridge } from './remote-ui.js';
import type { RemoteUiSettingsController } from './remote-ui.js';
import type { DshRequesterUi } from './dsh-requester.js';
import type { HostSessionRequesterUi } from './host-session-ui.js';
import type { ExchangePanel } from './exchange-client.js';
type Panel = HostSessionRequesterUi | ExchangePanel;
import { piStateForHostStatus, type GatewayStatusProvider, type GatewayStatusSnapshot } from './gateway-status.js';

/** Minimal structural view of DSH's web server service. */
export interface RemoteUiWebServer {
  readonly host: string;
  readonly port: number;
  register(route: {
    readonly kind: 'prefix';
    readonly path: string;
    readonly handler: (request: RemoteUiRequest, response: RemoteUiResponse) => Promise<void> | void;
  }): () => void;
}

interface RemoteUiRequest {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Record<string, string | string[] | undefined>;
  [Symbol.asyncIterator](): AsyncIterator<Buffer | string>;
}

interface RemoteUiResponse {
  writeHead(status: number, headers: Record<string, string>): void;
  end(body?: string): void;
}

export const REMOTE_UI_ROUTE = '/rovewire-connect';
const REQUEST_LIMIT = 32 * 1024;
const STATE_BUDGET_MS = 1_000;
const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
};

function json(response: RemoteUiResponse, status: number, data: unknown): void {
  response.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function payload(request: RemoteUiRequest): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > REQUEST_LIMIT) throw new Error('Request body is too large');
    chunks.push(buffer);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Expected a JSON object');
  return parsed as Record<string, unknown>;
}

/** The status half of `/state`, always present even when the panel is empty. */
function statusFields(status: GatewayStatusSnapshot): Record<string, unknown> {
  return {
    gateway: status.gateway,
    pi: status.pi,
    command: status.command,
    canStart: status.canStart,
    linked: status.linked,
    canAttach: status.canAttach === true,
    // The panel only projects live sessions after the explicit attach step.
    // Distinguish "attach has not happened yet" from "attach is running" so the
    // first load shows work in progress instead of an empty device list.
    attach: status.gateway !== 'ready' ? 'none' : status.linked ? 'ready' : status.canAttach === true ? 'required' : 'unavailable',
  };
}

/** Collect the provider projection without letting one slow read break the budget. */
async function bounded<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return await new Promise<T | undefined>((resolve) => {
    // Ref'ed on purpose: this promise is awaited, so its bound is what must
    // end the wait when the wrapped work never settles.
    const timer = setTimeout(() => resolve(undefined), Math.max(1, ms));
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

interface GatewayPanel {
  readonly bridge: RemoteUiBridge;
  readonly settings: RemoteUiSettingsController;
  readonly dsh: DshRequesterUi | undefined;
  readonly hostUi: Panel | undefined;
  readonly status: GatewayStatusProvider | undefined;
}

/** DSH loads the browser entry even for a profile with only the stdio transport. */
export function registerStdioUiRoutes(server: RemoteUiWebServer): () => void {
  return registerPanelRoutes(server, undefined);
}

/**
 * Register the panel's health/state/check-status/action routes.
 *
 * `status` is the independent read-only checker. It is optional so tests and
 * non-gateway deployments keep the previous bridge-only behavior.
 */
export function registerRemoteUiRoutes(
  server: RemoteUiWebServer,
  bridge: RemoteUiBridge,
  settings: RemoteUiSettingsController,
  dsh?: DshRequesterUi,
  hostUi?: Panel,
  status?: GatewayStatusProvider,
): () => void {
  return registerPanelRoutes(server, { bridge, settings, dsh, hostUi, status });
}

function registerPanelRoutes(server: RemoteUiWebServer, panel: GatewayPanel | undefined): () => void {
  return server.register({
    kind: 'prefix',
    path: REMOTE_UI_ROUTE,
    async handler(request, response): Promise<void> {
      const hostHeader = request.headers.host;
      const allowed = ['127.0.0.1:' + String(server.port), 'localhost:' + String(server.port)];
      if (typeof hostHeader !== 'string' || !allowed.includes(hostHeader)) {
        json(response, 403, { message: 'Use the local DSH address' });
        return;
      }
      const pathname = new URL(request.url ?? '/', 'http://' + hostHeader).pathname;
      if (request.method === 'GET' && pathname === REMOTE_UI_ROUTE + '/health') {
        json(response, 200, { ready: true, route: REMOTE_UI_ROUTE });
        return;
      }
      if (panel === undefined) {
        if (request.method === 'GET' && (pathname === REMOTE_UI_ROUTE + '/state' || pathname === REMOTE_UI_ROUTE + '/check-status')) {
          json(response, 200, { status: 'ok', gateway: 'unconfigured', linked: false, canStart: false });
        } else {
          json(response, 404, { message: 'Unknown route' });
        }
        return;
      }
      const { bridge, settings, dsh, hostUi, status } = panel;
      if (request.method === 'GET' && pathname === REMOTE_UI_ROUTE + '/check-status') {
        try {
          const checked = status === undefined ? undefined : await status.check();
          json(response, 200, { status: 'ok', ...(checked === undefined ? {} : statusFields(checked)) });
        } catch (error) {
          json(response, 200, { status: 'ok', gateway: 'stopped', pi: 'unavailable', command: null, canStart: false,
            linked: false, message: error instanceof Error ? error.message : 'Status check failed' });
        }
        return;
      }
      if (request.method === 'GET' && pathname === REMOTE_UI_ROUTE + '/state') {
        await stateRoute(request, response, bridge, settings, dsh, hostUi, status);
        return;
      }
      if (request.method !== 'POST' || pathname !== REMOTE_UI_ROUTE + '/action') {
        json(response, 404, { message: 'Unknown route' });
        return;
      }
      if (request.headers.origin !== 'http://' + hostHeader
          || String(request.headers['content-type'] ?? '').split(';')[0] !== 'application/json') {
        json(response, 403, { message: 'Start the request from the DSH panel' });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await payload(request);
      } catch (error) {
        json(response, 400, { status: 'error', code: 'invalid_input', message: String(error instanceof Error ? error.message : error) });
        return;
      }
      if (body.type === 'launch' || body.type === 'check-status' || body.type === 'attach') {
        let checked: GatewayStatusSnapshot | undefined;
        try {
          checked = status === undefined ? undefined : await status.check();
        } catch {
          checked = undefined;
        }
        const safe = checked ?? { gateway: 'stopped' as const, pi: 'unavailable' as const, command: null, canStart: false, linked: false };
        if (body.type === 'attach') {
          // Explicit attach-only link step. It never runs a browser-supplied
          // command and never starts a Gateway that no host has; the checker
          // only opens the configured attach bridge to a Gateway that a status
          // read proved ready. The panel calls this immediately after seeing
          // `attach: 'required'`, then re-reads the projection.
          if (safe.gateway !== 'ready' || status?.attach === undefined) {
            json(response, 200, { status: 'ok', ...statusFields(safe), attached: false });
            return;
          }
          try {
            await status.attach();
          } catch (error) {
            json(response, 200, {
              status: 'ok', ...statusFields(safe), attached: false,
              message: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          const after = await status.check().catch(() => undefined);
          json(response, 200, { status: 'ok', ...statusFields(after ?? safe), attached: after?.linked === true });
          return;
        }
        json(response, 200, body.type === 'launch' ? await launchResult(safe, status) : { status: 'ok', ...statusFields(safe) });
        return;
      }
      try {
        const provider = hostUi ?? dsh;
        const result = await (provider ? provider.action(body) : handle(bridge, settings, body));
        json(response, 200, result);
      } catch (error) {
        const failure = (hostUi ?? dsh)?.failure(error) ?? { status: 'error', code: 'error', message: error instanceof Error ? error.message : String(error) };
        json(response, 500, failure);
      }
    },
  });
}

/**
 * `/state`: bounded status first, provider projection only for a live link.
 *
 * The important rule is that status probing never reaches `connect()`: a
 * stopped Gateway therefore answers 200 with the launch command instead of
 * spawning a child and hanging on its pipes.
 */
async function stateRoute(
  request: RemoteUiRequest,
  response: RemoteUiResponse,
  bridge: RemoteUiBridge,
  settings: RemoteUiSettingsController,
  dsh: DshRequesterUi | undefined,
  hostUi: Panel | undefined,
  status: GatewayStatusProvider | undefined,
): Promise<void> {
  const started = Date.now();
  const legacy = hostUi && !('revision' in hostUi) ? hostUi : undefined;
  let checked: GatewayStatusSnapshot | undefined;
  if (status !== undefined) {
    try {
      checked = await bounded(Promise.resolve(status.check()), STATE_BUDGET_MS - 100);
    } catch {
      checked = undefined;
    }
    if (checked === undefined) {
      // A status provider exists but could not answer. Never fall through to a
      // provider state read: that path reaches connect() and can spawn.
      const emptySettings = await bounded(settings.read(), STATE_BUDGET_MS - (Date.now() - started));
      json(response, 200, {
        status: 'ok', gateway: 'stopped', pi: 'unavailable', command: null, canStart: false, linked: false,
        device: null, presets: [], sessions: [],
        ...(emptySettings === undefined ? {} : { settings: emptySettings }),
        hostSessions: false, dshSessions: false, statusDetail: 'check_failed',
      });
      return;
    }
  }
  if (checked !== undefined) {
    const base = statusFields(checked);
    // A stopped Gateway has no fresh device/session/action list to show.
    if (checked.gateway === 'stopped') {
      const emptySettings = await bounded(settings.read(), STATE_BUDGET_MS - (Date.now() - started));
      json(response, 200, {
        status: 'ok', ...base,
        device: null, presets: [], sessions: [],
        ...(emptySettings === undefined ? {} : { settings: emptySettings }),
        hostSessions: false, dshSessions: false,
      });
      return;
    }
    // Reading live sessions requires this process's own link. A cold attach is
    // a bridge spawn plus Hello and does not fit the panel's read budget, so
    // this route never performs it implicitly: an attach-only entry reports
    // `attach: 'required'` and the panel explicitly requests the attach step,
    // then re-reads. An owned entry stays store-only here and shows the local
    // catalog/replica projection, which never opens a connection.
    if (!checked.linked && checked.canAttach === true) {
      json(response, 200, {
        status: 'ok', ...base,
        device: null, presets: [], sessions: [],
        hostSessions: false, dshSessions: false,
      });
      return;
    }
    if (!checked.linked) {
      const local = await bounded<Record<string, unknown>>(
        bridge.state() as unknown as Promise<Record<string, unknown>>, STATE_BUDGET_MS - (Date.now() - started));
      json(response, 200, {
        status: 'ok', ...base,
        ...(local === undefined
          ? { device: null, presets: [], sessions: [] }
          : { device: local.device ?? null, presets: local.presets ?? [], sessions: local.sessions ?? [],
              ...(local.settings === undefined ? {} : { settings: local.settings }) }),
        hostSessions: false, dshSessions: false,
      });
      return;
    }
    // The Gateway is up, but its own control reply says the Pi adapter is not
    // connected. Do not spend the read budget on a host projection that is
    // guaranteed to fail; report the exact missing layer instead of an empty
    // device list.
    const requiresPi = legacy !== undefined || (hostUi === undefined && dsh === undefined);
    const canDiscover = legacy !== undefined && checked.piUnconfirmed === true;
    if (requiresPi && (checked.pi === 'disabled' || (checked.pi === 'unavailable' && !canDiscover))) {
      const emptySettings = await bounded(settings.read(), STATE_BUDGET_MS - (Date.now() - started));
      json(response, 200, {
        status: 'ok', ...base,
        device: null, presets: [], sessions: [],
        ...(emptySettings === undefined ? {} : { settings: emptySettings }),
        hostSessions: false, dshSessions: false,
        piOffline: checked.pi,
      });
      return;
    }
  }
  const provider = hostUi ?? dsh;
  const budget = Math.max(1, STATE_BUDGET_MS - (Date.now() - started));
  const projection = await bounded(
    Promise.resolve().then(async () => {
      if (legacy && checked?.linked) {
        const state = await legacy.state({ linkedOnly: true });
        return checked.piUnconfirmed ? { ...state, pi: piStateForHostStatus(state.hostStatus) } : state;
      }
      return provider ? await provider.state() : await bridge.state();
    }).then(
      (state) => ({ state }),
      (error: unknown) => ({ failure: provider?.failure(error) ?? {
        status: 'error', code: 'execution_failed', message: 'The session catalog is unavailable',
      } }),
    ), budget);
  if (projection === undefined) {
    json(response, 200, {
      status: 'ok',
      ...(checked === undefined ? {} : statusFields(checked)),
      device: null, presets: [], sessions: [], stateDetail: 'pending',
    });
    return;
  }
  if ('failure' in projection) {
    json(response, 502, projection.failure);
    return;
  }
  json(response, 200, { status: 'ok', ...(checked === undefined ? {} : statusFields(checked)), ...projection.state });
}

async function handle(bridge: RemoteUiBridge, settings: RemoteUiSettingsController, body: Record<string, unknown>): Promise<unknown> {
  switch (body.type) {
    case 'state':
      return { status: 'ok', ...(await bridge.state(typeof body.activeSessionId === 'string' ? body.activeSessionId : undefined)) };
    case 'list':
      return { status: 'ok', sessions: await bridge.listSessions() };
    case 'create':
      return await bridge.createSession(body.selection, { confirmed: body.confirmed === true });
    case 'open':
      return typeof body.sessionId === 'string'
        ? await bridge.openSession(body.sessionId)
        : { status: 'error', code: 'invalid_input', message: 'sessionId is required' };
    case 'sync':
      return typeof body.sessionId === 'string'
        ? await bridge.syncSession(body.sessionId)
        : { status: 'error', code: 'invalid_input', message: 'sessionId is required' };
    case 'submit':
      return typeof body.sessionId === 'string' && typeof body.prompt === 'string'
        ? await bridge.submit(body.sessionId, body.prompt)
        : { status: 'error', code: 'invalid_input', message: 'sessionId and prompt are required' };
    case 'detail':
      return typeof body.sessionId === 'string' && typeof body.cursor === 'number'
        ? await bridge.detail(body.sessionId, body.cursor)
        : { status: 'error', code: 'invalid_input', message: 'sessionId and cursor are required' };
    case 'permission':
      return typeof body.sessionId === 'string'
        ? { status: 'ok', permission: await bridge.permission(body.sessionId) }
        : { status: 'error', code: 'invalid_input', message: 'sessionId is required' };
    case 'set-permission':
      return typeof body.sessionId === 'string' && typeof body.presetId === 'string'
        ? await bridge.setPermission(body.sessionId, body.presetId, { confirmed: body.confirmed === true })
        : { status: 'error', code: 'invalid_input', message: 'sessionId and presetId are required' };
    case 'settings':
      return { status: 'ok', settings: await settings.read() };
    case 'update-settings':
      return await settings.update(body.settings, { confirmed: body.confirmed === true });
    case 'add-directory':
      return await settings.addDirectory(body.directory, body.label);
    case 'remove-directory':
      return typeof body.id === 'string'
        ? { status: 'ok', settings: await settings.removeDirectory(body.id) }
        : { status: 'error', code: 'invalid_input', message: 'id is required' };
    default:
      return { status: 'error', code: 'invalid_input', message: 'Unknown action type' };
  }
}

/**
 * Launch through the host only when it declares local execution authority.
 *
 * The default (and every browser route) has no such authority and receives the
 * copyable command instead. No shell string is ever executed from the browser.
 */
export async function launchResult(
  status: GatewayStatusSnapshot,
  provider: GatewayStatusProvider | undefined,
): Promise<Record<string, unknown>> {
  if (provider?.canLaunch === true && provider.start !== undefined) {
    const started = await provider.start();
    return { status: 'ok', ...statusFields(started), started: true };
  }
  return browserStartResult(status);
}

/**
 * The browser-side launch action.
 *
 * A browser has no authority to execute a local command, so this always
 * returns `canStart: false` plus the exact configured command for the panel to
 * display and copy. The actual launch path for a privileged host is
 * {@link GatewayStatusProvider.start}, never a shell string from this route.
 */
export function browserStartResult(status: GatewayStatusSnapshot): Record<string, unknown> {
  return {
    status: 'ok',
    gateway: status.gateway,
    pi: status.pi,
    canStart: false,
    command: status.command,
    message: status.command === null
      ? 'No Gateway command is configured'
      : 'The browser cannot start a local process; copy this command into a terminal',
  };
}
