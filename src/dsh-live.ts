import { randomUUID } from 'node:crypto';
import { alias, row, usage, Rejection, type Row } from './session-exchange.js';

function stale(): never { throw new Rejection('stale_cursor'); }
function index(n: unknown): number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : stale();
}
function type(kind: unknown): string {
  if (kind === 'text') return 'text';
  if (kind === 'reasoning') return 'reasoning';
  if (kind === 'tool-call') return 'tool_call';
  return stale();
}
function unpack(stream: unknown): Row[] {
  if (!Array.isArray(stream)) return stale();
  const blocks = new Map<number, Row>();
  for (const item of stream) {
    if (!row(item)) return stale();
    if (item.type === 'chunk') {
      if (!row(item.chunk)) return stale();
      const chunk = item.chunk;
      if (chunk.type === 'block-start') {
        const position = index(chunk.index);
        const kind = type(chunk.blockType);
        blocks.set(position, { type: kind, ...(kind === 'text' ? { text: '' } : { availability: ['restricted'] }) });
      } else if (chunk.type === 'block-end' && row(chunk.block) && chunk.block.type === 'text') {
        if (typeof chunk.block.text !== 'string') return stale();
        blocks.set(index(chunk.index), { type: 'text', text: chunk.block.text });
      } else if (!['block-end', 'usage', 'finish'].includes(String(chunk.type))) return stale();
    } else if (item.type === 'text-chunks') {
      const block = blocks.get(index(item.index));
      if (!block || block.type !== 'text' || !Array.isArray(item.texts) || item.texts.some(t => typeof t !== 'string')) return stale();
      block.text = String(block.text) + item.texts.join('');
    } else if (!['tool-call-chunks', 'reasoning-chunks'].includes(String(item.type))) return stale();
  }
  return [...blocks.entries()].map(([position, value]) => ({ ...value, position }));
}

export class DshWindow {
  readonly epoch = randomUUID();
  readonly controller = new AbortController();
  private seq = 0;
  private nativeRevision = 0;
  private next = 0;
  private stream?: string;
  private frames: { frame: Row; bytes: number }[] = [];
  private size = 0;
  private timer?: NodeJS.Timeout;

  constructor(readonly scope: string) { this.touch(); }

  touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), 60000);
    this.timer.unref();
  }
  close(): void {
    clearTimeout(this.timer);
    this.controller.abort();
    this.frames = [];
  }
  start(snapshot: unknown): Row {
    if (!row(snapshot) || !row(snapshot.assistantStream)) throw new Rejection('unsupported_capability');
    const active = snapshot.assistantStream.activeAttempt;
    this.nativeRevision = index(snapshot.assistantStream.revision);
    const result: Row = { epoch: this.epoch, revision: '0', active: [] };
    if (row(active)) {
      if (typeof active.attemptId !== 'string') return stale();
      this.stream = alias(this.scope, 'stream', active.attemptId);
      this.next = index(active.nextIndex);
      const blocks = unpack(active.stream).map(({ position, ...v }) => ({ ...v, id: alias(this.stream, position) }));
      result.active = [{ stream_id: this.stream, message_id: this.stream, next_index: this.next + 1, blocks }];
      if (Buffer.byteLength(JSON.stringify(result)) > 262144) throw new Rejection('payload_too_large');
    }
    return result;
  }
  async pump(iterator: AsyncIterator<unknown>): Promise<void> {
    try {
      while (!this.controller.signal.aborted) {
        const msg = await iterator.next();
        if (msg.done || !row(msg.value)) break;
        if (msg.value.type === 'assistant-stream') this.push(msg.value.frame);
        if (msg.value.type === 'snapshot') break;
      }
    } finally {
      this.close();
      await iterator.return?.();
    }
  }
  push(f: unknown): void {
    if (!row(f) || typeof f.attemptId !== 'string' || index(f.revision) !== ++this.nativeRevision) return stale();
    const stream = alias(this.scope, 'stream', f.attemptId);
    if (f.type === 'start') {
      this.stream = stream;
      this.next = 0;
    } else if (this.stream !== stream || index(f.index) !== this.next) return stale();
    let kind = 'stream.started';
    let payload: Row = {};
    let block: string | undefined;
    const n = this.next;
    if (f.type === 'end') {
      kind = 'stream.ended';
      if (!row(f.outcome)) return stale();
      payload = f.outcome.kind === 'abandoned' ? { state: 'abandoned' } :
        { state: 'pending_commit', entity_id: alias(this.scope, f.outcome.seq, f.outcome.eventType) };
      delete this.stream;
    } else if (f.type === 'chunk') {
      const c = f.chunk;
      if (!row(c)) return stale();
      if (c.index !== undefined) block = alias(stream, index(c.index));
      this.next++;
      switch (c.type) {
        case 'block-start': kind = 'content.started'; payload.type = type(c.blockType); break;
        case 'block-end': {
          if (!row(c.block)) return stale();
          kind = 'content.completed';
          payload.type = type(c.block.type);
          if (payload.type === 'text' && typeof c.block.text === 'string') payload.text = c.block.text;
          break;
        }
        case 'text-delta':
          if (typeof c.text !== 'string') return stale();
          kind = 'content.delta'; payload = { type: 'text', text: c.text }; break;
        case 'reasoning-delta': case 'tool-call-delta':
          kind = 'content.delta';
          payload = { type: c.type === 'reasoning-delta' ? 'reasoning' : 'tool_call', availability: ['restricted'] };
          break;
        case 'usage':
          if (!row(c.usage)) return stale();
          kind = 'usage.sample';
          payload = usage(stream, c.usage, { inputTokens: 'input', outputTokens: 'output', totalTokens: 'total',
            cacheReadTokens: 'cache_read', cacheWriteTokens: 'cache_write', reasoningTokens: 'reasoning' }, 'unknown');
          break;
        case 'finish': kind = 'content.completed'; payload = { type: 'finish', reason: typeof c.reason === 'string' ? c.reason : 'unknown' }; break;
        default: return stale();
      }
    } else if (f.type !== 'start') return stale();
    const frame: Row = { epoch: this.epoch, revision: String(++this.seq), stream_id: stream, message_id: stream,
      index: f.type === 'start' ? 0 : n + 1, kind, payload, ...(block ? { block_id: block } : {}) };
    const bytes = Buffer.byteLength(JSON.stringify(frame)) + 1;
    if (bytes > 256000) return stale();
    this.size += bytes;
    this.frames.push({ frame, bytes });
    while (this.size > 1048576 || this.frames.length > 1024) this.size -= this.frames.shift()!.bytes;
  }
  pull(request: Row): Row {
    const after = Number(request.after);
    const start = this.seq - this.frames.length;
    if (this.controller.signal.aborted || this.epoch !== request.epoch || !Number.isSafeInteger(after) ||
        after < start || after > this.seq) return stale();
    this.touch();
    const frames: Row[] = [];
    let size = 2;
    const max = Math.min(256000, Number(request.max_bytes ?? 256000));
    for (const { frame, bytes } of this.frames.slice(after - start, after - start + Math.min(256, Number(request.limit ?? 64)))) {
      size += bytes;
      if (size > max) {
        if (!frames.length) throw new Rejection('payload_too_large');
        break;
      }
      frames.push(frame);
    }
    return { epoch: this.epoch, frames, next: String(after + frames.length), has_more: after + frames.length < this.seq };
  }
}
