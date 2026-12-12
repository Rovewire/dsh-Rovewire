import assert from 'node:assert/strict';
import test from 'node:test';
import { ExchangePanel } from '../src/exchange-client.js';
import type { GatewayTransport } from '../src/gateway-transport.js';
import type { RemoteUiSettingsController } from '../src/remote-ui.js';

test('select a configured legacy reader before discovery and never change routes for a pending write', async () => {
  const caps = ['host_session_v1'];
  const transport = { connect: async () => ({ capabilities: caps, identity: 'a'.repeat(64), address: 'b'.repeat(64) }),
    hostExchange: async () => assert.fail('no probe') } as unknown as GatewayTransport;
  let calls = 0;
  const settings = {} as RemoteUiSettingsController;
  const panel = new ExchangePanel(transport, settings, {
    state: async () => ({ selected: 'legacy' }), action: async () => ({ n: ++calls }), failure: () => ({})
  });
  await assert.rejects(new ExchangePanel(transport, settings).state(), { code: 'unsupported_capability' });
  assert.deepEqual(await panel.state(), { selected: 'legacy' });
  assert.deepEqual(await panel.action({ type: 'sync' }), { n: 1 });
  caps.push('host_session_v1_r2');
  await assert.rejects(panel.action({ type: 'submit' }), { code: 'outcome_unknown' });
  assert.equal(calls, 1);
});
