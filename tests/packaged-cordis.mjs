// Run next to the consumer's node_modules so the checkout cannot supply peers.
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import plugin from '@rovewire-labs/dsh-rovewire';

const ctx = new Context();
const fiber = ctx.plugin(plugin, { storage: 'memory' });
try {
  await fiber;
  const service = ctx.get('rovewire');
  assert.equal(service.storeKind, 'memory');
  assert.equal(service.connected, false);
  assert.equal(service.pid, undefined);
} finally {
  await fiber.dispose();
}
assert.equal(ctx.get('rovewire'), undefined);
