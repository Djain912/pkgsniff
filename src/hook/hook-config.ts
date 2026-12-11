import { DEFAULT_CHECKS } from '../check-list.js';
import { loadConfig } from '../config.js';
import type { CheckId } from '../types.js';

/** The checks on for the folder the agent works in; the defaults if its config can't be read. */
export function hookChecks(cwd: unknown): ReadonlySet<CheckId> {
  try {
    return loadConfig({ cwd: typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd() }).checks;
  } catch {
    return DEFAULT_CHECKS;
  }
}
