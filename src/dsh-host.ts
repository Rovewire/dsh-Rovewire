import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { readQueue, updateQueue, type QueueController } from './dsh-queue.js';
import { DshInteractions } from './dsh-interactions.js';
import { control, controlState, type Services } from './dsh-controls.js';
import { DshWindow } from './dsh-live.js';
import { projectDsh } from './dsh-exchange.js';
import { exchange, page, respond as replyR2, state, Rejection } from './session-exchange.js';
import { isRecord } from './json.js';
import { DshSubmissionStateError, DshSubmitJournal } from './dsh-submit-journal.js';

const REQUEST_LIMIT = 64 * 1024 + 256;
const PAGE_BYTES = 4 * 1024 * 1024;
const PAGE_EVENTS = 128;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REQUEST_ID = /^[a-f0-9]{32}$/;

type PromptPart = { type: 'text'; text: string } | { type: 'image'; mediaType: string; data: string; name?: string };
type PassiveState = { running: boolean; active?: boolean; pendingInput?: string[]; queue?: unknown[] | null };
type Config = { port: number; tokenFile: string };
type Workspace = { id: string; path: string; title?: string; sessionIds: string[] };
type SessionSummary = {
  sessionId: string; cwd?: string; updatedAt: number; running?: boolean;
  projections?: { values?: Record<string, unknown> };
};
type Event = { seq: number; time?: number; type: string; data: unknown };
type Observation = { header: { cwd?: string; origin?: string }; events: Event[]; [Symbol.dispose](): void };
type Host = Context & {
  workspaceRegistry: { list(): Workspace[]; get(id: string): Workspace | undefined };
  sessionQuery: { observeSession(id: string): Promise<Observation> };
  sessionController: QueueController & {
    list(input: object, signal: AbortSignal): Promise<{ items: SessionSummary[] }>;
    rename?(input: { sessionId: string; title: string }): Promise<{ title: string; seq: number }>;
    fork?(input: { sessionId: string; atSeq: number; allowMigration: false }): Promise<{ sessionId: string }>;
    modelCatalog?(): Promise<{
      groups: { id: string; models: { id: string; name: string;
        reasoning?: { efforts: { id: string; name: string }[]; defaultEffort?: string } }[] }[];
      failures: { id: string }[]; routableProviders: string[];
    }>;
    create(input: { workspaceId: string; sessionId: string }): Promise<{ sessionId: string }>;
    state(input: { sessionId: string }, signal: AbortSignal): Promise<PassiveState>;
    wait?(input: { sessionId: string; timeoutMs: number; maxMessages: number }, signal: AbortSignal):
      Promise<{ state: PassiveState; reason: 'idle' | 'input-required' | 'timeout' }>;
    follow?(input: { address: { kind: 'session'; sessionId: string }; assistantStream: true }, signal: AbortSignal): AsyncIterable<unknown>;
    observeEvent(input: { address: { kind: 'session'; sessionId: string } }, signal: AbortSignal): AsyncIterable<unknown>;
    prompt(input: {
      sessionId: string; requestId: string; content: PromptPart[]; mode: 'queue' | 'steer'; clientTimeZone?: string;
    }, signal: AbortSignal): Promise<{ accepted: boolean }>;
  };
};

class RequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export const name = 'rovewire-dsh-host';
export const inject = ['workspaceRegistry', 'sessionQuery', 'sessionController'];

// Cordis treats object keys in inject as required service names. Resolve optional services at use time.
function services(host: Host): Services {
  const ctx = host as unknown as Services & { get?(name: string): unknown };
  if (!ctx.get) return ctx;
  return {
    sessionController: ctx.sessionController,
    agents: ctx.get('agents'),
    subagents: ctx.get('subagents'),
    jobController: ctx.get('jobController'),
    workspaceController: ctx.get('workspaceController'),
  } as Services;
}
type Controls = { dialogs: DshInteractions; stop: AbortController };

/** Install into the executor's DSH profile. The local socket accepts only the Gateway's token. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const host = ctx as Host;
  const token = Buffer.from((await readFile(config.tokenFile, 'utf8')).trim());
  if (token.length !== 64 || !/^[a-f0-9]{64}$/i.test(token.toString())) throw new Error('Invalid DSH adapter token');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Invalid DSH adapter port');
  const journal = new DshSubmitJournal(resolve(config.tokenFile + '.submissions'));
  await journal.init();
  const windows = new Map<string, DshWindow>();
  const sockets = new Set<Socket>();
  const dialogs = new DshInteractions(id => services(host).agents?.get(id));
  const controls = { dialogs, stop: new AbortController() };
  const events = ctx as unknown as { on?(event: string, listener: ReturnType<DshInteractions['listen']>): () => void };
  const approval = events.on?.('approval/request', dialogs.listen('approval'));
  const question = events.on?.('user-questions/request', dialogs.listen('question'));
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(15000, () => socket.destroy());
    void respond(socket, host, token, journal, windows, controls);
  });
  server.maxConnections = 32;
  ctx.fiber.effect(() => () => {
    approval?.(); question?.(); dialogs.close(); controls.stop.abort();
    for (const window of windows.values()) window.close();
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

async function respond(socket: Socket, host: Host, token: Buffer, journal: DshSubmitJournal, windows: Map<string, DshWindow>, controls: Controls): Promise<void> {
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
    const body = await dispatch(host, input.peer, input.request, controller.signal, journal, windows, controls);
    reply = { status: 'ok', body };
  } catch (error) {
    const hostCode = isRecord(error) ? error.code : undefined;
    const typed = error instanceof RequestError || error instanceof DshSubmissionStateError;
    const code = typed ? error.code
      : hostCode === 'session/not-found' || hostCode === 'SESSION_QUERY_SESSION_NOT_FOUND' ? 'not_found'
      : hostCode === 'session/conflict' ? 'conflict' : 'execution_failed';
    if (!typed && !controller.signal.aborted) {
      host.logger('rovewire').warn('DSH session operation failed', typeof hostCode === 'string' ? hostCode : error instanceof Error ? error.name : 'unknown');
    }
    reply = { status: 'error', body: { code, message: typed ? error.message : 'DSH could not complete the session operation' } };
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

async function dispatch(host: Host, peer: string, request: Record<string, unknown>, signal: AbortSignal, journal: DshSubmitJournal, windows: Map<string, DshWindow>, controls: Controls): Promise<object> {
  switch (request.op) {
    case 'host_exchange': {
      const x = exchange(request.exchange);
      return replyR2(x, async () => {
        const sessionId = identifier(x.target.session_id, SESSION_ID);
        const observation = await host.sessionQuery.observeSession(sessionId);
        try {
          if (observation.header.origin === 'subagent') throw new Rejection('grant_denied');
          const registered = host.workspaceRegistry.list();
          const workspace = registered.findLast(w => w.sessionIds.includes(sessionId)) ??
            registered.findLast(w => w.path === observation.header.cwd);
          if ((workspace?.id ?? '__unregistered') !== x.target.workspace_id) throw new Rejection('grant_denied');
          if (x.op === 'interaction.respond') return controls.dialogs.respond(peer, x);
          if (['agent.list','agent.start','agent.send','agent.interrupt','job.list','job.cancel',
            'attempt.cancel','attempt.retry','session.archive','session.clone','plan.update'].includes(x.op)) {
            return await control(services(host), x, observation.events, signal, controls.stop.signal,
              scopedId(peer, x.request_id.replaceAll('-', '')));
          }
          if (x.op === 'queue.update') return await updateQueue(host.sessionController, x, signal);
          if (x.op === 'session.rename') {
            if (!host.sessionController.rename) throw new Rejection('unsupported_capability');
            const title = x.body.title;
            if (typeof title !== 'string' || !title.trim() || title.length > 256 || /[\u0000-\u001f]/.test(title)) {
              throw new Rejection('invalid_request');
            }
            const renamed = await host.sessionController.rename({ sessionId, title });
            if (!Number.isSafeInteger(renamed.seq) || typeof renamed.title !== 'string') throw new Rejection('outcome_unknown');
            return { receipt: { state: 'completed', receipt_id: x.request_id },
              session: { title: renamed.title, state: 'unknown' } };
          }
          if (x.op === 'session.fork') {
            const a = x.body.anchor;
            if (!host.sessionController.fork || !isRecord(a) || a.kind !== 'message' || a.boundary !== 'through' ||
                x.body.allow_migration === true || x.body.title !== undefined) throw new Rejection('unsupported_capability');
            const anchors = observation.events.filter(event =>
              (event.type === 'user/message' || event.type === 'assistant/message') &&
              projectDsh(x.target.binding_id, event).some(r => r.kind === 'message.committed' && r.entity_id === a.ref &&
                isRecord(r.payload) && r.payload.revision === a.revision));
            if (anchors.length !== 1) throw new Rejection('stale_revision');
            const child = await host.sessionController.fork({ sessionId, atSeq: anchors[0]!.seq, allowMigration: false });
            if (child.sessionId === sessionId || !SESSION_ID.test(child.sessionId)) throw new Rejection('outcome_unknown');
            return { native_session_id: child.sessionId };
          }
          if (x.op === 'model.list') {
            if (!host.sessionController.modelCatalog) throw new Rejection('unsupported_capability');
            const page = x.body.page ?? '0';
            if (typeof page !== 'string' || !/^(0|[1-9][0-9]{0,6})$/.test(page)) throw new Rejection('stale_cursor');
            const start = Number(page);
            const catalog = await host.sessionController.modelCatalog();
            const models = catalog.groups.flatMap(g => g.models.map(m => ({
              provider: g.id, model_id: m.id, name: m.name, available: catalog.routableProviders.includes(g.id),
              ...(m.reasoning ? { efforts: m.reasoning.efforts.map(e => ({ id: e.id, name: e.name })),
                default_effort: m.reasoning.defaultEffort } : {})
            })));
            if (start > models.length) throw new Rejection('stale_cursor');
            const more = start + 64 < models.length;
            return { models: models.slice(start, start + 64), has_more: more, ...(more ? { next: String(start + 64) } : {}),
              failures: catalog.failures.map(f => ({ provider: f.id, code: 'unavailable' })) };
          }
          if (x.op === 'sync.pull') return page(x, observation.events, event => projectDsh(x.target.binding_id, event));
          if (x.op === 'live.pull' || x.op === 'live.baseline') {
            const key = JSON.stringify([peer, sessionId, x.target.binding_id]);
            const previous = windows.get(key);
            if (x.op === 'live.pull') {
              if (!previous) throw new Rejection('stale_cursor');
              return previous.pull(x.body);
            }
            if (!host.sessionController.follow) throw new Rejection('unsupported_capability');
            previous?.close();
            if (windows.size >= 16) throw new Rejection('rate_limited');
            const live = new DshWindow(x.target.binding_id);
            windows.set(key, live);
            live.controller.signal.addEventListener('abort', () => windows.delete(key), { once: true });
            const iterator = host.sessionController.follow({
              address: { kind: 'session', sessionId }, assistantStream: true,
            }, live.controller.signal)[Symbol.asyncIterator]();
            try {
              const baseline = live.start((await iterator.next()).value);
              void live.pump(iterator).catch(() => live.close());
              return baseline;
            } catch (error) {
              live.close();
              await iterator.return?.();
              throw error;
            }
          }
          if (x.op === 'message.submit') {
            const mode = x.body.mode;
            if ((mode !== 'queue' && mode !== 'steer') || !Array.isArray(x.body.content) || !x.body.content.length) throw new Rejection('unsupported_capability');
            const content: PromptPart[] = x.body.content.map(part => {
              if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') return { type: 'text', text: part.text };
              if (isRecord(part) && part.type === 'image' && typeof part.data === 'string' && typeof part.media_type === 'string') {
                return { type: 'image', mediaType: part.media_type, data: part.data, ...(typeof part.name === 'string' ? { name: part.name } : {}) };
              }
              throw new Rejection('unsupported_capability');
            });
            const clientTimeZone = x.body.client_time_zone;
            const zone = typeof clientTimeZone === 'string' ? { clientTimeZone } : {};
            const request = x.request_id.replaceAll('-', '');
            const promptId = scopedId(peer, request);
            // Preserve the legacy plain-text fingerprint across a negotiated route change.
            const fingerprint = mode === 'steer' ? { mode, content, zone } :
              content.length === 1 && content[0]?.type === 'text' && clientTimeZone === undefined
                ? content[0].text : JSON.stringify([content, zone]);
            const accepted = await journal.submit(peer, request, sessionId, fingerprint, () =>
              host.sessionController.prompt({ sessionId, requestId: promptId, content, mode, ...zone }, signal));
            if (!accepted.accepted) throw new Rejection('unsupported_capability');
            return { state: 'queued', mode, receipt_id: x.request_id, client_message_id: x.body.client_message_id };
          }
          if (x.op === 'state.read' || x.op === 'state.wait') {
            if (x.body.after !== undefined || (x.op === 'state.wait' && !host.sessionController.wait)) throw new Rejection('unsupported_capability');
            const waited = x.op === 'state.wait' ? await host.sessionController.wait!({
              sessionId, timeoutMs: Math.min(Number(x.body.timeout_ms ?? 5000), 10000), maxMessages: 1,
            }, signal) : undefined;
            const current = waited?.state ?? await host.sessionController.state({ sessionId }, signal);
            const keys = x.body.keys;
            if (Array.isArray(keys) && keys.some(key => !['session.state', 'session.pending_kinds', 'session.queue', 'session.interactions', 'session.controls'].includes(key))) {
              throw new Rejection('unsupported_capability');
            }
            const requested = (key: string) => !Array.isArray(keys) || keys.includes(key);
            const result = state({ ...x, body: {} }, current.running, String(observation.events.length));
            if (Array.isArray(keys) && keys.includes('session.interactions')) {
              if (!Array.isArray(x.body.control_grants) || !x.body.control_grants.includes('interaction.respond')) {
                throw new Rejection('grant_denied');
              }
              result.pending = controls.dialogs.read(peer, x);
            }
            if (Array.isArray(keys) && keys.includes('session.controls')) {
              result.controls = await controlState(services(host), x, observation.events, signal);
            }
            const projections = result.projections as object[];
            if (!requested('session.state')) projections.length = 0;
            if (requested('session.queue')) Object.assign(result, readQueue(x.target.binding_id, current));
            if (requested('session.pending_kinds')) projections.push({ key: 'session.pending_kinds', revision: String(observation.events.length),
              value: current.pendingInput?.filter(k => ['approval', 'question', 'other'].includes(k)) ?? [], freshness: 'authoritative' });
            return { ...result, ...(waited ? { reason: waited.reason.replace('-', '_') } : {}) };
          }
          throw new Rejection('unsupported_capability');
        } finally { observation[Symbol.dispose](); }
      });
    }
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
      const requestId = identifier(request.request_id, REQUEST_ID);
      const prompt = request.prompt;
      const promptId = scopedId(peer, requestId);
      return journal.submit(peer, requestId, sessionId, prompt, () =>
        host.sessionController.prompt({ sessionId, requestId: promptId, content: [{ type: 'text', text: prompt }], mode: 'queue' }, signal));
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
      return {
        id: session.sessionId, workspace_id: workspace ?? null, path: session.cwd,
        title: typeof title === 'string' ? title : undefined,
        modified_at: Number.isFinite(session.updatedAt) ? new Date(session.updatedAt).toISOString() : undefined,
        running: session.running === true,
      };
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

/**
 * DSH stores runtime-only events and arbitrary properties in its native log.
 * Only these presentation events are safe to send to a paired node. Retain
 * their native display shapes, but assign a separate contiguous wire sequence.
 */
function projectEvent(event: Event): Omit<Event, 'seq'> | undefined {
  if (!isRecord(event.data)) return undefined;
  const data = event.data;
  const turn = displayIndex(data.turn);
  const step = displayIndex(data.step);
  const boundary = { ...(turn === undefined ? {} : { turn }), ...(step === undefined ? {} : { step }) };
  let projected: unknown;
  switch (event.type) {
    case 'user/message': {
      // DSH also persists context injections as user/message with role=user.
      if (!hasSource(data, 'user')) return undefined;
      const message = displayMessage(data, 'user');
      if (!message) return undefined;
      projected = message;
      break;
    }
    case 'assistant/message': {
      if (!hasSource(data.message, 'model')) return undefined;
      const message = displayMessage(data.message, 'assistant');
      if (!message) return undefined;
      projected = { ...boundary, message, stream: [] };
      break;
    }
    case 'turn/start':
    case 'step/start':
    case 'step/end':
      if (turn === undefined || (event.type.startsWith('step/') && step === undefined)) return undefined;
      projected = boundary;
      break;
    case 'turn/end':
      if (turn === undefined) return undefined;
      projected = { turn, reason: {
        kind: isRecord(data.reason) && data.reason.kind === 'completed' ? 'completed' : 'interrupted',
      } };
      break;
    case 'tool/call': {
      const callId = displayId(data.callId);
      const name = toolName(data.name);
      if (!callId || !name) return undefined;
      projected = { ...boundary, callId, name, arguments: '{}' };
      break;
    }
    case 'tool/result': {
      const message = data.message;
      if (!isRecord(message)) return undefined;
      const id = displayId(message.id);
      const callId = displayId(message.toolCallId);
      if (!id || !callId) return undefined;
      const isError = message.isError === true;
      projected = { ...boundary, message: {
        id, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError,
        content: [{ type: 'text', text: isError ? 'Remote tool failed' : 'Remote tool completed' }],
      } };
      break;
    }
    default:
      return undefined;
  }
  return {
    type: event.type, data: projected,
    ...(typeof event.time === 'number' && Number.isFinite(event.time) ? { time: event.time } : {}),
  };
}

function hasSource(value: unknown, kind: 'user' | 'model'): boolean {
  return isRecord(value) && isRecord(value.source) && value.source.kind === kind;
}

function displayIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function displayId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

function toolName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
}

function displayMessage(value: unknown, role: 'user' | 'assistant'): object | undefined {
  if (!isRecord(value) || value.role !== role || !Array.isArray(value.content)) return undefined;
  const id = displayId(value.id);
  if (!id) return undefined;
  const content: object[] = [];
  for (const part of value.content) {
    if (!isRecord(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      content.push({ type: 'text', text: part.text });
    } else if (role === 'assistant' && part.type === 'tool-call') {
      const callId = displayId(part.id);
      const name = toolName(part.name);
      if (callId && name) content.push({ type: 'tool-call', id: callId, name, arguments: '{}' });
    }
  }
  if (content.length === 0) return undefined;
  return { id, role, source: role === 'user' ? { kind: 'user' }
    : { kind: 'model', provider: 'rovewire', model: 'remote' }, content };
}

function pagePresentation(events: Event[], after: number): { events: Event[]; cursor: number; more: boolean } {
  const page: Event[] = [];
  let sequence = -1;
  let bytes = 0;
  let more = false;
  for (const event of events) {
    const projected = projectEvent(event);
    if (!projected) continue;
    sequence++;
    if (sequence <= after) continue;
    const presentation = { seq: sequence, ...projected };
    const size = Buffer.byteLength(JSON.stringify(presentation));
    if (page.length >= PAGE_EVENTS || bytes + size > PAGE_BYTES) {
      if (page.length === 0) throw new RequestError('payload_too_large', 'DSH session event exceeds the page limit');
      more = true;
      break;
    }
    bytes += size;
    page.push(presentation);
  }
  if (after > sequence) throw new RequestError('stale_cursor', 'DSH session event cursor is stale');
  return { events: page, cursor: page.at(-1)?.seq ?? after, more };
}

async function historyPage(host: Host, sessionId: string, after: number): Promise<{ events: Event[]; cursor: number; more: boolean }> {
  const observation = await host.sessionQuery.observeSession(sessionId);
  try {
    if (observation.header.origin === 'subagent') throw new RequestError('not_found', 'Ordinary DSH session not found');
    return pagePresentation(observation.events, after);
  } finally { observation[Symbol.dispose](); }
}
