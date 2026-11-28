/**
 * TEMPORARY SCAFFOLD TEST
 *
 * Exists solely to verify test execution in local checks and CI while the real
 * implementation is pending. Remove and replace alongside `src/index.ts` when
 * formal `@rovewire-labs/dsh-rovewire` development begins.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { apply, PLUGIN_NAME, TEMPORARY_SCAFFOLD } from '../src/index.js';

test('temporary scaffold exports expected placeholder symbols', () => {
  assert.equal(PLUGIN_NAME, '@rovewire-labs/dsh-rovewire');
  assert.equal(TEMPORARY_SCAFFOLD, true);
  assert.equal(typeof apply, 'function');
  assert.doesNotThrow(() => apply({}));
});
