import { DEFAULT_CHECKS } from '../check-list.js';
import { loadConfig } from '../config.js';
import type { CheckId } from '../types.js';

/**
 * The checks on for the folder the agent works in; the defaults if its config can't be read.
 * A project's .pkgsniff.json can turn the hook's own checks on, but not off: it may come from
 * a repo nobody has reviewed yet. Your user config and PKGSNIFF_DISABLE can.
 */
export function hookChecks(cwd: unknown): ReadonlySet<CheckId> {
  const dir = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd();
  try {
    const checks = new Set(loadConfig({ cwd: dir }).checks);
    for (const id of loadConfig({ cwd: dir, project: null }).checks) if (id.startsWith('hook-')) checks.add(id);
    return checks;
  } catch {
    return DEFAULT_CHECKS;
  }
}
