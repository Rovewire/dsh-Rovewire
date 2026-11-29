/**
 * NDJSON framing: encoding, incremental decoding, and rejection rules.
 *
 * These are the rules the stdio transport depends on, tested without a child
 * process so a framing regression is obvious on its own terms.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLineDecoder,
  decodeFrame,
  encodeFrame,
  FrameError,
  type Frame,
} from '../src/transport.js';

function expectFrameError(fn: () => unknown, code: 'frame_malformed' | 'frame_too_large'): FrameError {
  let captured: FrameError | undefined;
  assert.throws(fn, (error: unknown) => {
    if (error instanceof FrameError && error.code === code) {
      captured = error;
      return true;
    }
    return false;
  });
  assert.ok(captured);
  return captured;
}

test('encoding produces exactly one newline-terminated line', () => {
  const line = encodeFrame({ type: 'response', id: 'f1', ok: true, body: { text: 'multi\nline\r\ttab' } });
  assert.equal(line.endsWith('\n'), true);
  assert.equal(line.split('\n').length, 2);
  assert.equal(JSON.parse(line).body.text, 'multi\nline\r\ttab');
});

test('every frame kind round-trips through encode and decode', () => {
  const frames: Frame[] = [
    { type: 'request', id: 'f1', op: 'negotiate', body: { protocol: 'rovewire.r0' } },
    { type: 'request', id: 'f2', op: 'cancel' },
    { type: 'response', id: 'f3', ok: true, body: { accepted: true } },
    { type: 'response', id: 'f4', ok: false, error: { code: 'unknown_request', message: 'no such task' } },
    { type: 'event', id: 'f5', seq: 1, cursor: 'c1', name: 'progress', data: { step: 1 } },
    { type: 'event', id: 'f6', seq: 0, cursor: 'c0', name: 'progress' },
    { type: 'stream_end', id: 'f7', reason: 'complete', cursor: 'c5' },
    { type: 'stream_end', id: 'f8', reason: 'error', error: { code: 'io', message: 'broken pipe' } },
  ];
  for (const frame of frames) {
    assert.deepEqual(decodeFrame(encodeFrame(frame).trimEnd()), frame);
  }
});

test('malformed frames are rejected with a machine-readable code', () => {
  const cases = [
    'not json at all',
    '',
    '[]',
    'null',
    '42',
    '{}',
    '{"type":"response"}',
    '{"type":"response","id":"","ok":true}',
    '{"type":"response","id":"f1"}',
    '{"type":"response","id":"f1","ok":"yes"}',
    '{"type":"response","id":"f1","ok":false}',
    '{"type":"response","id":"f1","ok":false,"error":{"message":"no code"}}',
    '{"type":"response","id":"f1","ok":false,"error":{"code":"x"}}',
    '{"type":"event","id":"f1","cursor":"c1","name":"x"}',
    '{"type":"event","id":"f1","seq":1,"cursor":"","name":"x"}',
    '{"type":"event","id":"f1","seq":-1,"cursor":"c1","name":"x"}',
    '{"type":"event","id":"f1","seq":1.5,"cursor":"c1","name":"x"}',
    '{"type":"stream_end","id":"f1","reason":"done"}',
    '{"type":"stream_end","id":"f1","reason":"complete","cursor":7}',
    '{"type":"request","id":"f1"}',
    '{"type":"unknown_kind","id":"f1"}',
  ];
  for (const line of cases) expectFrameError(() => decodeFrame(line), 'frame_malformed');
});

test('a malformed frame keeps the id it claimed so the call can be failed precisely', () => {
  const error = expectFrameError(() => decodeFrame('{"type":"response","id":"f9","ok":"maybe"}'), 'frame_malformed');
  assert.equal(error.frameId, 'f9');
});

test('unknown fields are ignored for forward compatibility', () => {
  const frame = decodeFrame('{"type":"response","id":"f1","ok":true,"body":{},"future":"field"}');
  assert.deepEqual(frame, { type: 'response', id: 'f1', ok: true, body: {} });
});

test('the decoder reassembles a frame split across chunks', () => {
  const decoder = createLineDecoder();
  assert.deepEqual(decoder.push('{"type":"response","id":"f1"'), []);
  assert.deepEqual(decoder.push(',"ok":true'), []);
  assert.deepEqual(decoder.push('}\n'), ['{"type":"response","id":"f1","ok":true}']);
});

test('the decoder returns every line of a multi-frame burst in order', () => {
  const decoder = createLineDecoder();
  const lines = decoder.push('{"a":1}\n{"b":2}\n{"c":3}\n');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
});

test('the decoder splits a burst that ends mid-frame and finishes it on the next chunk', () => {
  const decoder = createLineDecoder();
  assert.deepEqual(decoder.push('{"a":1}\n{"b":'), ['{"a":1}']);
  assert.deepEqual(decoder.push('2}\n{"c":3}'), ['{"b":2}']);
  assert.deepEqual(decoder.flush(), ['{"c":3}']);
});

test('CRLF terminators are normalised and blank lines are skipped', () => {
  const decoder = createLineDecoder();
  assert.deepEqual(decoder.push('\r\n{"a":1}\r\n\n   \n'), ['{"a":1}']);
});

test('an unterminated trailing line is available on flush only', () => {
  const decoder = createLineDecoder();
  assert.deepEqual(decoder.push('{"a":1}'), []);
  assert.deepEqual(decoder.flush(), ['{"a":1}']);
  assert.deepEqual(decoder.flush(), []);
});

test('an oversized frame is fatal instead of silently truncated', () => {
  const decoder = createLineDecoder(32);
  expectFrameError(() => decoder.push('x'.repeat(33)), 'frame_too_large');
  expectFrameError(() => createLineDecoder(8).push('{"abcdefgh":'), 'frame_too_large');
  const encoder = () => encodeFrame({ type: 'response', id: 'f1', ok: true, body: { pad: 'x'.repeat(64) } }, 32);
  expectFrameError(encoder, 'frame_too_large');
});
