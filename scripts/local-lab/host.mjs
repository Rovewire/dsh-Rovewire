import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRovewirePlugin } from '../../dist/index.js';
import { isOwnedPiMode, startOwnedPiHost } from './pi-host.mjs';
import { LAB_CEILING, LAB_PERMISSION_PRESETS, LabGateway, WORKSPACE_ID } from './gateway.mjs';

const device = {
  id: 'local-simulator',
  label: '本机模拟设备',
  workspaces: [{ id: WORKSPACE_ID, label: '示例工作区 · 白名单', ceiling: LAB_CEILING }],
};

export const inject = ['webServer'];

/** Read the optional host-session scenario that switches the lab into host mode. */
function readScenario(directory) {
  const explicit = process.env.ROVEWIRE_LAB_SCENARIO;
  const path = explicit !== undefined && explicit !== '' ? explicit : join(directory, 'scenario.json');
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8'));
}

export async function apply(ctx) {
  const directory = process.env.ROVEWIRE_LAB_STATE;
  const server = ctx.webServer;
  if (directory === undefined || server.host !== '127.0.0.1') {
    throw new Error('The Rovewire lab requires its own state directory and a loopback DSH Web profile');
  }
  const labMode = process.env.ROVEWIRE_LAB_MODE ?? 'simulated';
  const legacyOwned = labMode === 'owned';
  const ownedPi = isOwnedPiMode(labMode);
  const owned = legacyOwned || ownedPi;
  const scenario = readScenario(directory);
  const hostMode = ownedPi || (scenario !== undefined && scenario.hostSessions !== false);
  const gateway = owned ? undefined : new LabGateway(join(directory, 'fixture'), scenario);
  let endpoint;
  if (ownedPi) {
    const piHost = await startOwnedPiHost(labMode, directory);
    endpoint = piHost.endpoint;
    ctx.effect(() => () => { void piHost.dispose(); }, 'rovewire-pi-host');
  } else {
    endpoint = legacyOwned ? ownedEndpoint(directory) : { gatewayMode: 'attached' };
  }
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
    // Host sessions use a dedicated replica so the disposable host lab can start
    // from a clean transcript without disturbing the DSH replica that the
    // composer-seat regression reopens.
    replicaPath: join(directory, owned ? 'replica-owned' : (hostMode ? 'replica-host' : 'replica')),
    device: owned ? { ...device, id: 'local-rust-gateway', label: '本机 Rust Gateway' } : device,
    // The lab adds a Full Access preset so the second confirmation can be
    // clicked through in the isolated Web profile; production stays read-only.
    permissionPresets: LAB_PERMISSION_PRESETS,
    // Host sessions are offered as an optional capability in host mode; the
    // Gateway advertises it only in enabled/continue-only scenario modes.
    ...(hostMode ? { hostSessions: true } : {}),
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
