import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import type { Context } from '@deepseek-ai/cordis';
import { isRecord } from './json.js';

const REQUEST_LIMIT = 64 * 1024 + 256;
const PAGE_BYTES = 4 * 1024 * 1024;
const PAGE_EVENTS = 128;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REQUEST_ID = /^[a-f0-9]{32}$/;

type Config = { port: number; tokenFile: string };
type Workspace = { id: string; path: string; title?: string; sessionIds: string[] };
type SessionSummary = {
  sessionId: string; cwd?: string; updatedAt: number; running?: boolean;
  projections?: { values?: Record<string, unknown> };
};
type Event = { seq: number; type: string; data: unknown };
type Observation = { header: { cwd?: string; origin?: string }; events: Event[]; [Symbol.dispose](): void };
type Host = Context & {
  workspaceRegistry: { list(): Workspace[]; get(id: string): Workspace | undefined };
  sessionQuery: { observeSession(id: string): Promise<Observation> };
  sessionController: {
    list(input: object, signal: AbortSignal): Promise<{ items: SessionSummary[] }>;
    create(input: { workspaceId: string; sessionId: string }): Promise<{ sessionId: string }>;
    state(input: { sessionId: string }, signal: AbortSignal): Promise<{ running: boolean }>;
    observeEvent(input: { address: { kind: 'session'; sessionId: string } }, signal: AbortSignal): AsyncIterable<unknown>;
    prompt(input: {
      sessionId: string; requestId: string; content: { type: 'text'; text: string }[]; mode: 'queue';
    }, signal: AbortSignal): Promise<{ accepted: boolean }>;
  };
};

class RequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export const name = 'rovewire-dsh-host';
export const inject = ['workspaceRegistry', 'sessionQuery', 'sessionController'];

/** Install into the executor's DSH profile. The local socket accepts only the Gateway's token. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const host = ctx as Host;
  const token = Buffer.from((await readFile(config.tokenFile, 'utf8')).trim());
  if (token.length !== 64 || !/^[a-f0-9]{64}$/i.test(token.toString())) throw new Error('Invalid DSH adapter token');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Invalid DSH adapter port');
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(15000, () => socket.destroy());
    void respond(socket, host, token);
  });
  server.maxConnections = 32;
  ctx.fiber.effect(() => () => {
    for (const socket of sockets) socket.destroy();
    server.close();
  }, 'rovewire:dsh-host');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function respond(socket: Socket, host: Host, token: Buffer): Promise<void> {
  const controller = new AbortController();
  socket.once('close', () => controller.abort());
  let reply: unknown;
  try {
    const input = await requestFrame(socket);
    const supplied = isRecord(input) && typeof input.token === 'string' ? Buffer.from(input.token) : Buffer.alloc(0);
    if (supplied.length !== token.length || !timingSafeEqual(token, supplied)) {
      throw new RequestError('authentication', 'DSH adapter authentication failed');
    }
    if (!isRecord(input) || typeof input.peer !== 'string' || !/^[a-f0-9]{64}$/.test(input.peer) || !isRecord(input.request)) {
      throw new RequestError('invalid_request', 'Invalid DSH session request');
    }
    const body = await dispatch(host, input.peer, input.request, controller.signal);
    reply = { status: 'ok', body };
  } catch (error) {
    const hostCode = isRecord(error) ? error.code : undefined;
    const code = error instanceof RequestError ? error.code
      : hostCode === 'session/not-found' || hostCode === 'SESSION_QUERY_SESSION_NOT_FOUND' ? 'not_found'
      : hostCode === 'session/conflict' ? 'conflict' : 'execution_failed';
    if (!(error instanceof RequestError) && !controller.signal.aborted) {
      host.logger('rovewire').warn('DSH session operation failed', typeof hostCode === 'string' ? hostCode : error instanceof Error ? error.name : 'unknown');
    }
    reply = { status: 'error', body: { code, message: error instanceof RequestError ? error.message : 'DSH could not complete the session operation' } };
  }
  if (socket.destroyed) return;
  let body = Buffer.from(JSON.stringify(reply));
  if (body.length > 8 * 1024 * 1024) {
    body = Buffer.from(JSON.stringify({ status: 'error', body: { code: 'payload_too_large', message: 'DSH session reply exceeds the Gateway limit' } }));
  }
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  socket.end(Buffer.concat([size, body]));
}

async function requestFrame(socket: Socket): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > REQUEST_LIMIT + 4) throw new RequestError('payload_too_large', 'DSH session request is too large');
    chunks.push(chunk as Buffer);
  }
  const data = Buffer.concat(chunks, size);
  if (size < 5 || data.readUInt32BE() !== size - 4) throw new RequestError('invalid_request', 'Invalid DSH session frame');
  try { return JSON.parse(data.subarray(4).toString('utf8')) as unknown; }
  catch { throw new RequestError('invalid_request', 'Invalid DSH session JSON'); }
}

function identifier(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new RequestError('invalid_request', 'Invalid DSH session identifier');
  return value;
}

function scopedId(peer: string, request: unknown): string {
  const digest = createHash('sha256').update(peer + identifier(request, REQUEST_ID)).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

async function dispatch(host: Host, peer: string, request: Record<string, unknown>, signal: AbortSignal): Promise<object> {
  switch (request.op) {
    case 'catalog': return catalog(host, signal);
    case 'create': {
      const workspaceId = identifier(request.workspace_id, SESSION_ID);
      if (!host.workspaceRegistry.get(workspaceId)) throw new RequestError('not_found', 'Workspace is no longer registered on the PC');
      const sessionId = 'session-' + scopedId(peer, request.request_id);
      const created = await host.sessionController.create({ workspaceId, sessionId });
      return { session_id: created.sessionId };
    }
    case 'read': {
      const sessionId = identifier(request.session_id, SESSION_ID);
      const after = request.after ?? -1;
      if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < -1) throw new RequestError('invalid_request', 'Invalid DSH event cursor');
      return read(host, sessionId, after, signal);
    }
    case 'submit': {
      const sessionId = identifier(request.session_id, SESSION_ID);
      if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw new RequestError('invalid_request', 'Enter a text instruction');
      const promptId = scopedId(peer, request.request_id);
      return host.sessionController.prompt({ sessionId, requestId: promptId, content: [{ type: 'text', text: request.prompt }], mode: 'queue' }, signal);
    }
    default: throw new RequestError('invalid_request', 'Unsupported DSH session operation');
  }
}

async function catalog(host: Host, signal: AbortSignal): Promise<object> {
  const workspaces = host.workspaceRegistry.list();
  const sessions = await host.sessionController.list({}, signal);
  const membership = new Map<string, string>();
  const byPath = new Map<string, string>();
  for (const workspace of workspaces) {
    byPath.set(workspace.path, workspace.id);
    for (const id of workspace.sessionIds) membership.set(id, workspace.id);
  }
  return {
    workspaces: workspaces.map((workspace) => ({ id: workspace.id, path: workspace.path, title: workspace.title })),
    sessions: sessions.items.map((session) => {
      const workspace = membership.get(session.sessionId) ?? (session.cwd ? byPath.get(session.cwd) : undefined);
      const projection = session.projections?.values?.title;
      const title = isRecord(projection) ? projection.title : projection;
      return { id: session.sessionId, workspace_id: workspace ?? null, path: session.cwd, title: typeof title === 'string' ? title : undefined, running: session.running === true };
    }),
  };
}

async function read(host: Host, sessionId: string, after: number, signal: AbortSignal): Promise<object> {
  const watch = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
  const address = { kind: 'session' as const, sessionId };
  const subscription = host.sessionController.observeEvent({ address }, watch)[Symbol.asyncIterator]();
  try {
    await subscription.next();
    let page = await historyPage(host, sessionId, after);
    if (page.events.length === 0 && after >= 0 && !watch.aborted) {
      try { await subscription.next(); }
      catch (error) { if (!watch.aborted || signal.aborted) throw error; }
      page = await historyPage(host, sessionId, after);
    }
    const state = await host.sessionController.state({ sessionId }, signal);
    return { events: page.events, cursor: page.cursor, more: page.more, running: state.running };
  } finally {
    await subscription.return?.();
  }
}

async function historyPage(host: Host, sessionId: string, after: number): Promise<{ events: Event[]; cursor: number; more: boolean }> {
  const observation = await host.sessionQuery.observeSession(sessionId);
  try {
    if (observation.header.origin === 'subagent') throw new RequestError('not_found', 'Ordinary DSH session not found');
    const last = observation.events.at(-1)?.seq ?? -1;
    if (after > last) throw new RequestError('stale_cursor', 'DSH session event cursor is stale');
    const events: Event[] = [];
    let bytes = 0;
    for (let index = after + 1; index < observation.events.length && events.length < PAGE_EVENTS; index++) {
      const event = observation.events[index];
      if (!event) break;
      bytes += Buffer.byteLength(JSON.stringify(event));
      if (bytes > PAGE_BYTES) {
        if (events.length === 0) throw new RequestError('payload_too_large', 'DSH session event exceeds the page limit');
        break;
      }
      events.push(event);
    }
    const cursor = events.at(-1)?.seq ?? after;
    return { events, cursor, more: cursor < last };
  } finally { observation[Symbol.dispose](); }
}
