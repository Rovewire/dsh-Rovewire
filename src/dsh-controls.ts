import { setTimeout as delay } from 'node:timers/promises';
import { alias, row, Rejection, type LocalExchange, type Row } from './session-exchange.js';

type Event = { seq: number; type: string; data: unknown };
type Agent = { status: string; session: { id: string; seq: number; snapshotEvents(offset: number): Event[]; append(type: string, data: object): Event } };
export interface Services {
  agents?: { get(id: string): Agent | undefined };
  workspaceController?: {
    archiveSession(input: object): Promise<{ archivedSessionIds: string[] }>;
    unarchiveSession(input: object): Promise<{ archivedSessionIds: string[] }>;
  };
  jobController?: {
    list(input: object, signal: AbortSignal): AsyncIterable<{ type: string; jobs: Row[] }>;
    kill(input: object): { outcome: string };
  };
  subagents?: {
    listDescendants(root: string, signal: AbortSignal): Promise<Row[]>;
    startActivation(input: object): Promise<{ childId: string; name: string; result: Promise<unknown> }>;
    prompt(input: object, signal: AbortSignal): Promise<{ messageId: string }>;
    interruptByUser(id: string): { accepted: boolean };
  };
  sessionController: {
    cancel?(input: { sessionId: string }): { accepted: boolean };
    projections?(input: object, signal: AbortSignal): Promise<{ kind: string; asOfSeq: number; values: Row } | null>;
    fork?(input: object): Promise<{ sessionId: string }>;
    prompt(input: object, signal: AbortSignal): Promise<{ accepted: boolean }>;
  };
}

function check(value: unknown, code = 'invalid_request'): asserts value {
  if (!value) throw new Rejection(code);
}
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && !!value.trim() && Buffer.byteLength(value) <= max;
}
function parts(content: unknown) {
  check(Array.isArray(content) && content.length && content.length <= 128);
  const ids = new Set<string>();
  return content.map(p => {
    check(row(p) && Object.keys(p).length === 3 && text(p.id, 256) && !ids.has(p.id) &&
      p.type === 'text' && text(p.text, 32768), 'unsupported_semantics');
    ids.add(p.id);
    return { type: 'text', text: p.text };
  });
}
function paginate(items: Row[], key: string, token: unknown) {
  const stamp = alias(key, items);
  const start = token === undefined ? 0 : Number(String(token).split('.')[0]);
  check(Number.isSafeInteger(start) && start >= 0 && start <= items.length &&
    (token === undefined || token === String(start) + '.' + stamp), 'stale_cursor');
  const next = start + 64;
  return { [key]: items.slice(start, next), has_more: next < items.length,
    ...(next < items.length ? { next: String(next) + '.' + stamp } : {}) };
}
function plan(binding: string, events: Event[]) {
  let revision = 1;
  let items: unknown[] = [];
  for (const event of events) {
    if (event.type === 'turn/start') { items = []; revision++; }
    if (event.type === 'todo/write') {
      check(row(event.data) && Array.isArray(event.data.todos), 'adaptation_incomplete');
      items = event.data.todos;
      revision++;
    }
  }
  return { plan_id: alias(binding, 'todos'), revision: String(revision), items: items.map(item => {
    check(row(item) && typeof item.content === 'string' && typeof item.status === 'string', 'adaptation_incomplete');
    return { text: item.content, state: item.status };
  }) };
}
function head(binding: string, events: Event[]) {
  const last = events.at(-1);
  if (!last || last.seq !== events.length - 1) return undefined;
  return { kind: 'head', ref: alias(binding, 'head', last.seq, last.type), boundary: 'at-head', revision: '1' };
}
function activeTurn(host: Services, x: LocalExchange, events: Event[]) {
  const agent = host.agents?.get(x.target.session_id);
  if (!host.sessionController.cancel || agent?.status !== 'running' || agent.session.seq !== events.length ||
      agent.session.id !== x.target.session_id || typeof agent.session.snapshotEvents !== 'function') return;
  const start = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end');
  if (start?.type !== 'turn/start' || !row(start.data) || !Number.isSafeInteger(start.data.turn)) return;
  return { agent, turn: start.data.turn, id: alias(x.target.binding_id, 'turn', start.seq, start.data.turn) };
}
async function retryId(host: Services, x: LocalExchange, events: Event[], signal: AbortSignal) {
  const projection = await host.sessionController.projections?.({ sessionId: x.target.session_id }, signal);
  if (projection?.kind !== 'sequenced' || projection.asOfSeq !== events.at(-1)?.seq) return;
  const ending = projection.values.conversationContinuation;
  if (typeof ending !== 'number' || events[ending]?.type !== 'turn/end') return;
  for (let i = ending - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'assistant/attempt') return alias(x.target.binding_id, 'failed', i, ending);
    if (['turn/start', 'step/start', 'assistant/message'].includes(event.type)) break;
  }
  return;
}

export async function controlState(host: Services, x: LocalExchange, events: Event[], signal: AbortSignal) {
  const grants = x.body.control_grants;
  check(Array.isArray(grants), 'grant_denied');
  return {
    ...(grants.includes('attempt.cancel') ? { active_attempt_id: activeTurn(host, x, events)?.id } : {}),
    ...(grants.includes('plan.update') ? { plan: plan(x.target.binding_id, events) } : {}),
    ...(grants.includes('session.clone') ? { head: head(x.target.binding_id, events) } : {}),
    ...(grants.includes('attempt.retry') ? { retry_attempt_id: await retryId(host, x, events, signal) } : {})
  };
}

const applying = new WeakSet<Agent>();
export async function control(host: Services, x: LocalExchange, events: Event[], signal: AbortSignal,
  lifetime: AbortSignal, requestId: string): Promise<Row> {
  const { session_id: sessionId, binding_id: binding } = x.target;
  const { body, op } = x;
  const receipt = (state: string, entity_id?: string) => ({ receipt_id: x.request_id, state, entity_id });
  const owned = () => {
    const agent = host.agents?.get(sessionId);
    check(agent?.session.id === sessionId && agent.session.seq === events.length, 'stale_revision');
    return agent;
  };
  if (op === 'session.archive') {
    const wc = host.workspaceController;
    check(wc, 'unsupported_capability');
    let result;
    try {
      result = body.archived ? await wc.archiveSession({ sessionId, stopActivity: false }) : await wc.unarchiveSession({ sessionId });
    } catch (e) {
      if (row(e) && e.code === 'workspace/session-active') throw new Rejection('session_busy');
      throw new Rejection('outcome_unknown');
    }
    check(result.archivedSessionIds.includes(sessionId) === body.archived, 'outcome_unknown');
    return { receipt: receipt('completed'), session: { archived: body.archived, state: 'unknown' } };
  }
  if (op === 'session.clone') {
    check(host.sessionController.fork, 'unsupported_capability');
    const expected = head(binding, events);
    check(row(body.anchor) && expected && body.anchor.ref === expected.ref && body.anchor.revision === expected.revision &&
      body.anchor.kind === 'head' && body.anchor.boundary === 'at-head', 'stale_revision');
    const child = await host.sessionController.fork({ sessionId, atSeq: events.length - 1, allowMigration: false });
    check(text(child.sessionId, 128) && child.sessionId !== sessionId, 'outcome_unknown');
    return { native_session_id: child.sessionId };
  }
  if (op === 'attempt.cancel') {
    const current = activeTurn(host, x, events);
    check(current && current.id === body.attempt_id, 'stale_revision');
    const offset = events.length;
    signal.throwIfAborted();
    // The native controller selects and interrupts synchronously in this same JS turn.
    try {
      check(host.sessionController.cancel!({ sessionId }).accepted, 'outcome_unknown');
      for (let i = 0; i < 80; i++) {
        const end = current.agent.session.snapshotEvents(offset).find(e => e.type === 'turn/end' || e.type === 'turn/start');
        if (end) {
          check(end.type === 'turn/end' && row(end.data) && end.data.turn === current.turn &&
            row(end.data.reason) && end.data.reason.kind === 'aborted' && row(end.data.reason.reason) &&
            end.data.reason.reason.kind === 'user', 'outcome_unknown');
          return { receipt_id: x.request_id, state: 'cancelled', attempt_id: current.id,
            evidence: { attempt_id: current.id, agent_settled_aborted: true } };
        }
        await delay(25, undefined, { signal });
      }
    } catch { throw new Rejection('outcome_unknown'); }
    throw new Rejection('outcome_unknown');
  }
  if (op === 'attempt.retry') {
    check(text(body.attempt_id, 256) && body.attempt_id === await retryId(host, x, events, signal), 'stale_revision');
    const agent = owned();
    check(!applying.has(agent) && agent.status !== 'running', 'session_busy');
    applying.add(agent);
    try {
      const result = await host.sessionController.prompt({ sessionId, requestId, content: [], mode: 'queue' }, signal);
      check(result.accepted === true, 'outcome_unknown');
      return { receipt: receipt('queued', body.attempt_id), predecessor_attempt_id: body.attempt_id };
    } catch (e) {
      if (row(e) && e.code === 'session/agent-busy') throw new Rejection('session_busy');
      throw new Rejection('outcome_unknown');
    } finally { applying.delete(agent); }
  }
  if (op === 'plan.update') {
    const previous = plan(binding, events);
    check(previous.revision === body.revision, 'stale_revision');
    const target = body.plan;
    check(row(target) && Object.keys(target).every(k => ['plan_id', 'items'].includes(k)) &&
      target.plan_id === previous.plan_id && Array.isArray(target.items) && target.items.length <= 128);
    const unique = new Set<string>();
    let active = 0;
    const todos = target.items.map(i => {
      check(row(i) && Object.keys(i).length === 2 && text(i.text, 4096) && i.text.trim() === i.text &&
        !unique.has(i.text) && typeof i.state === 'string' && ['pending','in_progress','completed'].includes(i.state));
      unique.add(i.text);
      if (i.state === 'in_progress') active++;
      return { content: i.text, status: i.state };
    });
    check(active <= 1);
    const agent = owned();
    const expected = events.length;
    const event = agent.session.append('todo/write', { todos });
    check(event.type === 'todo/write' && event.seq === expected, 'outcome_unknown');
    return { receipt: receipt('completed', previous.plan_id),
      plan: { ...previous, revision: String(Number(previous.revision) + 1), items: target.items } };
  }
  if (op === 'job.list' || op === 'job.cancel') {
    const service = host.jobController;
    check(service, 'unsupported_capability');
    const stop = new AbortController();
    const stream = service.list({ sessionId }, AbortSignal.any([signal, stop.signal]))[Symbol.asyncIterator]();
    let jobs: Row[];
    try {
      const frame = await stream.next();
      check(!frame.done && frame.value.type === 'rows' && Array.isArray(frame.value.jobs), 'adaptation_incomplete');
      jobs = frame.value.jobs.filter((j: Row) => j.owner === sessionId);
    } finally { stop.abort(); await stream.return?.(); }
    const rows = jobs.map(j => {
      check(text(j.id, 256) && text(j.kind, 256) && typeof j.status === 'string' &&
        ['running','stopping','completed','killed','failed'].includes(j.status), 'adaptation_incomplete');
      return { job_id: alias(binding, 'job', j.id, j.startedAt), kind: j.kind, state: j.status,
        ...(text(j.progress, 512) ? { progress: j.progress } : {}) };
    });
    if (op === 'job.list') return paginate(rows, 'jobs', body.page);
    const i = rows.findIndex(j => j.job_id === body.job_id);
    check(i >= 0, 'not_found');
    signal.throwIfAborted();
    const result = service.kill({ sessionId, jobId: jobs[i]!.id });
    check(['requested','already-finished'].includes(result.outcome), 'outcome_unknown');
    return { receipt: receipt(result.outcome === 'requested' ? 'accepted' : 'completed', rows[i]!.job_id),
      outcome: result.outcome };
  }
  const service = host.subagents;
  check(service, 'unsupported_capability');
  const childId = (id: string) => alias(binding, 'agent', id);
  if (op === 'agent.start') {
    const profile = body.profile;
    check(row(profile) && Object.keys(profile).every(k => ['label','name'].includes(k)) && text(profile.label, 256) &&
      (profile.name === undefined || (text(profile.name, 32) && /^[a-z][a-z0-9-]*$/.test(profile.name) && profile.name !== 'lead')),
    'unsupported_semantics');
    const prompt = parts(body.content);
    const instance = await service.startActivation({ provider: 'spawn', parent: owned(), label: profile.label,
      ...(profile.name ? { name: profile.name } : {}), prompt, signal: lifetime, delivery: 'parent' });
    void instance.result.catch(() => undefined);
    check(text(instance.childId, 256) && instance.childId !== sessionId, 'outcome_unknown');
    const agent_id = childId(instance.childId);
    return { receipt: receipt('accepted', agent_id), agent: { agent_id, label: profile.label, state: 'accepted' } };
  }
  const descendants = await service.listDescendants(sessionId, signal);
  const direct = descendants.filter(d => d.parentId === sessionId && d.kind === 'child' && d.depth === 1 &&
    text(d.id, 256) && d.id !== sessionId && d.mode === 'continuable');
  const rows = direct.map(d => ({ agent_id: childId(String(d.id)), state: d.activity === 'running' ? 'resident' : 'inactive',
    ...(text(d.label, 256) ? { label: d.label } : {}) }));
  if (op === 'agent.list') return { ...paginate(rows, 'agents', body.page), truncated: direct.length !== descendants.length };
  const index = rows.findIndex(r => r.agent_id === body.agent_id);
  check(index >= 0, 'not_found');
  signal.throwIfAborted();
  const id = String(direct[index]!.id);
  if (op === 'agent.send') {
    const result = await service.prompt({ childSessionId: id, requestId, delivery: 'queue', content: parts(body.content) }, signal);
    check(text(result.messageId, 256), 'outcome_unknown');
    return { receipt: receipt('queued', rows[index]!.agent_id), message_id: alias(binding, id, result.messageId) };
  }
  check(op === 'agent.interrupt', 'unsupported_capability');
  check(service.interruptByUser(id).accepted === true, 'outcome_unknown');
  return { receipt: receipt('accepted', rows[index]!.agent_id) };
}
