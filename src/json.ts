/**
 * Minimal JSON value model and shape predicates shared by the connection layer.
 *
 * The plugin exchanges JSON at every boundary it does not own: NDJSON frames,
 * KV records, and peer receipts. These helpers make those boundaries
 * validated instead of assumed, without pulling in a schema dependency.
 */

/** A value that survives a `JSON.parse` / `JSON.stringify` round trip. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Non-empty string. */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Integer within an inclusive range; rejects `NaN`, floats, and `-0`-free ranges. */
export function isInteger(value: unknown, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Lowercase hexadecimal string of an exact length. */
export function isLowerHex(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);
}

/** Array whose every entry is a non-empty string. */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => isNonEmptyString(entry));
}

/**
 * True when the value can be represented losslessly as JSON.
 *
 * Used to reject payloads that would otherwise serialize to `undefined` or
 * throw mid-frame, which would desynchronize the NDJSON stream.
 */
export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 64) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry, depth + 1));
  if (isRecord(value)) {
    return Object.values(value).every((entry) => entry !== undefined && isJsonValue(entry, depth + 1));
  }
  return false;
}

/** Read an optional string field without trusting the record's declared type. */
export function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

/** Read an optional integer field without trusting the record's declared type. */
export function readInteger(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

/** Read an optional nested record without trusting the record's declared type. */
export function readRecord(source: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = source[key];
  return isRecord(value) ? value : undefined;
}
