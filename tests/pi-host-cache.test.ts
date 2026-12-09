/**
 * Guards the local-lab adapter cache: a rebuilt adapter must invalidate the
 * /tmp copy, and a non-shipped (numeric-checkpoint) adapter must be refused
 * loudly instead of silently patched.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { repositoryRoot } from './support/paths.js';

type PiHostHelpers = {
  adapterCacheStamp: (adapterDir: string) => string;
  assertShippedAdapter: (hostJsText: string) => void;
};

async function helpers(): Promise<PiHostHelpers> {
  const url = pathToFileURL(join(repositoryRoot(), 'scripts', 'local-lab', 'pi-host.mjs')).href;
  return (await import(url)) as PiHostHelpers;
}

test('adapterCacheStamp folds in the adapter dist build so a rebuild invalidates the cache', async () => {
  const { adapterCacheStamp } = await helpers();
  const dir = mkdtempSync(join(tmpdir(), 'pi-host-cache-'));
  try {
    mkdirSync(join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent'), { recursive: true });
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(
      join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'),
      JSON.stringify({ version: '1.8.0' }),
    );
    writeFileSync(join(dir, 'dist', 'cli.js'), 'export const cli = 1;\n');
    writeFileSync(join(dir, 'dist', 'host.js'), 'const native_checkpoint = 1;\n');

    const first = adapterCacheStamp(dir);
    assert.equal(adapterCacheStamp(dir), first); // stable while the build is unchanged

    writeFileSync(join(dir, 'dist', 'host.js'), 'const native_checkpoint = 2;\n');
    const rebuiltHost = adapterCacheStamp(dir);
    assert.notEqual(rebuiltHost, first); // a rebuild of host.js changes the stamp

    writeFileSync(join(dir, 'dist', 'cli.js'), 'export const cli = 100000;\n');
    assert.notEqual(adapterCacheStamp(dir), rebuiltHost); // a rebuild of cli.js changes the stamp
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assertShippedAdapter refuses numeric-checkpoint builds and accepts the shipped encoder', async () => {
  const { assertShippedAdapter } = await helpers();

  assert.doesNotThrow(() => assertShippedAdapter('const x = { native_checkpoint: encodeCheckpoint(frame.checkpoint) };\n'));
  assert.throws(
    () => assertShippedAdapter('const x = { native_checkpoint: frame.checkpoint };\n'),
    /native_checkpoint: encodeCheckpoint\(/,
  );
});
