/**
 * Gateway wire contract: framing, negotiation, envelopes, and typed failures.
 *
 * These tests pin the parts of the P2B contract that are easy to get subtly
 * wrong: the 4-byte length prefix and FIN, the frame caps, the acceptance
 * rules for a Hello, and the mapping from a peer error code to a local class
 * a caller can branch on.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FrameDecoder,
  FrameReader,
  GatewayError,
  HELLO_FRAME_LIMIT,
  REPLY_FRAME_LIMIT,
  decodeGatewayFrame,
  decodeHelloAck,
  decodeReply,
  encodeGatewayFrame,
  encodeHello,
  encodeRequest,
  isDetailRef,
  isGatewayError,
  isSessionId,
  isSha256,
  mapWireError,
  parseEventBatch,
  parseHostBind, parseHostCancel, parseHostDescribe, parseHostLive,
  parseLogEntry,
  parseLookup,
  parseSnapshotPage,
  parseTurnOutcome,
} from '../src/gateway-wire.js';

const SESSION = '00000000-0000-4000-8000-000000000010';
const TASK = '00000000-0000-4000-8000-000000000011';

test('a complete empty Pi import remains readable with either adapter encoding', () => {
  const bind = { session_id: SESSION, binding_id: 'pi-binding', mode: 'continue',
    cursor: 0, adaptation_complete: true, gaps: [] };
  for (const cut of ['', undefined]) {
    const progress = parseHostBind({ ...bind, import: {
      cut_native_entry_id: cut, imported_through: 'pos-0', has_more: false,
    } }).import;
    assert.deepEqual(progress, { importedThrough: 'pos-0', hasMore: false });
  }
  assert.throws(() => parseHostBind({ ...bind, import: {
    has_more: true, next_import_after: 'page-2',
  } }), /Incomplete host import page/);
});

function entry(cursor: number, sessionId = SESSION): Record<string, unknown> {
  return {
    schema: 'roverire.session-event.v1',
    session_id: sessionId,
    session_cursor: cursor,
    event_kind: 'user_input',
    occurred_at: 1_700_000_000 + cursor,
    payload: { text: 'x' },
  };
}

test('a frame round-trips through its length prefix', () => {
  const text = encodeRequest('events_after', { session_id: SESSION, saved_cursor: 4, max_entries: 2 });
  const bytes = encodeGatewayFrame(text, REPLY_FRAME_LIMIT);
  assert.equal(Buffer.from(bytes).readUInt32BE(0), Buffer.byteLength(text));
  assert.equal(decodeGatewayFrame(bytes, REPLY_FRAME_LIMIT), text);
});

test('a frame over its cap is rejected before and after transmission', () => {
  const oversized = 'x'.repeat(HELLO_FRAME_LIMIT + 1);
  assert.throws(
    () => encodeGatewayFrame(oversized, HELLO_FRAME_LIMIT),
    (error: unknown) => isGatewayError(error) && error.code === 'payload_too_large',
  );
  const header = Buffer.alloc(4);
  header.writeUInt32BE(HELLO_FRAME_LIMIT + 1, 0);
  assert.throws(
    () => decodeGatewayFrame(Buffer.concat([header, Buffer.from('x'.repeat(10))]), HELLO_FRAME_LIMIT),
    (error: unknown) => isGatewayError(error) && error.code === 'payload_too_large',
  );
});

test('a truncated or over-long frame is a protocol failure', () => {
  const bytes = encodeGatewayFrame('{"a":1}', REPLY_FRAME_LIMIT);
  assert.throws(
    () => decodeGatewayFrame(bytes.subarray(0, bytes.length - 1), REPLY_FRAME_LIMIT),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );
  assert.throws(
    () => decodeGatewayFrame(Buffer.concat([bytes, Buffer.from('extra')]), REPLY_FRAME_LIMIT),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );
});

test('the single-frame reader tolerates chunking and rejects a second frame', () => {
  const reader = new FrameReader(REPLY_FRAME_LIMIT);
  const bytes = encodeGatewayFrame('{"status":"ok"}', REPLY_FRAME_LIMIT);
  assert.equal(reader.push(bytes.subarray(0, 2)), undefined);
  assert.equal(reader.push(bytes.subarray(2, 5)), undefined);
  assert.equal(reader.push(bytes.subarray(5)), '{"status":"ok"}');
  reader.finish();
  assert.throws(
    () => reader.push(Buffer.from(bytes)),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );

  const short = new FrameReader(REPLY_FRAME_LIMIT);
  short.push(bytes.subarray(0, 4));
  assert.throws(() => short.finish(), (error: unknown) => isGatewayError(error) && error.code === 'invalid_request');
});

test('the multi-frame decoder keeps the remainder buffered', () => {
  const first = Buffer.from(encodeGatewayFrame('{"n":1}', REPLY_FRAME_LIMIT));
  const second = Buffer.from(encodeGatewayFrame('{"n":2}', REPLY_FRAME_LIMIT));
  const decoder = new FrameDecoder(REPLY_FRAME_LIMIT);
  assert.deepEqual(decoder.push(Buffer.concat([first, second]).subarray(0, first.length + 3)), ['{"n":1}']);
  assert.deepEqual(decoder.push(Buffer.concat([first, second]).subarray(first.length + 3)), ['{"n":2}']);
  decoder.finish();
  const partial = new FrameDecoder(REPLY_FRAME_LIMIT);
  partial.push(first.subarray(0, 6));
  assert.throws(() => partial.finish(), (error: unknown) => isGatewayError(error) && error.code === 'invalid_request');
});

test('the Hello requires native_api and reports missing capabilities', () => {
  const hello = encodeHello(['native_api', 'session_pull']);
  assert.deepEqual(JSON.parse(hello), { revision: '1', required: ['native_api', 'session_pull'], optional: [] });
  assert.throws(
    () => encodeHello(['session_pull']),
    (error: unknown) => isGatewayError(error) && error.code === 'unsupported_capability',
  );
  const ack = decodeHelloAck(JSON.stringify({ status: 'ok', body: ['native_api', 'session_pull'] }), [
    'native_api',
    'session_pull',
  ]);
  assert.deepEqual(ack.capabilities, ['native_api', 'session_pull']);
  assert.throws(
    () => decodeHelloAck(JSON.stringify({ status: 'ok', body: ['native_api'] }), ['native_api', 'session_pull']),
    (error: unknown) => isGatewayError(error) && error.code === 'unsupported_capability',
  );
  assert.throws(
    () => decodeHelloAck(JSON.stringify({ status: 'ok', body: ['native_api', 'session_pull', 'extra'] }), [
      'native_api',
      'session_pull',
    ]),
    (error: unknown) => isGatewayError(error) && error.code === 'protocol_error',
  );
  assert.throws(
    () => decodeHelloAck(JSON.stringify({ status: 'error', body: { code: 'revoked', message: 'gone' } }), ['native_api']),
    (error: unknown) => isGatewayError(error) && error.code === 'revoked',
  );
});

test('success and failure envelopes are decoded strictly', () => {
  const data = decodeReply(JSON.stringify({ status: 'ok', body: { method: 'events_after', data: { entries: [] } } }), 'events_after');
  assert.deepEqual(data, { entries: [] });
  assert.equal(decodeReply(JSON.stringify({ status: 'ok', body: { method: 'ack_cursor' } }), 'ack_cursor'), null);
  assert.throws(
    () => decodeReply(JSON.stringify({ status: 'ok', body: { method: 'lookup', data: {} } }), 'events_after'),
    (error: unknown) => isGatewayError(error) && error.code === 'protocol_error',
  );
  assert.throws(
    () => decodeReply(JSON.stringify({ status: 'ok', body: { method: 'lookup' } }), 'lookup'),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );
  assert.throws(
    () => decodeReply(JSON.stringify({ status: 'error', body: { code: 'stale_cursor', message: 'ahead' } }), 'events_after'),
    (error: unknown) => isGatewayError(error) && error.code === 'stale_cursor' && error.method === 'events_after',
  );
});

test('the failure classes this phase requires stay distinguishable', () => {
  const required = [
    'disconnected',
    'timeout',
    'authentication',
    'grant_denied',
    'stale_cursor',
    'unsupported_capability',
    'gateway_unavailable',
    'revoked',
    'execution_failed',
  ];
  const seen = new Set<string>();
  for (const code of required) {
    const error = mapWireError({ code, message: code + ' failure' });
    assert.equal(error.code, code);
    assert.equal(error.remoteCode, code);
    seen.add(error.code);
  }
  assert.equal(seen.size, required.length);
  const unknown = mapWireError({ code: 'brand_new', message: 'later' });
  assert.equal(unknown.code, 'remote_error');
  assert.equal(unknown.remoteCode, 'brand_new');
  // ingress_rejected is a local verdict: a peer reports a rejected ingress
  // identity as execution_failed, so a peer that sends the local name is not
  // silently trusted as one this build understands.
  const local = mapWireError({ code: 'ingress_rejected', message: 'local only' });
  assert.equal(local.code, 'remote_error');
  assert.equal(local.remoteCode, 'ingress_rejected');
  assert.equal(mapWireError({ code: 'disconnected', message: 'x' }).retriable, true);
  assert.equal(mapWireError({ code: 'grant_denied', message: 'x' }).retriable, false);
  assert.ok(mapWireError({ code: 'disconnected', message: 'x' }) instanceof GatewayError);
});

test('log entries are validated before they can be stored', () => {
  const parsed = parseLogEntry(entry(3));
  assert.equal(parsed.session_cursor, 3);
  assert.throws(() => parseLogEntry({ ...entry(3), schema: 'other' }), /schema/);
  assert.throws(() => parseLogEntry({ ...entry(3), session_cursor: 0 }), /positive/);
  assert.throws(() => parseLogEntry({ ...entry(3), session_id: 'nope' }), /session identity/);
  assert.throws(() => parseLogEntry({ ...entry(3), payload: undefined }), /payload/);
  assert.throws(() => parseLogEntry({ ...entry(3), task_id: 'not-a-uuid' }), /task_id/);
});

test('event batches, snapshots, and lookups are shape-checked', () => {
  const batch = parseEventBatch({ entries: [entry(1), entry(2)], latest_cursor: 2 });
  assert.equal(batch.entries.length, 2);
  assert.equal(batch.latestCursor, 2);
  assert.throws(() => parseEventBatch({ entries: 'no', latest_cursor: 1 }), /entries/);
  assert.throws(() => parseEventBatch({ entries: [], latest_cursor: -1 }), /latest_cursor/);

  assert.deepEqual(parseLookup({ kind: 'not_found' }), { kind: 'not_found', record: undefined });
  assert.equal(parseLookup({ kind: 'task', record: { task_id: TASK } }).record?.task_id, TASK);
  assert.throws(() => parseLookup({ kind: 'task' }), /record/);
  assert.throws(() => parseLookup({ kind: 'other' }), /lookup kind/);

  const outcome = parseTurnOutcome({ task_id: TASK, attempt_id: null, state: 'running' });
  assert.equal(outcome.state, 'running');
  assert.throws(() => parseTurnOutcome({ task_id: 'nope', state: 'running' }), /task_id/);
});

test('a snapshot page carries exactly the six frozen members', () => {
  const page = {
    session: { schema: 'roverire.session.v1', session_id: SESSION, workspace_id: 'w', owner: 'o', created_at: 1 },
    tasks: [
      {
        task_id: TASK,
        state: 'running',
        attempts: [
          { attempt_id: '00000000-0000-4000-8000-000000000012', outcome: 'running', resumes_attempt_id: null },
        ],
      },
    ],
    log: [entry(1), entry(2)],
    next_cursor: 2,
    snapshot_cursor: 5,
    has_more: true,
  };
  const parsed = parseSnapshotPage(page, { sessionId: SESSION, afterCursor: 0, maxEntries: 2 });
  assert.equal(parsed.nextCursor, 2);
  assert.equal(parsed.snapshotCursor, 5);
  assert.equal(parsed.hasMore, true);
  assert.equal(parsed.log.length, 2);

  // The reply has no snapshot schema tag of its own: the Session record does.
  const withTag = parseSnapshotPage(
    { ...page, schema: 'roverire.session-snapshot.v1' },
    { sessionId: SESSION, afterCursor: 0, maxEntries: 2 },
  );
  assert.equal('schema' in withTag, false);

  const withoutFlag: Record<string, unknown> = { ...page };
  delete withoutFlag.has_more;
  assert.throws(
    () => parseSnapshotPage(withoutFlag, { sessionId: SESSION, afterCursor: 0, maxEntries: 2 }),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );
  assert.throws(
    () =>
      parseSnapshotPage(page, {
        sessionId: '00000000-0000-4000-8000-000000000099',
        afterCursor: 0,
        maxEntries: 2,
      }),
    (error: unknown) => isGatewayError(error) && error.code === 'protocol_error',
  );
  assert.throws(
    () => parseSnapshotPage(page, { sessionId: SESSION, afterCursor: 0, maxEntries: 1 }),
    (error: unknown) => isGatewayError(error) && error.code === 'payload_too_large',
  );
});

test('identity helpers reject values the contract never produces', () => {
  assert.equal(isSessionId(SESSION), true);
  assert.equal(isSessionId('00000000-0000-4000-8000-00000000001A'), false);
  assert.equal(isDetailRef('detail-1'), true);
  assert.equal(isDetailRef(''), false);
  assert.equal(isSha256('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'), true);
  assert.equal(isSha256('2CF24DBA5FB0A30E26E83B2AC5B9E29E1B161E5C1FA7425E73043362938B9824'), false);
});

test('mixed host versions retain import limits, gaps and cancellation correlation', () => {
  const parsed = parseHostDescribe({ hosts: [{ host_ref: 'pi', operations: [],
    constraints: { import: { max_partial_ms: 231 } } }] });
  assert.equal(parsed.hosts[0]!.constraints.import.maxPartialMs, 231);
  const reply = parseHostBind({ session_id: SESSION, binding_id: 'pi', mode: 'continue', cursor: 0,
    adaptation_complete: false, gaps: ['unsupported', { kind: 'missing', native_entry_id: 'n' }] });
  assert.deepEqual(reply.gaps, [{ kind: 'unsupported' }, { kind: 'missing', nativeEntryId: 'n' }]);
  assert.equal(parseHostCancel({ cancelled: true, evidence: {
    agent_settled_aborted: true, attempt_id: TASK } }).evidence.attemptId, TASK);
  assert.throws(() => parseHostLive({ frames: [{ attempt_id: '', native_checkpoint: '1', kind: 'text' }] }));
  assert.throws(() => decodeHelloAck(JSON.stringify({ status: 'ok', body: ['native_api', 'host_session_v1_r2'] }),
    ['native_api'], ['host_session_v1_r2']));
});
