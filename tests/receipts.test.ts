/**
 * Receipt decoding against the canonical R0 vectors.
 *
 * `tests/fixtures/lookup-receipts-v1.json` is an unmodified copy of
 * `Rovewire/experiments/authorization/lookup-receipts-v1.json`, so this suite
 * fails if the decoder ever drifts from the experiment the R0 probe was built
 * against.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  CANCELLED_EXIT_CODES,
  COOPERATIVE_STOP_EXIT,
  cancelOutcomeForReceipt,
  decodeLookupOutput,
  decodeReceiptValue,
  formatLookupOutput,
  formatReceiptValue,
  isCancelState,
  isCancelledExitCode,
  isTerminalCancelState,
  ReceiptError,
  SIGNAL_TERMINATION_EXIT,
  type Receipt,
} from '../src/receipts.js';
import { fixturePath } from './support/paths.js';

interface VectorFile {
  readonly task: string;
  readonly receipts: Record<string, string>;
  readonly invalidReceipts: string[];
}

const vectors = JSON.parse(readFileSync(fixturePath('lookup-receipts-v1.json'), 'utf8')) as VectorFile;

const TASK = vectors.task;
const REQUESTER = 'a1'.repeat(32);

const expected: Record<string, Receipt> = {
  success: { state: 'exited', taskId: TASK, exitCode: 0 },
  failure: { state: 'exited', taskId: TASK, exitCode: 17 },
  cooperativeStopExit: { state: 'exited', taskId: TASK, exitCode: 125 },
  signal: { state: 'exited', taskId: TASK, exitCode: -9 },
  running: { state: 'running', taskId: TASK },
  uncertain: { state: 'outcome_unknown', taskId: TASK },
  denied: { state: 'dispatch_denied', taskId: TASK },
};

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof ReceiptError && error.code === code);
}

test('vector file covers every named receipt the decoder understands', () => {
  assert.deepEqual(Object.keys(vectors.receipts).sort(), Object.keys(expected).sort());
  assert.equal(vectors.task, TASK);
  assert.match(TASK, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
});

for (const [name, value] of Object.entries(vectors.receipts)) {
  test(`valid receipt vector '${name}' decodes to its canonical state`, () => {
    const target = expected[name];
    assert.ok(target, `missing expectation for vector '${name}'`);
    assert.deepEqual(decodeReceiptValue(value), target);
    assert.equal(formatReceiptValue(target), value);
  });
}

test('every valid vector round-trips through a complete lookup reply', () => {
  for (const [name, value] of Object.entries(vectors.receipts)) {
    const target = expected[name];
    assert.ok(target);
    const output = formatLookupOutput(REQUESTER, target);
    assert.equal(output, `id=${REQUESTER}\nreceipt=${value}\n`);
    assert.deepEqual(decodeLookupOutput(output, REQUESTER), target);
    assert.deepEqual(decodeLookupOutput(output.trimEnd(), REQUESTER), target);
  }
});

test('cancellation is classified by the canonical exit statuses, not by 130', () => {
  assert.equal(COOPERATIVE_STOP_EXIT, 125);
  assert.equal(SIGNAL_TERMINATION_EXIT, -9);
  assert.deepEqual([...CANCELLED_EXIT_CODES], [125, -9]);
  assert.equal(isCancelledExitCode(125), true);
  assert.equal(isCancelledExitCode(-9), true);
  assert.equal(isCancelledExitCode(130), false, '130 is a shell convention, not a receipt outcome');

  assert.equal(cancelOutcomeForReceipt({ state: 'exited', taskId: TASK, exitCode: 125 }), 'cancelled');
  assert.equal(cancelOutcomeForReceipt({ state: 'exited', taskId: TASK, exitCode: -9 }), 'cancelled');
  assert.equal(cancelOutcomeForReceipt({ state: 'exited', taskId: TASK, exitCode: 0 }), 'failed');
  assert.equal(cancelOutcomeForReceipt({ state: 'exited', taskId: TASK, exitCode: 137 }), 'failed');
  assert.equal(cancelOutcomeForReceipt({ state: 'outcome_unknown', taskId: TASK }), 'unknown');
  assert.equal(cancelOutcomeForReceipt({ state: 'not_found' }), 'unknown');
  assert.equal(cancelOutcomeForReceipt({ state: 'running', taskId: TASK }), 'pending');
  assert.equal(cancelOutcomeForReceipt({ state: 'dispatch_denied', taskId: TASK }), 'failed');
});

test('cancel reply states are restricted to the canonical vocabulary', () => {
  for (const state of ['cancelling', 'cancelled', 'cancelled_before_acceptance', 'rejected']) {
    assert.equal(isCancelState(state), true, state);
  }
  for (const state of ['cancelled_130', 'SIGKILL', '', 'stopped', undefined, 1]) {
    assert.equal(isCancelState(state), false, String(state));
  }
  assert.equal(isTerminalCancelState('cancelled'), true);
  assert.equal(isTerminalCancelState('cancelled_before_acceptance'), true);
  assert.equal(isTerminalCancelState('cancelling'), false);
  assert.equal(isTerminalCancelState('rejected'), false);
});

test('not_found is a first-class receipt rather than an exit status', () => {
  assert.deepEqual(decodeReceiptValue('not_found'), { state: 'not_found' });
  const output = formatLookupOutput(REQUESTER, { state: 'not_found' });
  assert.equal(output, `id=${REQUESTER}\nreceipt=not_found\n`);
  assert.deepEqual(decodeLookupOutput(output, REQUESTER), { state: 'not_found' });
});

test('every invalid vector is rejected', () => {
  assert.ok(vectors.invalidReceipts.length > 0);
  for (const value of vectors.invalidReceipts) {
    assert.throws(
      () => decodeReceiptValue(value),
      (error: unknown) =>
        error instanceof ReceiptError &&
        (error.code === 'receipt_malformed' || error.code === 'receipt_exit_code_out_of_range'),
      `invalid vector was accepted: ${JSON.stringify(value)}`,
    );
  }
});

test('out-of-range integers are rejected as range errors, not as malformed text', () => {
  expectCode(() => decodeReceiptValue(`${TASK} 2147483648`), 'receipt_exit_code_out_of_range');
  expectCode(() => decodeReceiptValue(`${TASK} -2147483649`), 'receipt_exit_code_out_of_range');
  // The extremes of the signed 32-bit range stay valid.
  assert.deepEqual(decodeReceiptValue(`${TASK} 2147483647`), {
    state: 'exited',
    taskId: TASK,
    exitCode: 2147483647,
  });
  assert.deepEqual(decodeReceiptValue(`${TASK} -2147483648`), {
    state: 'exited',
    taskId: TASK,
    exitCode: -2147483648,
  });
});

test('each rejected form is rejected for the documented reason', () => {
  const malformed = [
    `${TASK} 01`,
    `${TASK} -0`,
    `${TASK} +1`,
    `${TASK} 1e2`,
    `${TASK} 1.0`,
    `${TASK} cancelled`,
    `${TASK} stop_requested`,
    `${TASK}  running`,
    `${TASK} running `,
    `${TASK} running extra`,
    TASK.toUpperCase() + ' running',
    'not_found 0',
    'not_found extra',
    'NOT_FOUND',
    '',
    ' running',
  ];
  for (const value of malformed) expectCode(() => decodeReceiptValue(value), 'receipt_malformed');
});

test('non-string receipt values are rejected without throwing a type error', () => {
  for (const value of [undefined, null, 0, {}, []]) {
    expectCode(() => decodeReceiptValue(value), 'receipt_malformed');
  }
});

test('a lookup reply addressed to another requester is rejected', () => {
  const other = 'b2'.repeat(32);
  const output = formatLookupOutput(other, expected.running as Receipt);
  expectCode(() => decodeLookupOutput(output, REQUESTER), 'receipt_requester_mismatch');
});

test('a non-canonical expected requester identity is rejected', () => {
  const output = formatLookupOutput(REQUESTER, { state: 'not_found' });
  expectCode(() => decodeLookupOutput(output, REQUESTER.toUpperCase()), 'receipt_requester_mismatch');
  expectCode(() => decodeLookupOutput(output, 'abc'), 'receipt_requester_mismatch');
});

test('lookup replies are rejected when they carry extra lines or framing noise', () => {
  const good = formatLookupOutput(REQUESTER, { state: 'running', taskId: TASK });
  const bad = [
    good + 'receipt=not_found\n',
    good + '\n',
    ` ${good}`,
    good.replace('id=', 'id ='),
    good.replace('receipt=', 'receipt: '),
    good.replace(/\n$/, '').replace('id=', 'ID='),
    '',
    'receipt=not_found',
  ];
  for (const output of bad) expectCode(() => decodeLookupOutput(output, REQUESTER), 'receipt_malformed');
});

test('CRLF replies are accepted exactly like LF replies', () => {
  const crlf = `id=${REQUESTER}\r\nreceipt=${TASK} running\r\n`;
  assert.deepEqual(decodeLookupOutput(crlf, REQUESTER), { state: 'running', taskId: TASK });
});

test('formatting refuses to emit a receipt the decoder would reject', () => {
  expectCode(() => formatReceiptValue({ state: 'exited', taskId: TASK, exitCode: 2 ** 31 }), 'receipt_exit_code_out_of_range');
  expectCode(() => formatReceiptValue({ state: 'exited', taskId: TASK.toUpperCase(), exitCode: 1 }), 'receipt_malformed');
  expectCode(() => formatLookupOutput('not-hex', { state: 'not_found' }), 'receipt_malformed');
});
