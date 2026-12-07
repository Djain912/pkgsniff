import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * The Python that pip should run under: the active virtualenv, else a .venv in the
 * project folder, else python on PATH. On Windows "python3" is often the Microsoft
 * Store placeholder, so "python" is used there.
 */
export function findPython(cwd: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const inVenv = (dir: string) =>
    platform === 'win32' ? path.join(dir, 'Scripts', 'python.exe') : path.join(dir, 'bin', 'python');
  if (env.VIRTUAL_ENV) return inVenv(env.VIRTUAL_ENV);
  const local = inVenv(path.join(cwd, '.venv'));
  if (existsSync(local)) return local;
  return platform === 'win32' ? 'python' : 'python3';
}

/**
 * "3.12.10", or undefined when that Python can't be run. Asynchronous, so starting
 * Python (50–100 ms) overlaps the registry requests instead of coming before them.
 */
export function pythonVersion(python: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        python,
        ['-c', 'import sys;print("%d.%d.%d" % sys.version_info[:3])'],
        { encoding: 'utf8', timeout: 5000, windowsHide: true },
        (error, stdout) => {
          const out = String(stdout ?? '').trim();
          resolve(!error && /^\d+\.\d+\.\d+$/.test(out) ? out : undefined);
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}
