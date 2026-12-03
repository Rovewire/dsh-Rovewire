import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// This opt-in lab overlay adds foreign binding registration to the pinned Web Client.
const pkg = join(process.argv[2], 'node_modules/@deepseek-ai/dsh-api-session-controller');
const manifest = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'));
if (manifest.version !== '0.2.2-rc.3') throw new Error('The native lab targets DSH 0.2.2-rc.3');
const path = join(pkg, 'lib/client.js');
let client = await readFile(path, 'utf8');

function replaceOnce(before, after) {
  if (client.split(before).length !== 2) throw new Error('DSH Session Controller bundle layout does not match the lab overlay');
  client = client.replace(before, after);
}

if (client.includes("id.startsWith('rovewire-remote-')")) process.exit(0);
if (client.includes('registerRovewireLabBinding(')) {
  // Upgrade an overlay written before the three-column UI: widen the prefix guard.
  replaceOnce("if (!id.startsWith('rovewire-lab-') || this.binding(id) !== undefined || scopeOf(binding.ctx) !== id) {",
    "if (!(id.startsWith('rovewire-lab-') || id.startsWith('rovewire-remote-'))\n        || this.binding(id) !== undefined || scopeOf(binding.ctx) !== id) {");
  await writeFile(path, client);
  process.exit(0);
}

replaceOnce('scope(id){return this.scopes.get(id)?.ctx}', `
  rovewireLabBindings = new Map();
  registerRovewireLabBinding(binding) {
    const id = binding.sessionId;
    if (!(id.startsWith('rovewire-lab-') || id.startsWith('rovewire-remote-'))
        || this.binding(id) !== undefined || scopeOf(binding.ctx) !== id) {
      throw new Error('Invalid external Rovewire lab Session binding');
    }
    this.rovewireLabBindings.set(id, binding);
    return () => { if (this.rovewireLabBindings.get(id) === binding) this.rovewireLabBindings.delete(id); };
  }
  scope(id) { return this.rovewireLabBindings.get(id)?.ctx ?? this.scopes.get(id)?.ctx; }
`);
replaceOnce('sessionOf(ctx){const id=scopeOf(ctx);if(id===void 0)return void 0;const record=this.scopes.get(id);',
  'sessionOf(ctx){const id=scopeOf(ctx);if(id===void 0)return void 0;'
  + 'const lab=this.rovewireLabBindings.get(id);if(lab!==undefined&&scopeIdentityOf(lab.ctx)===scopeIdentityOf(ctx))return lab.session;'
  + 'const record=this.scopes.get(id);');
replaceOnce('binding(id){return this.scopes.get(id)?.binding}',
  'binding(id){return this.rovewireLabBindings.get(id)??this.scopes.get(id)?.binding}');
await writeFile(path, client);
