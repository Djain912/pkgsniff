import { DEFAULT_CHECKS } from '../check-list.js';
import { loadConfig, type ConfigInputs, type LoadedConfig } from '../config.js';
import type { CheckId } from '../types.js';

/**
 * The config for the folder the agent works in. A file that can't be read is left out rather than taking the
 * others with it: first the project's, then the user's, so the organization's policy still applies. Undefined
 * when even that fails (the policy file itself can't be read).
 */
export function readableConfig(cwd: string, more: Partial<ConfigInputs> = {}): LoadedConfig | undefined {
  for (const without of [{}, { project: null }, { project: null, userFile: null }]) {
    try {
      return loadConfig({ cwd, ...more, ...without });
    } catch {
      // Try again with fewer files.
    }
  }
  return undefined;
}

/**
 * The checks on for the folder the agent works in; the defaults if no config can be read.
 * A project's .pkgsniff.json can turn the hook's own checks on, but not off: it may come from
 * a repo nobody has reviewed yet. Your user config and PKGSNIFF_DISABLE can.
 */
export function hookChecks(cwd: unknown): ReadonlySet<CheckId> {
  const dir = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd();
  const config = readableConfig(dir);
  if (!config) return DEFAULT_CHECKS;
  const checks = new Set(config.checks);
  for (const id of readableConfig(dir, { project: null })?.checks ?? []) if (id.startsWith('hook-')) checks.add(id);
  return checks;
}
