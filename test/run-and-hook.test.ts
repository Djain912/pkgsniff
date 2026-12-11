import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import { lockfilesFrom } from '../src/audit/audit.js';
import { DEFAULT_CHECKS } from '../src/check-list.js';
import type { GuardResult } from '../src/guard.js';
import { decideClaudeHook } from '../src/hook/claude.js';
import { decideManifestEdit, dependenciesAdded } from '../src/hook/edits.js';
import { hookRoute } from '../src/hook/prefilter.js';
import { findRawInstalls } from '../src/hook/raw-installs.js';
import { planRun } from '../src/run-tools.js';
import type { CheckId, Client } from '../src/types.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pkgsniff-run-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('parseArgs: new commands and flags', () => {
  it('reads --enable, --disable and --deep anywhere', () => {
    const parsed = parseArgs(['npm', 'check', 'react', '--enable', 'vulnerabilities,size-jump', '--disable=popularity', '--deep']);
    expect(parsed).toMatchObject({ command: 'check', options: { enable: ['vulnerabilities,size-jump'], disable: ['popularity'], deep: true } });
    expect(() => parseArgs(['npm', 'check', 'react', '--enable'])).toThrow(/needs a list/);
  });

  it('reads the checks and audit commands', () => {
    expect(parseArgs(['checks'])).toMatchObject({ command: 'checks', action: 'list' });
    expect(parseArgs(['checks', 'enable', 'vulnerabilities', '--global'])).toMatchObject({ action: 'enable', ids: ['vulnerabilities'], global: true });
    expect(parseArgs(['checks', 'reset'])).toMatchObject({ action: 'reset', ids: [] });
    expect(() => parseArgs(['checks', 'disable'])).toThrow(/Name the checks/);
    expect(parseArgs(['audit', 'package-lock.json', '--json'])).toMatchObject({ command: 'audit', paths: ['package-lock.json'], options: { json: true } });
  });

  it("reads one-off tools, leaving everything after the package to the tool", () => {
    expect(parseArgs(['--dry-run', 'npx', 'eslint', '--json', '.'])).toMatchObject({
      command: 'run',
      tool: 'npx',
      args: ['eslint', '--json', '.'],
      options: { dryRun: true, json: false },
    });
    // ...and pkgsniff's own flags up to the package, so a dry run never runs the tool.
    expect(parseArgs(['npx', '--dry-run', '-y', 'cowsay', '--json'])).toMatchObject({ args: ['-y', 'cowsay', '--json'], options: { dryRun: true, json: false } });
    expect(parseArgs(['uvx', '--no-cache', '--dry-run', 'ruff'])).toMatchObject({ args: ['--no-cache', 'ruff'], options: { dryRun: true, noCache: false } });
    expect(parseArgs(['pnpm', 'dlx', 'create-vite', 'app'])).toMatchObject({ command: 'run', tool: 'pnpm-dlx', args: ['create-vite', 'app'] });
    expect(parseArgs(['uv', 'tool', 'install', 'ruff'])).toMatchObject({ tool: 'uv-tool-install', args: ['ruff'] });
    expect(parseArgs(['pipx', 'run', 'black', '.'])).toMatchObject({ tool: 'pipx-run', args: ['black', '.'] });
    expect(parseArgs(['bun', 'x', 'cowsay'])).toMatchObject({ tool: 'bunx', args: ['cowsay'] });
  });
});

describe('planRun', () => {
  it('runs npm tools at the version checked', () => {
    const plan = planRun('npx', ['-y', 'create-vite@latest', 'my-app', '--template', 'react'], dir);
    expect(plan.specs).toEqual(['create-vite@latest']);
    expect(plan.build(['create-vite@6.1.0'])).toEqual({ command: 'npx', args: ['--yes', 'create-vite@6.1.0', 'my-app', '--template', 'react'] });
  });

  it('checks every -p package and runs the named command', () => {
    const plan = planRun('npx', ['-p', 'typescript', '-p', 'ts-node', 'ts-node', 'x.ts'], dir);
    expect(plan.specs).toEqual(['typescript', 'ts-node']);
    expect(plan.build(['typescript@5.9.3', 'ts-node@10.9.2']).args).toEqual(['--yes', '-p', 'typescript@5.9.3', '-p', 'ts-node@10.9.2', 'ts-node', 'x.ts']);
    expect(planRun('pnpm-dlx', ['--package', 'cowsay', 'cowsay', 'hi'], dir).build(['cowsay@1.6.0'])).toEqual({
      command: 'pnpm',
      args: ['dlx', '--package', 'cowsay@1.6.0', 'cowsay', 'hi'],
    });
  });

  it("runs the project's own copy as it is", () => {
    const project = join(dir, 'proj');
    mkdirSync(join(project, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(project, 'node_modules', '.bin', 'eslint'), '');
    mkdirSync(join(project, 'src'), { recursive: true });
    expect(planRun('npx', ['eslint', '.'], join(project, 'src')).local?.command).toEqual({ command: 'npx', args: ['--yes', 'eslint', '.'] });
    expect(planRun('npx', ['eslint@9', '.'], project).local).toBeUndefined();
  });

  it('runs Python tools at the version checked', () => {
    const uvx = planRun('uvx', ['ruff@0.6.9', 'check', '.'], dir);
    expect(uvx.specs).toEqual(['ruff==0.6.9']);
    expect(uvx.build(['ruff==0.6.9'])).toEqual({ command: 'uvx', args: ['--from', 'ruff==0.6.9', 'ruff', 'check', '.'] });
    const from = planRun('uvx', ['--from', 'httpie', '--with', 'httpie-jwt', 'http', 'GET', 'x'], dir);
    expect(from.specs).toEqual(['httpie', 'httpie-jwt']);
    expect(from.build(['httpie==3.2.4', 'httpie-jwt==1.0']).args).toEqual(['--from', 'httpie==3.2.4', '--with', 'httpie-jwt==1.0', 'http', 'GET', 'x']);
    expect(planRun('pipx-run', ['black', '.'], dir).build(['black==25.1.0'])).toEqual({ command: 'pipx', args: ['run', '--spec', 'black==25.1.0', 'black', '.'] });
    expect(planRun('pipx-install', ['black', '--python', 'python3.12', 'isort'], dir).build(['black==25.1.0', 'isort==6.0.1'])).toEqual({
      command: 'pipx',
      args: ['install', '--python', 'python3.12', 'black==25.1.0', 'isort==6.0.1'],
    });
    expect(planRun('uv-tool-install', ['ruff'], dir).build(['ruff==0.6.9'])).toEqual({ command: 'uv', args: ['tool', 'install', 'ruff==0.6.9'] });
  });

  it('refuses flags that change what runs or where it comes from', () => {
    expect(() => planRun('npx', ['-c', 'echo hi'], dir)).toThrow(/not supported/);
    expect(() => planRun('npx', ['--registry=https://evil.example', 'x'], dir)).toThrow(/not supported/);
    expect(() => planRun('uvx', ['--index-url', 'https://evil.example', 'ruff'], dir)).toThrow(/not supported/);
  });
});

describe('hook: one-off tools and updates', () => {
  it('blocks npx, pnpm dlx, bunx, uvx and pipx, suggesting the pkgsniff form', () => {
    expect(findRawInstalls('npx -y create-vite@latest app', { cwd: dir })).toEqual([
      expect.objectContaining({ kind: 'run', suggestion: 'pkgsniff npx -y create-vite@latest app', packages: ['create-vite@latest'] }),
    ]);
    for (const command of ['pnpm dlx cowsay hi', 'pnpx cowsay', 'yarn dlx cowsay', 'bunx cowsay', 'bun x cowsay', 'npm exec -- cowsay', 'uvx ruff check', 'uv tool run ruff', 'uv tool install ruff', 'pipx run black .', 'pipx install black']) {
      expect(findRawInstalls(command, { cwd: dir }), command).toHaveLength(1);
    }
  });

  it("lets through pkgsniff itself, the project's own binaries and npx --no", () => {
    expect(findRawInstalls('npx pkgsniff npm install axios', { cwd: dir })).toEqual([]);
    expect(findRawInstalls('npx --no tsc', { cwd: dir })).toEqual([]);
    expect(findRawInstalls('npx eslint .', { cwd: join(dir, 'proj') })).toEqual([]);
    expect(findRawInstalls('npx cowsay', { cwd: dir, runTools: false })).toEqual([]);
  });

  it('blocks updates only when that check is on', () => {
    expect(findRawInstalls('npm update', { cwd: dir })).toEqual([]);
    const on = { cwd: dir, updates: true };
    expect(findRawInstalls('npm update lodash', on)).toEqual([expect.objectContaining({ kind: 'update', suggestion: 'pkgsniff npm install lodash' })]);
    expect(findRawInstalls('poetry update', on)[0]?.suggestion).toMatch(/^pkgsniff poetry add <package>/);
    expect(findRawInstalls('uv lock --upgrade-package requests', on)[0]).toMatchObject({ packages: ['requests'] });
    expect(findRawInstalls('cargo update -p serde', on)[0]).toMatchObject({ client: 'cargo', packages: ['serde'] });
    expect(findRawInstalls('uv lock', on)).toEqual([]);
    expect(findRawInstalls('cargo build', on)).toEqual([]);
  });

  it('says what was blocked and what to run', () => {
    const event = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npx cowsay hi' }, cwd: dir });
    const outcome = decideClaudeHook(event, DEFAULT_CHECKS);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain('downloads and runs a package without checking it first');
    expect(outcome.stderr).toContain('Run:         pkgsniff npx cowsay hi');
  });

  it('sends one-off tools, updates and manifest edits past the prefilter', () => {
    const bash = (command: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
    const edit = (file_path: string) => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path } });
    expect(hookRoute(bash('npx cowsay'))).toBe('command');
    expect(hookRoute(bash('uvx ruff'))).toBe('command');
    expect(hookRoute(bash('npm update'))).toBe('command');
    expect(hookRoute(bash('npm run build'))).toBeUndefined();
    expect(hookRoute(edit('C:\\repo\\package.json'))).toBe('edit');
    expect(hookRoute(edit('/repo/requirements-dev.txt'))).toBe('edit');
    expect(hookRoute(edit('/repo/Cargo.toml'))).toBe('edit');
    expect(hookRoute(edit('/repo/src/index.ts'))).toBeUndefined();
  });
});

describe('hook: manifest edits', () => {
  const pkgJson = JSON.stringify({ name: 'app', dependencies: { react: '^19.0.0' } }, null, 2);
  const edit = {
    tool_name: 'Edit',
    cwd: '/repo',
    tool_input: { file_path: '/repo/package.json', old_string: '"react": "^19.0.0"', new_string: '"react": "^19.0.0",\n    "lodahs": "^4.17.21"' },
  };

  it('finds the dependencies an edit adds', () => {
    expect(dependenciesAdded(edit, () => pkgJson)).toEqual([expect.objectContaining({ ecosystem: 'npm', name: 'lodahs', raw: 'lodahs@^4.17.21' })]);
    expect(dependenciesAdded({ ...edit, tool_input: { ...edit.tool_input, old_string: 'not there' } }, () => pkgJson)).toEqual([]);
  });

  const deps = (verdict: 'pass' | 'block', checks: ReadonlySet<CheckId> = DEFAULT_CHECKS) => {
    const seen: Array<{ client: Client; raws: string[] }> = [];
    return {
      seen,
      deps: {
        read: () => pkgJson,
        checks: () => checks,
        async check(client: Client, raws: string[]): Promise<GuardResult> {
          seen.push({ client, raws });
          return {
            ecosystem: 'npm',
            checks: [],
            elapsedMs: 1,
            mode: 'default',
            verdict,
            reports: raws.map((raw) => ({
              request: { raw, name: raw.split('@')[0]!, range: '' },
              verdict,
              findings: verdict === 'block' ? [{ check: 'existence' as const, severity: 'block' as const, message: 'Not found on registry.npmjs.org.' }] : [],
            })),
          };
        },
      },
    };
  };

  it('blocks an edit that adds a package that fails the checks', async () => {
    const { deps: d, seen } = deps('block');
    const outcome = await decideManifestEdit(edit, d);
    expect(seen).toEqual([{ client: 'npm', raws: ['lodahs@^4.17.21'] }]);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain('pkgsniff blocked this edit to package.json');
    expect(outcome.stderr).toContain('x Not found on registry.npmjs.org.');
  });

  it('lets other edits through, and does nothing when the check is off', async () => {
    expect((await decideManifestEdit(edit, deps('pass').deps)).exitCode).toBe(0);
    const off = new Set(DEFAULT_CHECKS);
    off.delete('hook-manifest-edits');
    const { deps: d, seen } = deps('block', off);
    expect((await decideManifestEdit(edit, d)).exitCode).toBe(0);
    expect(seen).toEqual([]);
  });
});

describe('audit: which lockfiles', () => {
  it('finds lockfiles in a folder and takes files as named', () => {
    const project = join(dir, 'audit');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package-lock.json'), '{}');
    writeFileSync(join(project, 'Cargo.lock'), '');
    expect(lockfilesFrom([], project)).toEqual([join(project, 'package-lock.json'), join(project, 'Cargo.lock')]);
    expect(lockfilesFrom(['Cargo.lock'], project)).toEqual([join(project, 'Cargo.lock')]);
    expect(() => lockfilesFrom(['missing.lock'], project)).toThrow(/does not exist/);
    expect(() => lockfilesFrom([], join(dir, 'proj'))).toThrow(/No lockfile here/);
  });
});
