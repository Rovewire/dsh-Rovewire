/**
 * Desktop pack entry: `npm run pack:desktop`.
 *
 * It sets the explicit desktop pack target for both this invocation and the
 * `prepack` hook npm runs inside it, builds the entry point, and produces the
 * tarball in `dist/`. The default `npm pack` keeps the Android release path
 * (and its Linux-only probe assertions) unchanged.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const env = { ...process.env, ROVEWIRE_PACK_TARGET: 'desktop' };

const build = spawnSync(npm, ['run', 'build'], { stdio: 'inherit', env, shell: process.platform === 'win32' });
if (build.status !== 0) process.exit(build.status ?? 1);

// `dist` is a published directory: remove earlier tarballs so they never end
// up inside the next archive.
try {
  for (const entry of readdirSync('dist')) {
    if (entry.endsWith('.tgz')) rmSync(join('dist', entry), { force: true });
  }
} catch {
  // A missing dist is a build failure reported by npm pack itself.
}

const pack = spawnSync(npm, ['pack', '--pack-destination', 'dist'], { stdio: 'inherit', env, shell: process.platform === 'win32' });
process.exit(pack.status ?? 1);
