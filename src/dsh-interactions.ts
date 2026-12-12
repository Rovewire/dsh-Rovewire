import { randomUUID } from 'node:crypto';
import { alias, Rejection, row, type LocalExchange, type Row } from './session-exchange.js';

interface Owner {
  key: string;
  until: number;
}
type Listener = (request: Row, next: () => Promise<unknown>) => Promise<unknown>;
type Pending = { owner: Owner; view: Row; finish(answer?: unknown): void; verify(): boolean };

function invalid(): never { throw new Rejection('invalid_request'); }
function questions(request: Row): Row[] | undefined {
  if (!Array.isArray(request.questions) || !request.questions.length || request.questions.length > 32) return;
  const result: Row[] = [];
  for (const q of request.questions) {
    // Permission cards with persistent choices and timed claims stay with their native owner.
    if (!row(q) || typeof q.id !== 'string' || !q.id || typeof q.question !== 'string' || q.intent !== undefined ||
        result.some(v => v.id === q.id) || (q.options !== undefined && !Array.isArray(q.options))) return;
    const options: Row[] = [];
    for (const item of q.options ?? []) {
      if (!row(item) || typeof item.label !== 'string' || options.some(v => v.label === item.label)) return;
      options.push({ id: String(options.length), label: item.label,
        ...(typeof item.description === 'string' ? { description: item.description } : {}) });
    }
    result.push({ id: q.id, text: q.question, multiple: q.multiSelect === true, allow_custom: true, options,
      ...(typeof q.detail === 'string' ? { detail: q.detail } : {}), ...(typeof q.header === 'string' ? { header: q.header } : {}) });
  }
  return result;
}

function answer(view: Row, body: Row): unknown {
  if (body.value !== undefined) return invalid();
  if (view.kind === 'approval') {
    if (body.answers !== undefined) return invalid();
    if (body.decision === 'allow_once') return 'allowed-once';
    if (body.decision === 'reject') return 'rejected';
    if (body.decision === 'cancel') return 'cancelled';
    return invalid();
  }
  if (body.decision !== undefined) return invalid();
  const qs = view.questions as Row[];
  const answers = body.answers;
  if (!Array.isArray(answers) || answers.length !== qs.length) return invalid();
  return { answers: qs.map(q => {
    const a = answers.find(v => row(v) && v.id === q.id);
    if (!row(a) || !Object.keys(a).every(k => ['id','selected_ids','custom'].includes(k)) ||
        !Array.isArray(a.selected_ids) || new Set(a.selected_ids).size !== a.selected_ids.length ||
        (a.custom !== undefined && (typeof a.custom !== 'string' || !a.custom.trim()))) return invalid();
    const count = a.selected_ids.length + Number(a.custom !== undefined);
    if (!count || (!q.multiple && count > 1)) return invalid();
    return { id: q.id, selected: a.selected_ids.map(id => {
      const option = (q.options as Row[]).find(o => o.id === id);
      if (!option) return invalid();
      return option.label;
    }), ...(a.custom !== undefined ? { custom: a.custom } : {}) };
  }) };
}

/** One short exclusive response lease per session, acquired only by an explicit authorized read. */
export class DshInteractions {
  private owners = new Map<string, Owner>();
  private pending = new Map<string, Pending>();
  constructor(private current: (id: string) => unknown) {}

  listen(kind: 'approval' | 'question'): Listener {
    return async (req, next) => {
      const agent = req.agent;
      const id = row(agent) && row(agent.session) ? agent.session.id : undefined;
      if (typeof id !== 'string' || this.current(id) !== agent) return next();
      const owner = this.owners.get(id);
      if (!owner || owner.until <= Date.now() || this.pending.size >= 64 || (row(req.wait) && req.wait.timed)) return next();
      const signal = req.signal instanceof AbortSignal ? req.signal : undefined;
      if (signal?.aborted) return next();
      const qs = kind === 'question' ? questions(req) : undefined;
      if (kind === 'question' ? !qs : typeof req.toolName !== 'string') return next();
      const handle = randomUUID();
      const deadline = owner.until;
      const view: Row = { interaction_id: handle, revision: '1', kind, state: 'open', deadline: String(deadline),
        scope: { duration: 'once', ...(kind === 'approval' ? { tool: req.toolName, actions: ['allow_once','reject','cancel'] } : {}) },
        ...(qs ? { questions: qs } : {}),
        ...(typeof req.reason === 'string' ? { reason: req.reason } : {}),
        ...(row(req.displayReason) && typeof req.displayReason.en === 'string' ? { display_reason: req.displayReason.en } : {}),
        ...(typeof req.callId === 'string' ? { call_id: alias(owner.key, req.callId) } : {}) };
      if (Buffer.byteLength(JSON.stringify(view)) > 32768) return next();
      return new Promise<unknown>((resolve, reject) => {
        const expire = () => finish();
        const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
        timer.unref();
        const finish = (value?: unknown) => {
          if (!this.pending.delete(handle)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', expire);
          if (value !== undefined) resolve(value);
          else if (kind === 'approval') resolve('cancelled');
          else reject(new Error('Question withdrawn'));
        };
        this.pending.set(handle, { owner, view, finish, verify: () =>
          !signal?.aborted && Date.now() < deadline && this.current(id) === agent && this.owners.get(id) === owner });
        signal?.addEventListener('abort', expire, { once: true });
      });
    };
  }

  read(peer: string, x: LocalExchange): Row[] {
    const key = alias(peer, x.target.binding_id);
    const id = x.target.session_id;
    for (const [k, o] of this.owners) if (o.until <= Date.now()) {
      this.owners.delete(k);
      for (const p of this.pending.values()) if (p.owner === o) p.finish();
    }
    const owner = this.owners.get(id) ?? { key, until: 0 };
    if (owner.key !== key) throw new Rejection('session_busy');
    if (!this.owners.has(id) && this.owners.size >= 64) throw new Rejection('rate_limited');
    owner.until = Date.now() + 60000;
    this.owners.set(id, owner);
    return [...this.pending.values()].filter(p => p.owner === owner && p.verify()).map(p => p.view);
  }

  respond(peer: string, x: LocalExchange) {
    const id = x.body.interaction_id;
    const p = typeof id === 'string' ? this.pending.get(id) : undefined;
    if (!p || p.owner.key !== alias(peer, x.target.binding_id) || p.owner !== this.owners.get(x.target.session_id) ||
        p.owner.until <= Date.now() || !p.verify()) throw new Rejection('interaction_expired');
    if (x.body.revision !== p.view.revision) throw new Rejection('stale_revision');
    const value = answer(p.view, x.body);
    p.finish(value);
    return { receipt: { receipt_id: x.request_id, entity_id: id, state: 'completed' } };
  }

  close() {
    this.owners.clear();
    for (const p of this.pending.values()) p.finish();
  }
}
