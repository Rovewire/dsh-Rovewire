import { createHash } from 'node:crypto';

export type Row = Record<string, unknown>;
export function row(v: unknown): v is Row {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function alias(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface LocalExchange {
  method: 'host_exchange';
  revision: 2;
  request_id: string;
  op: string;
  target: { session_id: string; workspace_id: string; binding_id: string };
  if_match?: Row;
  body: Row;
}

export function exchange(value: unknown): LocalExchange {
  if (!row(value) || value.method !== 'host_exchange' || value.revision !== 2 ||
      typeof value.request_id !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.request_id) ||
      typeof value.op !== 'string' || !row(value.target) || !row(value.body) ||
      ![value.target.session_id, value.target.workspace_id, value.target.binding_id]
        .every(s => typeof s === 'string' && s.length && Buffer.byteLength(s) <= 256)) {
    throw new Error('Malformed local exchange');
  }
  return value as unknown as LocalExchange;
}

export class Rejection extends Error {}

export async function respond(x: LocalExchange, run: () => object | Promise<object>): Promise<object> {
  const header = { revision: 2, op: x.op, request_id: x.request_id };
  try {
    return { ...header, result: await run() };
  } catch (err) {
    if (!(err instanceof Rejection)) throw err;
    return { ...header, error: { code: err.message, message: err.message, stage: 'conversion', effect: err.message === 'outcome_unknown' ? 'unknown' : 'none', retryable: false } };
  }
}

// Private connector checkpoint. The remote cursor belongs to the Core view.
// Fix a cut for each scan and check both boundaries on resume.
export function page<T>(x: LocalExchange, entries: readonly T[], project: (item: T) => Row[]): Row {
  const { after, limit } = x.body;
  if (typeof after !== 'string' || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 256) {
    throw new Rejection('invalid_request');
  }
  const [start, sub, end, anchor, head] = after.split('.');
  let i = Number(start);
  let offset = Number(sub ?? '0');
  let cut = Number(end ?? entries.length);
  const digest = (at: number) => at ? alias(x.target.binding_id, entries[at - 1]) : 'empty';
  if (![i, offset, cut].every(n => Number.isSafeInteger(n) && n >= 0) || i > cut || cut > entries.length ||
      (after !== '0' && (digest(i) !== anchor || digest(cut) !== head))) throw new Rejection('stale_cursor');
  if (i === cut) cut = entries.length;
  const records: Row[] = [];
  let bytes = 0;
  const stop = Math.min(cut, i + 1024);
  outer: for (; i < stop; i++) {
    const rows = project(entries[i]!);
    for (; offset < rows.length; offset++) {
      const entry = rows[offset]!;
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > 1024 * 1024 || records.length === limit) {
        if (!records.length) throw new Rejection('payload_too_large');
        break outer;
      }
      records.push(entry);
    }
    offset = 0;
  }
  return { records, next: [i, offset, cut, digest(i), digest(cut)].join('.'), has_more: i < cut };
}

export function usage(id: string, value: Row, fields: Record<string, string>, cache: string): Row {
  const tokens: Row = {};
  for (const [key, target] of Object.entries(fields)) {
    const n = value[key];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) tokens[target] = String(n);
  }
  return { usage_id: alias(id, 'usage'), scope: 'model_call', subject_id: id, aggregation: 'last',
    source: 'host', tokens, accounting: { input_cache: cache, output_reasoning: 'unknown', output_image: 'unknown' } };
}

export function record(key: string, kind: string, entity_id: string, payload: Row, time?: unknown): Row {
  return { key, kind, entity_id, payload,
    ...(typeof time === 'number' && Number.isSafeInteger(time) && time >= 0 ? { occurred_at: String(time) } : {}) };
}

export function gap(key: string, path: string, disposition = 'restricted'): Row {
  return record(key, 'gap.recorded', key, { code: 'adaptation_incomplete', path, disposition,
    required: false, reason: 'Content unavailable for this profile', recoverable: false });
}

export function state(x: LocalExchange, busy: boolean | undefined, watermark: string): Row {
  if (Object.keys(x.body).some(k => k !== 'keys') ||
      (Array.isArray(x.body.keys) && x.body.keys.some(k => k !== 'session.state'))) {
    throw new Rejection('unsupported_capability');
  }
  return { projections: [{ key: 'session.state', revision: watermark,
    value: busy === undefined ? 'unknown' : busy ? 'busy' : 'idle', freshness: busy === undefined ? 'unknown' : 'authoritative' }],
    pending: [], truncated: true };
}
