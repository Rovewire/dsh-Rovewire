import { alias, Rejection, row, type LocalExchange, type Row } from './session-exchange.js';

type Text = { type: 'text'; text: string };
type Action = { kind: 'edit'; content: Text[] } | { kind: 'remove' | 'steer' };
type Sample = { running: boolean; pendingInput?: string[]; queue?: unknown[] | null };
export interface QueueController {
  state(request: { sessionId: string }, signal: AbortSignal): Promise<Sample>;
  updateQueue?(request: { sessionId: string; itemId: string; action: Action }): Promise<{ accepted: boolean }>;
}

function snapshot(binding: string, sample: Sample) {
  const ids = new Map<string, string>();
  const queue: Row[] = [];
  let bytes = 0;
  for (const item of sample.queue ?? []) {
    // Context injections and locally authored entries without a user RPC are private.
    if (!row(item) || typeof item.rpcId !== 'string' || !item.rpcId ||
        (item.placement !== 'queued' && item.placement !== 'steering')) continue;
    if (typeof item.id !== 'string' || !item.id || !Array.isArray(item.content)) throw new Rejection('adaptation_incomplete');
    if (!item.content.length || !item.content.every(p => row(p) && p.type === 'text' && typeof p.text === 'string')) continue;
    const id = alias(binding, 'queue', item.id);
    if (ids.has(id)) throw new Rejection('adaptation_incomplete');
    if (ids.size >= 256 || item.content.length > 256) throw new Rejection('payload_too_large');
    ids.set(id, item.id);
    const content = item.content.map((part: Text, i) => {
      bytes += Buffer.byteLength(part.text) + 128;
      if (bytes > 256 * 1024) throw new Rejection('payload_too_large');
      return { id: alias(id, i), type: 'text', text: part.text };
    });
    queue.push({ queue_id: id, placement: item.placement === 'queued' ? 'next_turn' : 'next_step', content });
  }
  return { ids, queue, proof: alias(binding, queue) };
}

export function readQueue(binding: string, sample: Sample): Row {
  if (!sample.queue) return { queue: null };
  const { queue, proof } = snapshot(binding, sample);
  return { queue, queue_proof: proof };
}

const updating = new WeakMap<QueueController, Set<string>>();
export async function updateQueue(controller: QueueController, x: LocalExchange, signal: AbortSignal): Promise<Row> {
  const { session_id: sessionId, binding_id: binding } = x.target;
  const { action: kind, item_id: id, content } = x.body;
  if (!controller.updateQueue) throw new Rejection('unsupported_capability');
  if (typeof id !== 'string' || !row(x.if_match) || typeof x.if_match.head !== 'string') throw new Rejection('invalid_request');
  let action: Action;
  if (kind === 'edit' && Array.isArray(content)) {
    const parts = content.map((part): Text => {
      if (!row(part) || part.type !== 'text' || typeof part.text !== 'string') throw new Rejection('unsupported_semantics');
      return { type: 'text', text: part.text };
    });
    if (!parts.some(p => p.text.trim())) throw new Rejection('invalid_request');
    action = { kind, content: parts };
  } else if ((kind === 'remove' || kind === 'steer') && content === undefined) {
    action = { kind };
  } else throw new Rejection('unsupported_semantics');
  const busy = updating.get(controller) ?? new Set<string>();
  updating.set(controller, busy);
  if (busy.has(sessionId)) throw new Rejection('session_busy');
  busy.add(sessionId);
  try {
    const sample = await controller.state({ sessionId }, signal);
    const { ids, proof, queue } = snapshot(binding, sample);
    const itemId = ids.get(id);
    if (!itemId || proof !== x.if_match.head) throw new Rejection('stale_revision');
    if (kind === 'steer' && (!sample.running || !queue.some(q => q.queue_id === id && q.placement === 'next_turn'))) {
      throw new Rejection('session_busy');
    }
    signal.throwIfAborted();
    let ack;
    try {
      ack = await controller.updateQueue({ sessionId, itemId, action });
    } catch (e) {
      if (row(e) && e.code === 'session/queue-item-not-found') throw new Rejection('stale_revision');
      if (row(e) && e.code === 'session/steer-unavailable') throw new Rejection('session_busy');
      throw new Rejection('outcome_unknown');
    }
    try {
      if (ack.accepted !== true) throw new Rejection('outcome_unknown');
      const after = readQueue(binding, await controller.state({ sessionId }, signal));
      if (!after.queue) throw new Rejection('outcome_unknown');
      return { action: kind, receipt: { receipt_id: x.request_id, state: 'completed', entity_id: id }, ...after };
    } catch { throw new Rejection('outcome_unknown'); }
  } finally { busy.delete(sessionId); }
}
