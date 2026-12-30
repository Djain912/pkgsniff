import { execFile } from 'node:child_process';
import os from 'node:os';
import type { MetadataCache } from './cache.js';

const RUBY_KEY = 'rubygems:ruby-version';
/** Rubies change rarely. After an upgrade, an hour-old answer only means older gem versions are preferred. */
const RUBY_TTL_MS = 3_600_000;

/**
 * "3.3.6" from the ruby on PATH, or undefined; remembered for an hour. Started from the home folder,
 * never the project's: version managers follow a .ruby-version there, and on Windows a bare name is
 * looked up in the current folder before PATH (as for rustc, rust.ts).
 */
export async function installedRuby(cache: MetadataCache | undefined, now: Date): Promise<string | undefined> {
  const hit = cache?.get<string>(RUBY_KEY);
  const age = hit ? now.getTime() - hit.storedAt.getTime() : Number.NaN;
  if (hit && typeof hit.value === 'string' && age >= 0 && age < RUBY_TTL_MS) return hit.value;
  const version = await new Promise<string | undefined>((resolve) => {
    execFile('ruby', ['-e', 'print RUBY_VERSION'], { cwd: os.homedir(), timeout: 5_000, windowsHide: true }, (error, stdout) => {
      const out = String(stdout ?? '').trim();
      resolve(!error && /^\d+\.\d+\.\d+$/.test(out) ? out : undefined);
    });
  });
  if (version) cache?.set(RUBY_KEY, version, now);
  return version;
}
