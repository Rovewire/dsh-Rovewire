import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRovewirePlugin } from '../../dist/index.js';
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
  const owned = process.env.ROVEWIRE_LAB_MODE === 'owned';
  const gateway = owned ? undefined : new LabGateway(join(directory, 'fixture'));
  const endpoint = owned ? ownedEndpoint(directory) : { gatewayMode: 'attached' };
  const adapters = {};
  if (gateway !== undefined) {
    const { createAttachedGateway } = await import('../../.test-dist/tests/fixtures/fake-gateway.js');
    adapters.attach = createAttachedGateway(gateway);
    ctx.effect(() => () => { gateway.close(); }, 'rovewire-local-lab');
  }
  const fiber = ctx.plugin(createRovewirePlugin(adapters), {
    transport: 'gateway',
    ...endpoint,
    storage: 'memory',
    replicaPath: join(directory, owned ? 'replica-owned' : 'replica'),
    device: owned ? { ...device, id: 'local-rust-gateway', label: '本机 Rust Gateway' } : device,
    // The lab adds a Full Access preset so the second confirmation can be
    // clicked through in the isolated Web profile; production stays read-only.
    permissionPresets: LAB_PERMISSION_PRESETS,
  });
  await fiber;
}

function ownedEndpoint(directory) {
  const bin = new URL('../../.test-dist/rust-gateway-target/debug/', import.meta.url);
  const gatewayCommand = new URL('rovewire-gateway-bridge', bin);
  const fixture = new URL('rovewire-gateway-fixture', bin);
  const state = join(directory, 'owned');
  const commandPath = fileURLToPath(gatewayCommand);
  const identity = execFileSync(commandPath, ['prepare', state, WORKSPACE_ID], { encoding: 'utf8' }).trim();
  return {
    gatewayMode: 'owned',
    gatewayCommand: commandPath,
    gatewayArgs: [fileURLToPath(fixture), join(state, 'gateway.json'), join(state, 'requester.json')],
    identity,
  };
}
