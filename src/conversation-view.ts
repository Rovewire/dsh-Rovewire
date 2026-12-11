import { isDetailRef, type SessionLogEntry, type SnapshotTask } from './gateway-wire.js';
import { isRecord, type JsonValue } from './json.js';
import type { ReplicaState } from './session-replica.js';

type Location = {
  readonly cursor: number;
  readonly occurredAt: number;
  readonly taskId?: string;
  readonly attemptId?: string;
  readonly stepId?: string;
};

/** Plain-text values for the host's native Conversation rows. */
export type ConversationRow = Location & (
  | { readonly kind: 'user' | 'reasoning' | 'agent'; readonly text: string }
  | { readonly kind: 'task' | 'attempt' | 'step'; readonly status: string }
  | { readonly kind: 'tool'; readonly name: string; readonly operation?: string;
      readonly status: string; readonly summary: string; readonly hasDetail: boolean }
  | { readonly kind: 'host'; readonly host: string; readonly name: string }
  | { readonly kind: 'artifact'; readonly name: string; readonly hasDetail: boolean }
  | { readonly kind: 'unavailable'; readonly eventKind: string }
);

export interface ConversationView {
  readonly confirmedCursor: number;
  readonly rows: readonly ConversationRow[];
  readonly tasks: readonly SnapshotTask[];
}

const INLINE_SUMMARY_MAX_BYTES = 1024;

function summaryText(value: JsonValue | undefined): string {
  if (value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const bytes = Buffer.from(text);
  return bytes.length <= INLINE_SUMMARY_MAX_BYTES ? text : '[Summary exceeds inline limit]';
}

export function detailId(entry: SessionLogEntry | undefined): string | undefined {
  if (entry === undefined || (entry.event_kind !== 'tool_call' && entry.event_kind !== 'artifact_ref')) return;
  const payload = entry.payload;
  if (isRecord(payload) && isDetailRef(payload.detail_ref)) return payload.detail_ref;
}

function presentEntry(entry: SessionLogEntry): ConversationRow | undefined {
  const location: Location = {
    cursor: entry.session_cursor,
    occurredAt: entry.occurred_at,
    ...(entry.task_id === undefined ? {} : { taskId: entry.task_id }),
    ...(entry.attempt_id === undefined ? {} : { attemptId: entry.attempt_id }),
    ...(entry.step_id === undefined ? {} : { stepId: entry.step_id }),
  };
  const data = isRecord(entry.payload) ? entry.payload : {};
  switch (entry.event_kind) {
    case 'user_input':
    case 'reasoning_text':
    case 'agent_output': {
      const kind = entry.event_kind === 'user_input' ? 'user' : entry.event_kind === 'agent_output' ? 'agent' : 'reasoning';
      if (typeof data.text === 'string') return { ...location, kind, text: data.text };
      break;
    }
    case 'task_state':
    case 'attempt_state':
    case 'step_state': {
      const kind = entry.event_kind === 'task_state' ? 'task' : entry.event_kind === 'attempt_state' ? 'attempt' : 'step';
      const status = entry.event_kind === 'attempt_state' ? data.outcome : data.state;
      if (typeof status === 'string') return { ...location, kind, status };
      break;
    }
    case 'tool_call':
      if (typeof data.name === 'string' && typeof data.status === 'string') {
        return {
          ...location,
          kind: 'tool',
          name: data.name,
          ...(typeof data.operation === 'string' ? { operation: data.operation } : {}),
          status: data.status,
          summary: summaryText(data.summary as JsonValue | undefined),
          hasDetail: detailId(entry) !== undefined,
        };
      }
      break;
    case 'host.event':
      if (data.render_hint === 'omit' || typeof data.host !== 'string' || typeof data.event !== 'string') return;
      return { ...location, kind: 'host', host: data.host, name: data.event };
    case 'artifact_ref':
      if (typeof data.name === 'string') {
        return { ...location, kind: 'artifact', name: data.name, hasDetail: detailId(entry) !== undefined };
      }
      break;
  }
  return { ...location, kind: 'unavailable', eventKind: entry.event_kind };
}

export function presentConversation(state: ReplicaState | null): ConversationView {
  const rows: ConversationRow[] = [];
  for (const entry of state?.entries ?? []) {
    const row = presentEntry(entry);
    if (row !== undefined) rows.push(row);
  }
  return { rows, tasks: state?.tasks ?? [], confirmedCursor: state?.confirmedCursor ?? 0 };
}
