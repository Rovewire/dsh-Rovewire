/**
 * HTTP action bridge between the packaged browser module and the plugin.
 *
 * DSH's typed Remote gateway is generated from a Typert registry; this bundle
 * has no generated descriptors, so the panel uses the host web server the same
 * way the isolated lab does. The route is loopback-only, rejects foreign Host
 * and Origin headers, requires JSON, and bounds the request body.
 */
import type { RemoteUiBridge } from './remote-ui.js';
import type { RemoteUiSettingsController } from './remote-ui.js';
import type { DshRequesterUi } from './dsh-requester.js';
import type { HostSessionRequesterUi } from './host-session-ui.js';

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

/** Register the panel's health/state/action routes. */
export function registerRemoteUiRoutes(
  server: RemoteUiWebServer,
  bridge: RemoteUiBridge,
  settings: RemoteUiSettingsController,
  dsh?: DshRequesterUi,
  hostUi?: HostSessionRequesterUi,
): () => void {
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
      if (request.method === 'GET' && pathname === REMOTE_UI_ROUTE + '/state') {
        try {
          const provider = hostUi ?? dsh;
          json(response, 200, { status: 'ok', ...(await (provider ? provider.state() : bridge.state())) });
        } catch (error) {
          const failure = (hostUi ?? dsh)?.failure(error) ?? { message: 'Rovewire state is unavailable' };
          json(response, 502, failure);
        }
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
