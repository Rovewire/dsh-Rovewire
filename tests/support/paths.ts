/**
 * Locate test fixtures from both the compiled (`.test-dist`) and source trees.
 *
 * TypeScript does not copy JSON fixtures into the output directory, so tests
 * resolve them from the repository root instead of next to the compiled file.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute repository root, found by walking up to the nearest `package.json`. */
export function repositoryRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(directory, 'package.json'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) throw new Error('Could not locate the repository root');
    directory = parent;
  }
}

/** Absolute path to a file under `tests/fixtures`. */
export function fixturePath(name: string): string {
  return join(repositoryRoot(), 'tests', 'fixtures', name);
}
