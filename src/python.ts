import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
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

/** "3.12.10" from the pyvenv.cfg next to a virtualenv's bin/ (venv writes "version", virtualenv and uv "version_info"). */
function venvVersion(python: string): string | undefined {
  try {
    const cfg = readFileSync(path.join(path.dirname(path.dirname(python)), 'pyvenv.cfg'), 'utf8');
    return /^\s*version(?:_info)?\s*=\s*(\d+\.\d+\.\d+)/m.exec(cfg)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * "3.12.10", or undefined when it can't be told. A virtualenv's Python (named by its path) is
 * read from pyvenv.cfg, never run: a cloned project can ship a .venv, and checking it must not
 * run the project's programs. Python on PATH is asked, asynchronously, so starting it (50–100 ms)
 * overlaps the registry requests instead of coming before them. It is started from the home folder:
 * on Windows a bare name is looked up in the current folder before PATH, and a project can ship a
 * python.exe (or a .python-version that a pyenv shim follows).
 */
export function pythonVersion(python: string): Promise<string | undefined> {
  if (path.basename(python) !== python) return Promise.resolve(venvVersion(python));
  return new Promise((resolve) => {
    try {
      execFile(
        python,
        ['-c', 'import sys;print("%d.%d.%d" % sys.version_info[:3])'],
        { cwd: os.homedir(), encoding: 'utf8', timeout: 5000, windowsHide: true },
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
