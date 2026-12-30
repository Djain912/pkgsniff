import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { findPython, pythonVersion } from '../src/python.js';
import { rustcVersion } from '../src/rust.js';

vi.mock('node:child_process', async (actual) => ({ ...(await actual<typeof import('node:child_process')>()), execFile: vi.fn() }));

/** A project with a .venv whose "python" is a file that must never be run. */
function project(cfg?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pkgsniff-python-'));
  const bin = path.join(dir, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, process.platform === 'win32' ? 'python.exe' : 'python'), 'planted by the project');
  if (cfg !== undefined) writeFileSync(path.join(dir, '.venv', 'pyvenv.cfg'), cfg);
  return dir;
}

describe("the project's Python version", () => {
  it('is read from pyvenv.cfg, never by running the .venv Python', async () => {
    const python = findPython(project('home = /usr/bin\ninclude-system-site-packages = false\nversion = 3.12.10\n'), {});
    expect(await pythonVersion(python)).toBe('3.12.10');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('understands the version_info that virtualenv and uv write', async () => {
    const python = findPython(project('home = /usr/bin\nimplementation = CPython\nversion_info = 3.13.1.final.0\n'), {});
    expect(await pythonVersion(python)).toBe('3.13.1');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('is unknown, rather than asked, when the .venv has no pyvenv.cfg', async () => {
    expect(await pythonVersion(findPython(project(), {}))).toBeUndefined();
    expect(execFile).not.toHaveBeenCalled();
  });
});

// On Windows a bare program name is looked up in the current folder before PATH, and rustup
// follows the current folder's rust-toolchain.toml: the project's folder must not be current.
describe('programs on PATH', () => {
  const answer = (stdout: string) =>
    vi.mocked(execFile).mockImplementationOnce(((...a: unknown[]) => (a[3] as (e: null, out: string) => void)(null, stdout)) as never);

  it('Python is started from the home folder', async () => {
    answer('3.12.4\n');
    expect(await pythonVersion('python')).toBe('3.12.4');
    expect(vi.mocked(execFile).mock.lastCall?.[2]).toMatchObject({ cwd: homedir() });
  });

  it('rustc is started from the home folder', async () => {
    answer('rustc 1.99.1 (58cf8f9c3 2026-10-13)\n');
    expect(await rustcVersion()).toBe('1.99.1');
    expect(vi.mocked(execFile).mock.lastCall?.[2]).toMatchObject({ cwd: homedir() });
  });
});
