/**
 * Canonical v1 lookup-receipt decoding.
 *
 * A receipt is the peer's answer to "what happened to the task I submitted
 * earlier?". The wire form is fixed by the Rovewire R0 vectors in
 * `experiments/authorization/lookup-receipts-v1.json`; this module is the only
 * decoder the plugin uses, so a value the peer did not canonically produce can
 * never be mistaken for a real outcome.
 *
 * A complete lookup reply is two lines, optionally ending with one newline:
 *
 * ```text
 * id=<64-char lowercase hex requester identity>
 * receipt=<receipt value>
 * ```
 *
 * The receipt value is either the literal `not_found`, or a task identity
 * followed by exactly one space and one outcome:
 *
 * ```text
 * <8-4-4-4-12 lowercase hex task id> running|outcome_unknown|dispatch_denied|<signed 32-bit integer>
 * ```
 *
 * The canonical vectors also fix how a cancellation looks: a stopped task
 * reports `125` (cooperative stop) or `-9` (SIGKILL), never the shell's
 * `130`. {@link cancelOutcomeForReceipt} is the only place that turns a
 * receipt into a cancel verdict.
 *
 * Deliberately rejected forms (all present in the vector file):
 * leading zeros, `-0`, explicit `+`, values outside the signed 32-bit range,
 * scientific or fractional notation, unknown outcome words, a doubled or
 * trailing space, uppercase identities, trailing tokens after `not_found`, and
 * a requester identity that does not match the one the host negotiated.
 *
 * @module
 */

import { isRecord } from './json.js';

/** Lowest exit code a process can report (POSIX shells reserve 128+n for signals). */
export const INT32_MIN = -2147483648;
/** Highest exit code a process can report. */
export const INT32_MAX = 2147483647;

/**
 * Exit status a worker reports after a cooperative stop (SIGTERM handled and
 * translated to an explicit code). This is the canonical cancel success code
 * in `lookup-receipts-v1.json`; `130` is not part of the contract.
 */
export const COOPERATIVE_STOP_EXIT = 125;
/** Exit status a worker reports when it was killed by SIGKILL (`-9`, not `137`). */
export const SIGNAL_TERMINATION_EXIT = -9;
/** Every exit status the canonical vectors treat as a completed cancellation. */
export const CANCELLED_EXIT_CODES: readonly number[] = [COOPERATIVE_STOP_EXIT, SIGNAL_TERMINATION_EXIT];

/**
 * Cancel states a peer may report in its `cancel` reply.
 *
 * `cancelling` is non-terminal: the worker accepted the request but the
 * process has not settled, so the receipt still decides the outcome.
 */
export const CANCEL_STATES: readonly string[] = [
  'cancelling',
  'cancelled',
  'cancelled_before_acceptance',
  'rejected',
];

/** Cancel states that settle the request without a later receipt. */
export const TERMINAL_CANCEL_STATES: readonly string[] = ['cancelled', 'cancelled_before_acceptance'];

/** Canonical semantic outcome of a cancellation, derived from a receipt. */
export type CancelOutcome = 'cancelled' | 'failed' | 'pending' | 'unknown';

const TASK_ID_SOURCE = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';

/** Canonical task identity: lowercase hex UUID. */
export const TASK_ID_PATTERN = new RegExp(`^${TASK_ID_SOURCE}$`);

/** Canonical host identity: 64 lowercase hex characters. */
export const REQUESTER_ID_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Receipt value grammar.
 *
 * `0` is listed before the signed branch so that `-0` and `01` cannot sneak
 * through: a signed exit code must start with a non-zero digit, and a total of
 * at most ten digits keeps every match inside the checked range.
 */
const RECEIPT_VALUE_PATTERN = new RegExp(
  `^(?:not_found|(${TASK_ID_SOURCE}) (running|outcome_unknown|dispatch_denied|0|-?[1-9][0-9]{0,9}))$`,
);

/** Full two-line lookup reply; at most one trailing newline, no extra lines. */
const LOOKUP_OUTPUT_PATTERN = /^id=([a-f0-9]{64})\r?\nreceipt=([^\r\n]*)(?:\r?\n)?$/;

/** Terminal states a task can report besides a concrete exit status. */
export type ReceiptOutcomeState = 'running' | 'outcome_unknown' | 'dispatch_denied';

/** Decoded receipt. */
export type Receipt =
  | { readonly state: 'not_found' }
  | { readonly state: 'running'; readonly taskId: string }
  | { readonly state: 'outcome_unknown'; readonly taskId: string }
  | { readonly state: 'dispatch_denied'; readonly taskId: string }
  | { readonly state: 'exited'; readonly taskId: string; readonly exitCode: number };

/** Failure classes for receipt decoding. */
export type ReceiptErrorCode =
  | 'receipt_malformed'
  | 'receipt_requester_mismatch'
  | 'receipt_exit_code_out_of_range';

/** Raised when a receipt is not in canonical form. */
export class ReceiptError extends Error {
  readonly code: ReceiptErrorCode;

  constructor(code: ReceiptErrorCode, message: string) {
    super(message);
    this.name = 'ReceiptError';
    this.code = code;
  }
}

/**
 * Decode a bare receipt value, i.e. the text after `receipt=`.
 *
 * Always pass the value through this function instead of matching it by hand:
 * acceptance is intentionally narrower than anything a peer can plausibly mean.
 *
 * @param value — the untrimmed receipt value.
 * @returns the decoded receipt.
 * @throws {ReceiptError} `receipt_malformed` for any non-canonical form, and
 *   `receipt_exit_code_out_of_range` for integers outside the signed 32-bit range.
 */
export function decodeReceiptValue(value: unknown): Receipt {
  if (typeof value !== 'string') {
    throw new ReceiptError('receipt_malformed', 'Receipt value must be a string');
  }
  const match = RECEIPT_VALUE_PATTERN.exec(value);
  if (match === null) {
    throw new ReceiptError('receipt_malformed', `Receipt value is not canonical: ${JSON.stringify(value)}`);
  }
  const taskId = match[1];
  if (taskId === undefined) return { state: 'not_found' };
  const outcome = match[2];
  if (outcome === undefined) {
    throw new ReceiptError('receipt_malformed', `Receipt value is not canonical: ${JSON.stringify(value)}`);
  }
  switch (outcome) {
    case 'running':
      return { state: 'running', taskId };
    case 'outcome_unknown':
      return { state: 'outcome_unknown', taskId };
    case 'dispatch_denied':
      return { state: 'dispatch_denied', taskId };
    default: {
      const exitCode = Number(outcome);
      if (!Number.isInteger(exitCode) || exitCode < INT32_MIN || exitCode > INT32_MAX) {
        throw new ReceiptError(
          'receipt_exit_code_out_of_range',
          `Exit code ${outcome} is outside the signed 32-bit range`,
        );
      }
      return { state: 'exited', taskId, exitCode };
    }
  }
}

/**
 * Decode a complete lookup reply and verify it belongs to this host.
 *
 * The requester identity is the host's own identity as printed by the peer, so
 * a reply addressed to another requester (for example one replayed from a
 * different installation) is rejected rather than trusted.
 *
 * @param output — the full reply, including the `id=` line.
 * @param expectedRequesterId — the 64-character identity this host negotiated.
 * @returns the decoded receipt.
 * @throws {ReceiptError} `receipt_requester_mismatch` when the identity differs,
 *   or one of the {@link decodeReceiptValue} failures for a malformed reply.
 */
export function decodeLookupOutput(output: unknown, expectedRequesterId: string): Receipt {
  if (typeof output !== 'string') {
    throw new ReceiptError('receipt_malformed', 'Lookup reply must be a string');
  }
  if (!REQUESTER_ID_PATTERN.test(expectedRequesterId)) {
    throw new ReceiptError(
      'receipt_requester_mismatch',
      'Expected requester identity must be 64 lowercase hex characters',
    );
  }
  const match = LOOKUP_OUTPUT_PATTERN.exec(output);
  if (match === null) {
    throw new ReceiptError('receipt_malformed', `Lookup reply is not canonical: ${JSON.stringify(output)}`);
  }
  const requesterId = match[1];
  if (requesterId !== expectedRequesterId) {
    throw new ReceiptError(
      'receipt_requester_mismatch',
      'Lookup reply was addressed to a different requester identity',
    );
  }
  return decodeReceiptValue(match[2] ?? '');
}

/**
 * Render a receipt in canonical wire form.
 *
 * Used by tests and local fixtures so expected values are produced by the same
 * grammar that accepts them.
 *
 * @param receipt — the receipt to encode.
 * @returns the receipt value, i.e. the text after `receipt=`.
 */
export function formatReceiptValue(receipt: Receipt): string {
  if (receipt.state === 'not_found') return 'not_found';
  if (!TASK_ID_PATTERN.test(receipt.taskId)) {
    throw new ReceiptError('receipt_malformed', 'Receipt task identity must be a lowercase hex UUID');
  }
  if (receipt.state === 'exited') {
    if (
      !Number.isInteger(receipt.exitCode) ||
      receipt.exitCode < INT32_MIN ||
      receipt.exitCode > INT32_MAX
    ) {
      throw new ReceiptError(
        'receipt_exit_code_out_of_range',
        `Exit code ${receipt.exitCode} is outside the signed 32-bit range`,
      );
    }
    return `${receipt.taskId} ${receipt.exitCode}`;
  }
  return `${receipt.taskId} ${receipt.state}`;
}

/**
 * Render a complete two-line lookup reply.
 *
 * @param requesterId — the 64-character host identity.
 * @param receipt — the receipt to encode.
 * @returns the canonical reply text including the `id=` line.
 */
export function formatLookupOutput(requesterId: string, receipt: Receipt): string {
  if (!REQUESTER_ID_PATTERN.test(requesterId)) {
    throw new ReceiptError('receipt_malformed', 'Requester identity must be 64 lowercase hex characters');
  }
  return `id=${requesterId}\nreceipt=${formatReceiptValue(receipt)}\n`;
}

/** True when an exit status is the canonical fingerprint of a cancelled task. */
export function isCancelledExitCode(exitCode: number): boolean {
  return CANCELLED_EXIT_CODES.includes(exitCode);
}

/**
 * Classify what a receipt says about a cancellation.
 *
 * A concrete `125` (cooperative stop) or `-9` (SIGKILL) proves the task was
 * stopped; any other exit status proves it ended on its own and therefore
 * cannot be the result of the cancel; `outcome_unknown` and `not_found`
 * stay unknown rather than being guessed into success.
 *
 * @param receipt — the decoded lookup receipt.
 */
export function cancelOutcomeForReceipt(receipt: Receipt): CancelOutcome {
  switch (receipt.state) {
    case 'exited':
      return isCancelledExitCode(receipt.exitCode) ? 'cancelled' : 'failed';
    case 'dispatch_denied':
      return 'failed';
    case 'running':
      return 'pending';
    default:
      return 'unknown';
  }
}

/** Validate the `state` word of a peer `cancel` reply. */
export function isCancelState(value: unknown): value is string {
  return typeof value === 'string' && CANCEL_STATES.includes(value);
}

/** True when a cancel state settles the request without a further receipt. */
export function isTerminalCancelState(value: unknown): value is string {
  return typeof value === 'string' && TERMINAL_CANCEL_STATES.includes(value);
}

/** True when the receipt describes a task that has not settled yet. */
export function isPendingReceipt(receipt: Receipt): boolean {
  return receipt.state === 'running' || receipt.state === 'outcome_unknown';
}

/** True when the receipt carries a concrete process exit status. */
export function isExitedReceipt(receipt: Receipt): receipt is Receipt & { state: 'exited'; exitCode: number } {
  return receipt.state === 'exited';
}

/** Guard for JSON values that claim to be a lookup reply. */
export function isLookupReplyBody(value: unknown): value is { receipt: string } {
  return isRecord(value) && typeof value.receipt === 'string';
}
