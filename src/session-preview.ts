import { isRecord } from './json.js';

type Generation = {
  message: string; next: number; blocks: Map<string, { kind: string; text: string }>;
};
const invalid = (): never => { throw new Error('Live baseline required'); };
function id(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : invalid();
}
function cursor(value: unknown): bigint {
  const s = id(value);
  if (!/^(0|[1-9][0-9]{0,19})$/.test(s) || BigInt(s) > 18446744073709551615n) return invalid();
  return BigInt(s);
}

/** Committed identities win regardless of arrival order. Rebaseline on any ambiguous overlap. */
export class SessionPreview {
  private epoch = '';
  private revision = 0n;
  private active = new Map<string, Generation>();
  private committed = new Set<string>();

  get position() { return { epoch: this.epoch, after: String(this.revision) }; }
  get hasBaseline() { return this.epoch !== ''; }

  /** Drop provisional content without forgetting which messages have already settled. */
  pause(): void {
    this.epoch = '';
    this.revision = 0n;
    this.active.clear();
  }

  commit(message: string, stream?: string): void {
    this.committed.add(message);
    if (stream) this.committed.add(stream);
    for (const [k, v] of this.active) {
      if (this.committed.has(k) || this.committed.has(v.message)) this.active.delete(k);
    }
    while (this.committed.size > 2048) this.committed.delete(this.committed.values().next().value!);
  }

  baseline(input: Record<string, unknown>): void {
    const epoch = id(input.epoch);
    const revision = cursor(input.revision);
    if (this.epoch === epoch && revision < this.revision) return;
    if (!Array.isArray(input.active)) return invalid();
    const next = new Map<string, Generation>();
    for (const item of input.active) {
      if (!isRecord(item) || !Array.isArray(item.blocks) || !Number.isSafeInteger(item.next_index)) return invalid();
      const message = id(item.message_id);
      const stream = id(item.stream_id);
      if (this.committed.has(stream) || this.committed.has(message)) continue;
      const blocks: Generation['blocks'] = new Map();
      for (const part of item.blocks) {
        if (!isRecord(part)) return invalid();
        blocks.set(id(part.id), { kind: id(part.type), text: typeof part.text === 'string' ? part.text : '' });
      }
      next.set(stream, { message, next: Number(item.next_index), blocks });
    }
    this.active = next;
    this.epoch = epoch;
    this.revision = revision;
  }

  apply(input: Record<string, unknown>): void {
    if (!this.epoch || input.epoch !== this.epoch || !Array.isArray(input.frames)) return invalid();
    for (const frame of input.frames) {
      if (!isRecord(frame) || frame.epoch !== this.epoch || !isRecord(frame.payload)) return invalid();
      const first = cursor(frame.revision);
      const last = cursor(frame.through_revision ?? frame.revision);
      if (last < first) return invalid();
      if (last <= this.revision) continue;
      if (first !== this.revision + 1n || frame.kind === 'stream.gap') return invalid();
      const stream = id(frame.stream_id);
      const message = id(frame.message_id);
      const end = Number(frame.through_index ?? frame.index);
      if (!Number.isSafeInteger(end) || !Number.isSafeInteger(frame.index) || end < Number(frame.index) ||
          BigInt(end - Number(frame.index)) !== last - first) return invalid();
      if (!this.committed.has(stream) && !this.committed.has(message)) {
        if (frame.kind === 'stream.started') {
          if (frame.index !== 0 || this.active.has(stream)) return invalid();
          this.active.set(stream, { message, next: 0, blocks: new Map() });
        }
        const gen = this.active.get(stream);
        if (!gen || gen.next !== frame.index || gen.message !== message) return invalid();
        gen.next = end + 1;
        if (frame.kind === 'stream.ended') this.active.delete(stream);
        if (frame.kind === 'content.started') {
          gen.blocks.set(id(frame.block_id), { kind: id(frame.payload.type), text: '' });
        }
        if (frame.kind === 'content.delta' || (frame.kind === 'content.completed' && frame.block_id)) {
          const block = gen.blocks.get(id(frame.block_id));
          if (!block || block.kind !== frame.payload.type) return invalid();
          if (typeof frame.payload.text === 'string') {
            block.text = frame.kind === 'content.delta' ? block.text + frame.payload.text : frame.payload.text;
            if (block.text.length > 1048576) return invalid();
          }
        }
      }
      this.revision = last;
    }
    if (cursor(input.next) > this.revision) return invalid();
  }

  drafts() {
    return [...this.active.entries()].flatMap(([attemptId, gen]) =>
      ['text', 'reasoning'].flatMap(kind => {
        const text = [...gen.blocks.values()].filter(b => b.kind === kind).map(b => b.text).join('');
        return text ? [{ attemptId, kind: kind === 'text' ? 'agent' : 'reasoning', text }] : [];
      }));
  }
}
