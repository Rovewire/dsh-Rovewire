import { join } from 'node:path';
import { createRovewirePlugin } from '../../dist/index.js';
import { createAttachedGateway } from '../../.test-dist/tests/fixtures/fake-gateway.js';
import { LAB_CEILING, LAB_PERMISSION_PRESETS, LabGateway, WORKSPACE_ID } from './gateway.mjs';

const device = {
  id: 'local-simulator',
  label: '本机模拟设备',
  workspaces: [{ id: WORKSPACE_ID, label: '示例工作区 · 白名单', ceiling: LAB_CEILING }],
};

export const inject = ['webServer'];

export async function apply(ctx) {
  const directory = process.env.ROVEWIRE_LAB_STATE;
  const server = ctx.webServer;
  if (directory === undefined || server.host !== '127.0.0.1') {
    throw new Error('The Rovewire lab requires its own state directory and a loopback DSH Web profile');
  }
  const gateway = new LabGateway(join(directory, 'fixture'));
  const fiber = ctx.plugin(createRovewirePlugin({ attach: createAttachedGateway(gateway) }), {
    transport: 'gateway',
    gatewayMode: 'attached',
    storage: 'memory',
    replicaPath: join(directory, 'replica'),
    device,
    // The lab adds a Full Access preset so the second confirmation can be
    // clicked through in the isolated Web profile; production stays read-only.
    permissionPresets: LAB_PERMISSION_PRESETS,
  });
  await fiber;
  ctx.effect(() => () => { gateway.close(); }, 'rovewire-local-lab');
}
