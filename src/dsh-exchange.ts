import { alias, gap, record, row, usage, type Row } from './session-exchange.js';

export function projectDsh(scope: string, event: { seq: number; time?: number; type: string; data: unknown }): Row[] {
  const { type, data, time } = event;
  if (!row(data)) return [];
  const key = alias(scope, event.seq, type);
  const ref = (kind: string, id: unknown) => alias(scope, kind, id);
  const rows: Row[] = [];
  if (type === 'user/message' || type === 'assistant/message') {
    const m = type === 'user/message' ? data : data.message;
    const user = type === 'user/message';
    if (!row(m) || !row(m.source) || m.source.kind !== (user ? 'user' : 'model') ||
        m.role !== (user ? 'user' : 'assistant') || typeof m.id !== 'string' || !Array.isArray(m.content)) return [];
    const id = ref('message', m.id);
    const content: Row[] = [];
    m.content.forEach((part, index) => {
      const block = alias(id, index);
      if (row(part) && part.type === 'text' && typeof part.text === 'string') {
        content.push({ id: block, type: 'text', text: part.text });
      } else if (!user && row(part) && part.type === 'tool-call' && typeof part.id === 'string') {
        content.push({ id: block, type: 'tool_call', call_id: ref('call', part.id) });
      } else if (row(part) && (part.type === 'image' || part.type === 'file')) {
        const resource_id = alias(block, 'media');
        content.push({ id: block, type: part.type, resource_id, availability: ['restricted'] });
        rows.push(record(resource_id, 'resource.changed', resource_id, { resource_id, kind: part.type,
          media_type: 'application/octet-stream', availability: 'restricted' }, time));
      } else {
        rows.push(gap(block, '/content/' + index));
      }
    });
    const message: Row = { message_id: id, revision: '1', role: m.role, source: { kind: m.source.kind },
      status: 'committed', content };
    if (!user && typeof m.source.model === 'string') {
      message.model = { model_id: m.source.model, ...(typeof m.source.provider === 'string' ? { provider: m.source.provider } : {}) };
    }
    if (!user && data.interrupted === true) message.finish = 'interrupted';
    const u = m.usage ?? data.usage;
    if (!user && row(u)) {
      const sample = usage(id, u, { inputTokens: 'input', outputTokens: 'output', totalTokens: 'total',
        cacheReadTokens: 'cache_read', cacheWriteTokens: 'cache_write', reasoningTokens: 'reasoning' }, 'unknown');
      message.usage_ids = [sample.usage_id];
      rows.push(record(String(sample.usage_id), 'usage.reported', String(sample.usage_id), sample, time));
    }
    rows.push(record(key, 'message.committed', id, message, time));
  } else if (type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
    const call_id = ref('call', data.callId);
    rows.push(record(key, 'tool.changed', call_id, { call_id, name: data.name, status: 'running', arguments_state: 'withheld' }, time));
  } else if (type === 'tool/result' && row(data.message) && typeof data.message.toolCallId === 'string') {
    const result_id = ref('result', data.message.id ?? key);
    rows.push(record(key, 'tool.result', result_id, { result_id, call_id: ref('call', data.message.toolCallId),
      status: data.message.isError === true ? 'failed' : 'completed', content: [], availability: ['restricted'] }, time));
  } else if ((type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') &&
      typeof data.subCallId === 'string' && typeof data.rootCallId === 'string' && typeof data.parentCallId === 'string') {
    const call_id = ref('call', data.subCallId);
    const links = { call_id, root_call_id: ref('call', data.rootCallId), parent_call_id: ref('call', data.parentCallId) };
    if (type === 'tool/ptc-dispatch-start') {
      rows.push(record(key, 'tool.changed', call_id, { ...links, name: data.name, status: 'running', arguments_state: 'withheld' }, time));
    } else {
      rows.push(record(key, 'tool.result', key, { ...links, result_id: key, status: data.isError ? 'failed' : 'completed',
        content: [], availability: ['restricted'] }, time));
    }
  } else if (['turn/start', 'turn/end', 'step/start', 'step/end'].includes(type)) {
    const name = type.startsWith('step') ? 'step' : 'native_turn';
    const entity = ref(name, [data.turn, data.step]);
    rows.push(record(key, 'projection.changed', entity, { key: name, revision: String(event.seq + 1),
      freshness: 'cached', value: { id: entity, phase: type.endsWith('start') ? 'started' : 'ended' } }, time));
  } else {
    const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;
    const label = (v: unknown) => typeof v === 'string' && v.length <= 256 && !/[\u0000-\u001f]/.test(v) ? v : undefined;
    const update = (name: string, value: Row, native?: unknown) => {
      const id = ref(name, native ?? 'session');
      rows.push(record(key, 'projection.changed', id, { key: name, revision: String(event.seq + 1),
        freshness: 'cached', value: { id, ...value } }, time));
    };
    switch (type) {
      case 'session/title': update('session.title', { title: label(data.title) }); break;
      case 'model/selection': update('model', { provider: label(data.provider), model_id: label(data.model),
        effort: label(data.reasoningEffort), source: 'effective' }); break;
      case 'request/context': update('context', { provider: label(data.provider), model_id: label(data.model),
        context_window: count(data.contextWindow) }); break;
      case 'agent-preset/selected': update('preset', { preset: label(data.agentPreset) }); break;
      case 'plan/mode': if (typeof data.active === 'boolean') update('plan.mode', { active: data.active }); break;
      case 'team/mode': if (typeof data.enabled === 'boolean') update('team.mode', { enabled: data.enabled }); break;
      case 'llm/retry': case 'llm/retry-started':
        update('retry', { phase: type === 'llm/retry' ? 'scheduled' : 'started', retry: count(data.retry),
          delay_ms: count(data.delayMs), max_retries: count(data.maxRetries), provider: label(data.provider),
          step_id: ref('step', [data.turn, data.step]) }, data.retryId);
        break;
      case 'command/run': case 'command/done':
        update('command', { phase: type === 'command/run' ? 'started' : 'ended', name: label(data.name),
          outcome: label(data.kind) }, data.commandId);
        break;
      case 'compaction/start': case 'compaction/summary': case 'compaction/end': case 'compaction/prune':
        update('compaction', { phase: type.split('/')[1], shadowed_tokens: count(data.shadowedTokenCount),
          ...(data.sourceCommandId ? { command_id: ref('command', data.sourceCommandId) } : {}),
          ...(data.error ? { status: 'failed' } : {}), ...(data.summary ? { summary_availability: 'restricted' } : {}) },
          data.compactionId ?? key);
        if (row(data.usage)) {
          const sample = usage(key, data.usage, { inputTokens: 'input', outputTokens: 'output', totalTokens: 'total',
            cacheReadTokens: 'cache_read', cacheWriteTokens: 'cache_write', reasoningTokens: 'reasoning' }, 'unknown');
          sample.scope = 'model_call';
          rows.push(record(String(sample.usage_id), 'usage.reported', String(sample.usage_id), sample, time));
        }
        break;
      case 'job/registered': case 'job/settled':
        update('job', { phase: type === 'job/registered' ? 'registered' : 'settled', kind: label(data.kind),
          started_at: count(data.startedAt), finished_at: count(data.finishedAt), status: label(data.status) }, data.jobId);
        break;
      case 'approval/asked': case 'approval/decided':
        // Historical observations never register a live callback.
        update('interaction.history', { kind: 'approval', actionable: false,
          phase: type === 'approval/asked' ? 'asked' : 'decided',
          ...(data.callId ? { call_id: ref('call', data.callId) } : {}) }, data.id);
        break;
    }
  }
  return rows;
}
