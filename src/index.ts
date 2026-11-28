/**
 * TEMPORARY SCAFFOLD FILE
 *
 * This placeholder exists only to validate TypeScript compilation, tests,
 * package tarball generation, and CI/staging infrastructure before formal
 * implementation starts. Remove and replace this file when `Rovewire` core
 * contracts settle and the real `@rovewire-labs/dsh-rovewire` plugin is implemented.
 */

/** Temporary package identifier placeholder for build simulation. */
export const PLUGIN_NAME = '@rovewire-labs/dsh-rovewire';

/** Temporary marker indicating this module is a pre-implementation scaffold. */
export const TEMPORARY_SCAFFOLD = true;

/** Temporary Cordis-compatible context placeholder for build simulation. */
export interface PluginContext {
  readonly name?: string;
}

/**
 * TEMPORARY placeholder entry point.
 *
 * Remove and replace with the formal Cordis plugin implementation once the
 * package is ready for real development.
 */
export function apply(_ctx: PluginContext): void {}
