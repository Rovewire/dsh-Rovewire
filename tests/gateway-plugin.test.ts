/**
 * Plugin configuration for the Gateway transport.
 *
 * These cases pin the wiring contract: 'gateway' mode needs a command, both
 * modes keep their own capability defaults, and an unusable configuration
 * fails at load time instead of at the first call.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, resolveConfig } from '../src/index.js';

const IDENTITY = 'ab'.repeat(32);

test('stdio stays the default and keeps the R0 capability defaults', () => {
  const config = resolveConfig({});
  assert.equal(config.transport, 'stdio');
  assert.deepEqual(config.capabilities, ['lookup_receipt', 'resume_events', 'fetch_artifact']);
  assert.equal(config.gatewayCommand, undefined);
  assert.equal(config.replicaPath, undefined);
});

test('gateway mode requires a command and defaults to the Gateway capabilities', () => {
  const config = resolveConfig({ transport: 'gateway', gatewayCommand: 'gateway-bridge' });
  assert.equal(config.transport, 'gateway');
  assert.equal(config.gatewayCommand, 'gateway-bridge');
  assert.deepEqual(config.capabilities, ['native_api', 'session_pull']);
  assert.deepEqual(config.gatewayArgs, []);
  assert.throws(
    () => resolveConfig({ transport: 'gateway' }),
    (error: unknown) => error instanceof ConfigError && /gatewayCommand/.test(error.message),
  );
});

test('gateway identity and replica path are validated when present', () => {
  const config = resolveConfig({
    transport: 'gateway',
    gatewayCommand: 'gateway-bridge',
    gatewayArgs: ['--config', 'gateway.json'],
    identity: IDENTITY,
    replicaPath: './replica',
  });
  assert.equal(config.identity, IDENTITY);
  assert.deepEqual(config.gatewayArgs, ['--config', 'gateway.json']);
  assert.equal(config.replicaPath, './replica');
  assert.throws(() => resolveConfig({ identity: IDENTITY.toUpperCase() }), ConfigError);
  assert.throws(() => resolveConfig({ identity: 'short' }), ConfigError);
  assert.throws(() => resolveConfig({ transport: 'other' }), ConfigError);
  assert.throws(() => resolveConfig({ gatewayArgs: 'not-an-array' }), ConfigError);
});
