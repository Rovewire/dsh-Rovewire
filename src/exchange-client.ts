import { SessionPreview } from './session-preview.js';
import { createHash, randomUUID } from 'node:crypto';
import { dshSubmissionScope, GatewayTransport } from './gateway-transport.js';
import { GatewayError } from './gateway-wire.js';
import { isRecord, type JsonValue } from './json.js';
import type { RemoteUiSettingsController } from './remote-ui.js';

type Fields = Record<string, JsonValue>;
interface LegacyPanel {
  state(): Promise<Record<string, unknown>>;
  action(body: Record<string, unknown>): Promise<object>;
  failure(error: unknown): object;
}
type Session = { host: string; workspace: string; handle: string; title: string; mode: 'continue' | 'read' };
type Open = { epoch: string; features: Set<string>; preview?: SessionPreview; live: boolean; scope: string; target: Fields; session: Session; mode: string;
  uploads: Map<string, string>; resources: Map<string, string> };

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.length) throw new GatewayError('invalid_request', 'Missing session field');
  return value;
}
function fields(value: unknown): Fields {
  if (!isRecord(value)) throw new GatewayError('protocol_error', 'Invalid session record');
  return value as Fields;
}
function records(value: unknown): Fields[] {
  if (!Array.isArray(value)) throw new GatewayError('protocol_error', 'Missing session records');
  return value.map(fields);
}

/** Independent of the native DSH renderer. Keep cursor and resource identifiers as strings. */
export class ExchangeClient {
  constructor(readonly gateway: GatewayTransport) {}

  async call(op: string, target: Fields, body: Fields, requestId: string = randomUUID(), scope?: string, match?: Fields): Promise<Fields> {
    const reply = await this.gateway.hostExchange({ op, request_id: requestId, target, body, ...(match ? { if_match: match } : {}) },
      scope === undefined ? {} : { submissionScope: scope });
    const result = fields(reply.result);
    return reply.gaps === undefined ? result : { ...result, gaps: reply.gaps };
  }

  async scope(): Promise<string> {
    const scope = dshSubmissionScope(await this.gateway.connect());
    if (!scope) throw new GatewayError('authentication', 'Missing authenticated endpoint pair');
    return scope;
  }
}

function render(events: Fields[]): Fields[] {
  const rows: Fields[] = [];
  for (const e of events) {
    const p = fields(e.payload);
    const location: Fields = { cursor: string(e.cursor), occurredAt: Math.floor(Number(e.occurred_at) / 1000) };
    if (typeof p.task_id === 'string') location.taskId = p.task_id;
    if (e.kind === 'message.committed') {
      location.messageId = p.message_id ?? '';
      location.revision = p.revision ?? '';
      const role = p.role === 'user' ? 'user' : 'agent';
      const parts = records(p.content);
      const text = parts.map(part => {
        if (part.type === 'text') return stringOrEmpty(part.text);
        if (part.type === 'image') return '[Image]';
        if (part.type === 'file') return '[File]';
        if (part.type === 'tool_call' || part.type === 'reasoning') return '';
        return '[Unavailable]';
      }).join('');
      for (const part of parts) if (part.type === 'reasoning' && typeof part.text === 'string') {
        rows.push({ ...location, kind: 'reasoning', text: part.text });
      }
      if (text || !parts.length) rows.push({ ...location, kind: role, text: text || '[Unavailable]' });
    } else if (e.kind === 'tool.changed' || e.kind === 'tool.result') {
      rows.push({ ...location, kind: 'tool', callId: p.call_id ?? '', name: p.name ?? 'Tool',
        status: p.status ?? 'unknown', summary: p.summary ?? '', hasDetail: false });
    } else if (e.kind === 'gap.recorded') rows.push({ ...location, kind: 'unavailable', eventKind: p.code ?? 'gap' });
  }
  return rows;
}
function stringOrEmpty(value: unknown): string { return typeof value === 'string' ? value : ''; }

/** Optional recent-window panel. It never acknowledges an ephemeral UI read as a durable replica. */
export class ExchangePanel {
  readonly revision = 2;
  readonly #client: ExchangeClient;
  readonly #targets = new Map<string, Session>();
  readonly #workspaces = new Map<string, { host: string; workspace: string }>();
  readonly #open = new Map<string, Open>();
  readonly #legacyOpened = new Set<string>();
  #route?: { scope: string; r2: boolean; token: string; changed: boolean };
  constructor(gateway: GatewayTransport, private readonly settings: RemoteUiSettingsController,
    private readonly legacy?: LegacyPanel) {
    this.#client = new ExchangeClient(gateway);
  }
  // Negotiate before discovery. A route cannot silently change under an
  // in-flight command, even after the connection is re-established.
  private async route(discover = false) {
    const session = await this.#client.gateway.connect();
    const scope = dshSubmissionScope(session);
    if (!scope) throw new GatewayError('authentication', 'Missing authenticated endpoint pair');
    const r2 = session.capabilities.includes('host_session_v1_r2');
    if (!session.capabilities.includes('host_session_v1') || (!r2 && !this.legacy)) {
      throw new GatewayError('unsupported_capability', 'Session protocol is unavailable');
    }
    if (this.#route?.scope === scope && this.#route.r2 === r2) return this.#route;
    if (this.#route && !discover) throw this.routeChanged();
    this.#targets.clear();
    this.#workspaces.clear();
    this.#open.clear();
    this.#legacyOpened.clear();
    this.#route = { scope, r2, token: randomUUID(), changed: !!this.#route };
    return this.#route;
  }

  private routeChanged() {
    return new GatewayError('outcome_unknown', 'Session route changed. Refresh the session list and reopen the session.');
  }

  failure(error: unknown): object {
    if (this.#route?.r2 === false && this.legacy) return this.legacy.failure(error);
    return { status: 'error', code: isRecord(error) ? error.code : 'execution_failed',
      message: error instanceof Error ? error.message : 'Host exchange failed' };
  }
  async state(): Promise<Record<string, unknown>> {
    const route = await this.route(true);
    const { scope, r2, token: sessionRoute } = route;
    if (!r2) {
      const state = await this.legacy!.state();
      if (this.#route !== route) throw this.routeChanged();
      return { ...state, sessionRoute };
    }
    const description = await this.#client.call('host.describe', {}, {}, undefined, scope);
    const workspaces = new Map<string, { host: string; workspace: string }>();
    const targets = new Map<string, Session>();
    const groups = [];
    const sessions = [];
    for (const hostInfo of records(description.hosts)) {
      const host = string(hostInfo.host_ref);
      let page: string | undefined;
      const seen = new Set<string>();
      do {
        const data: Fields = await this.#client.call('catalog.list', { host_ref: host },
          { limit: 256, ...(page ? { page } : {}) }, undefined, scope);
        const available = records(data.workspaces);
        for (const w of available) {
          const workspace = string(w.workspace_id);
          const id = JSON.stringify([host, workspace]);
          if (workspaces.has(id)) continue;
          workspaces.set(id, { host, workspace });
          const dirs = Array.isArray(w.directions) ? w.directions : [];
          groups.push({ id, label: host + ' / ' + workspace, canRead: dirs.includes('read'),
            canContinue: dirs.includes('continue'), canCreate: dirs.includes('create') });
        }
        for (const item of records(data.sessions)) {
          const handle = string(item.native_handle);
          const workspace = string(item.workspace_id);
          const dirs = available.find(w => w.workspace_id === workspace)?.directions;
          if (!Array.isArray(dirs) || !dirs.includes('read')) continue;
          const title = stringOrEmpty(item.title) || 'Session';
          targets.set(handle, { host, workspace, handle, title, mode: dirs.includes('continue') ? 'continue' : 'read' });
          sessions.push({ sessionId: handle, title, deviceId: host, workspaceId: JSON.stringify([host, workspace]),
            pending: item.state === 'busy' });
        }
        const next = data.has_more ? string(data.next) : undefined;
        if (next && (seen.has(next) || seen.size >= 4096)) throw new GatewayError('stale_cursor', 'Catalog did not advance');
        if (next) seen.add(next);
        page = next;
      } while (page);
    }
    const settings = await this.settings.read();
    if (this.#route !== route) throw this.routeChanged();
    this.#targets.clear();
    this.#workspaces.clear();
    for (const [k, v] of targets) this.#targets.set(k, v);
    for (const [k, v] of workspaces) this.#workspaces.set(k, v);
    return { sessionRoute, device: { id: scope, label: 'Rovewire', workspaces: groups }, presets: [], settings,
      hostSessions: true, hostStatus: { kind: 'ready' }, sessions };
  }

  async action(body: Record<string, unknown>): Promise<object> {
    const route = await this.route();
    const { scope, r2 } = route;
    // Older callers did not echo a route token. Accept them only until the
    // first route change, never against a newly negotiated reader.
    if (this.#route !== route || ((route.changed || body.sessionRoute !== undefined) && body.sessionRoute !== route.token)) {
      throw this.routeChanged();
    }
    let key = stringOrEmpty(body.sessionId);
    if (!r2) {
      // Legacy readers may cache conversations across catalog refreshes.
      // Only a fresh successful open/create can admit a new binding.
      const opening = body.type === 'open' || body.type === 'create';
      if (route.changed && !opening && !this.#legacyOpened.has(key)) throw this.routeChanged();
      const result = await this.legacy!.action(body);
      if (this.#route !== route) throw this.routeChanged();
      if (route.changed && opening && isRecord(result) && result.status === 'ok' && isRecord(result.summary)) {
        this.#legacyOpened.add(string(result.summary.sessionId));
      }
      return result;
    }
    if (body.type === 'open' || body.type === 'create') {
      let session: Session;
      let opened: Fields;
      if (body.type === 'create') {
        const w = this.#workspaces.get(string(fields(body.selection).workspaceId));
        if (!w) throw new GatewayError('not_found', 'Unknown workspace');
        opened = await this.#client.call('session.create', { host_ref: w.host, workspace_id: w.workspace }, { profile: {} }, undefined, scope);
        key = string(fields(opened.session).session_id);
        session = { ...w, handle: key, title: 'Session', mode: 'continue' };
      } else {
        const selection = this.#targets.get(key);
        if (!selection) throw new GatewayError('not_found', 'Unknown session');
        session = selection;
        opened = await this.#client.call('session.bind', { host_ref: session.host, workspace_id: session.workspace },
          { native_handle: key, mode: session.mode }, undefined, scope);
      }
      const binding = fields(opened.binding);
      const submit = records(fields(binding.profile).features).find(f => f.name === 'message.submit');
      const mode = Array.isArray(submit?.modes) ? string(submit.modes[0]) : 'read';
      const target = { session_id: string(binding.session_id), binding_id: string(binding.binding_id) };
      const live = records(fields(binding.profile).features).some(f => f.name === 'live.baseline');
      const features = new Set(records(fields(binding.profile).features).map(f => string(f.name)));
      const entry: Open = { epoch: string(fields(binding.profile).epoch), features, live, scope, target, session, mode, uploads: new Map(), resources: new Map() };
      if (this.#route !== route) throw this.routeChanged();
      const view = await this.view(key, entry);
      if (this.#route !== route) throw this.routeChanged();
      this.#open.set(key, entry);
      // Keep catalog routing separate from the durable Core session identity.
      return { status: 'ok', view, submissionSessionId: target.session_id, features: [...features], submissionScope: scope,
        summary: { sessionId: key, deviceId: session.host,
        workspaceId: JSON.stringify([session.host, session.workspace]), title: session.title, pending: view.running } };
    }
    const entry = this.#open.get(key);
    if (!entry || scope !== entry.scope) throw new GatewayError('not_found', 'Open the session on this connection');
    if (body.submissionSessionId !== undefined && body.submissionSessionId !== entry.target.session_id) {
      throw this.routeChanged();
    }
    const call = (op: string, fields: Fields, id?: string) => this.#client.call(op, entry.target, fields, id, entry.scope);
    if (body.type === 'sync') return { status: 'ok', view: await this.view(key, entry) };
    if (body.type === 'history') {
      const result = await call('history.page', { before: string(body.before), through: string(body.through), limit: 50 });
      return { status: 'ok', rows: render(records(result.records)), cut: result.cut, next: result.next };
    }
    if (body.type === 'models') return { status: 'ok', ...await call('model.list', body.page ? { page: string(body.page) } : {}) };
    if (body.type === 'inputCandidates') {
      const result = await call('input.candidates', { kind: string(body.kind), query: stringOrEmpty(body.query) });
      return { status: 'ok', candidates: result.candidates };
    }
    if (scope !== body.submissionScope) throw new GatewayError('invalid_request', 'Session endpoints changed');
    if (body.type === 'controls' || body.type === 'interactions') {
      const stateKey = body.type === 'controls' ? 'session.controls' : 'session.interactions';
      const result = await this.#client.call('state.read', entry.target, { keys: [stateKey] }, undefined, scope,
        { profile_epoch: entry.epoch });
      return { status: 'ok', ...result };
    }
    if (body.type === 'control') {
      const op = string(body.operation);
      if (!['interaction.respond', 'attempt.retry', 'session.archive', 'session.clone', 'agent.list', 'agent.start',
        'agent.send', 'agent.interrupt', 'job.list', 'job.cancel', 'plan.update', 'extension.invoke'].includes(op) ||
          !entry.features.has(op)) throw new GatewayError('unsupported_capability', 'Unavailable session control');
      const input = fields(body.input);
      const read = op === 'agent.list' || op === 'job.list';
      const match = op === 'interaction.respond' ? { interaction_revision: string(input.revision) } :
        op === 'plan.update' ? { entity_revision: string(input.revision) } : undefined;
      const result = await this.#client.call(op, entry.target, input, read ? undefined : string(body.requestId), scope,
        { profile_epoch: entry.epoch, ...match });
      return { status: 'ok', ...result };
    }
    if (body.type === 'attachmentChunk') {
      const a = fields(body.attachment);
      const hash = string(a.sha256);
      const data = string(body.data);
      const offset = body.offset;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || data.length > 44000) {
        throw new GatewayError('invalid_request', 'Invalid attachment chunk');
      }
      const kind = string(a.media_type).startsWith('image/') ? 'image' : 'file';
      const tag = JSON.stringify([hash, a.name, a.media_type, a.bytes]);
      if (!entry.uploads.has(tag) && !offset) {
        const result = await call('resource.begin', { kind, media_type: string(a.media_type), bytes: String(a.bytes), name: string(a.name), sha256: hash });
        entry.uploads.set(tag, string(result.upload_id));
      }
      const upload_id = string(entry.uploads.get(tag));
      const chunk_sha256 = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex');
      const write = await call('resource.write', { upload_id, data, offset: String(offset), chunk_sha256 });
      const nextOffset = Number(write.next_offset);
      if (nextOffset === a.bytes) {
        const finished = await call('resource.finish', { upload_id });
        entry.resources.set(tag, string(finished.resource_id));
        entry.uploads.delete(tag);
      }
      return { status: 'ok', nextOffset };
    }
    const id = string(body.requestId);
    if (body.type === 'queueUpdate') {
      const update: Fields = { action: string(body.action), item_id: string(body.itemId) };
      if (body.content !== undefined) update.content = records(body.content);
      return { status: 'ok', ...await this.#client.call('queue.update', entry.target, update, id, entry.scope,
        { entity_revision: string(body.queueRevision) }) };
    }
    if (body.type === 'compact') return { status: 'ok', ...await call('context.compact',
      body.instructions === undefined ? {} : { instructions: string(body.instructions) }, id) };
    if (body.type === 'command') {
      if (body.arguments !== undefined && typeof body.arguments !== 'string') {
        throw new GatewayError('invalid_request', 'Expected text arguments');
      }
      return { status: 'ok', ...await call('command.invoke',
        { command_id: string(body.commandId), arguments: body.arguments ?? '' }, id) };
    }
    if (body.type === 'rename') {
      const result = await call('session.rename', { title: string(body.title) }, id);
      entry.session.title = string(fields(result.session).title);
      return { status: 'ok', ...result };
    }
    if (body.type === 'resume') return { status: 'ok', ...await call('session.resume', {}, id) };
    if (body.type === 'selectModel') return { status: 'ok',
      ...await call('model.select', { scope: 'session', model: fields(body.model) }, id) };
    if (body.type === 'fork') return { status: 'ok',
      ...await call('session.fork', { anchor: fields(body.anchor), allow_migration: false }, id) };
    if (body.type === 'cancel') return { status: 'ok',
      ...await call('attempt.cancel', { attempt_id: string(body.attemptId) }, id) };
    let receipt: Fields;
    if (body.type === 'submit') {
      if (entry.mode === 'read') throw new GatewayError('grant_denied', 'Read-only session');
      const content: Fields[] = [{ id: 'text', type: 'text', text: string(body.prompt) }];
      for (const a of records(body.attachments ?? [])) {
        const tag = JSON.stringify([a.sha256, a.name, a.media_type, a.bytes]);
        content.push({ id: String(content.length), type: string(a.media_type).startsWith('image/') ? 'image' : 'file',
          resource_id: string(entry.resources.get(tag)) });
      }
      const mode = body.mode === undefined ? entry.mode : string(body.mode);
      const match = body.attemptId === undefined ? undefined : { attempt_id: string(body.attemptId) };
      receipt = await this.#client.call('message.submit', entry.target, { client_message_id: id, mode, content }, id, entry.scope, match);
    } else if (body.type === 'recoverTurn') {
      const lookup = await call('request.lookup', { original_request_id: id });
      if (!lookup.found) return { status: 'error', receiptMissing: true, code: 'not_found', message: 'Receipt unavailable' };
      const outcome = fields(lookup.outcome);
      if (outcome.error) {
        const reason = fields(outcome.error);
        return { status: 'error', code: reason.code, message: reason.message, settled: reason.effect === 'none' };
      }
      receipt = outcome;
    } else throw new GatewayError('unsupported_capability', 'Unsupported session operation');
    const state = string(receipt.state);
    if (state === 'outcome_unknown') return { status: 'error', code: state, settled: false, message: state };
    if (['failed', 'cancelled'].includes(state)) return { status: 'error', code: state, settled: true, message: state };
    return { status: 'ok', turnState: state, taskId: receipt.task_id, attemptId: receipt.attempt_id, settled: state === 'completed',
      ...(state === 'queued' ? { admittedOnly: true } : {}) };
  }
  private async view(key: string, entry: Open) {
    const call = (op: string, body: Fields) => this.#client.call(op, entry.target, body, undefined, entry.scope);
    const current = await call('state.read', {});
    const projection = records(current.projections).find(p => p.key === 'session.state');
    const busy = projection?.value === 'busy';
    if (entry.live) {
      // Binding starts the host's live window. After a pause, resume from a fresh
      // baseline rather than replaying deltas collected while drafts were hidden.
      const opening = !entry.preview;
      const preview = entry.preview ??= new SessionPreview();
      try {
        if (opening || (busy && !preview.hasBaseline)) {
          preview.baseline(await call('live.baseline', {}));
        }
        if (busy) {
          preview.apply(await call('live.pull', { ...preview.position, limit: 256 }));
        } else {
          preview.pause();
        }
      } catch (error) {
        preview.pause();
        if (isRecord(error) && ['grant_denied', 'revoked', 'authentication'].includes(String(error.code))) throw error;
      }
    }
    const data = await call('history.page', { limit: 50 });
    const events = records(data.records);
    for (const event of events) {
      if (event.kind === 'message.committed') {
        const message = fields(event.payload);
        entry.preview?.commit(string(message.message_id), stringOrEmpty(message.stream_id));
      }
    }
    const rows = render(events);
    return { kind: 'host', revision: 2, sessionId: key, workspaceId: entry.session.workspace,
      queue: current.queue, queueRevision: current.queue_revision,
      projections: current.projections, pending: current.pending, next: data.next,
      usage: events.filter(e => e.kind === 'usage.reported').map(e => e.payload),
      confirmedCursor: string(data.cut), partial: data.has_more === true, rows, tasks: [], drafts: busy ? entry.preview?.drafts() ?? [] : [], runningTools: [],
      running: busy || projection?.value === 'waiting' };
  }
}
