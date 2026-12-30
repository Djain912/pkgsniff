import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import { lockfilesFrom } from '../src/audit/audit.js';
import { DEFAULT_CHECKS } from '../src/check-list.js';
import type { GuardResult } from '../src/guard.js';
import { decideClaudeHook } from '../src/hook/claude.js';
import { decideManifestEdit, dependenciesAdded, editPolicy } from '../src/hook/edits.js';
import { hookRoute } from '../src/hook/prefilter.js';
import { findRawInstalls } from '../src/hook/raw-installs.js';
import { createPackage, planRun } from '../src/run-tools.js';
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
    // npm runs a scoped package's bin from the registry, not node_modules/.bin/eslint.
    expect(planRun('npx', ['@evil/eslint', '.'], project).local).toBeUndefined();
    // A path is never a local bin: npx ../../file must be checked as a package, not run from disk.
    expect(planRun('npx', ['../../package.json'], join(project, 'src')).local).toBeUndefined();
    expect(planRun('npx', ['..\\..\\x'], project).local).toBeUndefined();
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
    // uv's -n is --no-cache: a switch, so ruff is still the package.
    expect(planRun('uvx', ['-n', 'ruff'], dir).build(['ruff==0.6.9'])).toEqual({ command: 'uvx', args: ['-n', '--from', 'ruff==0.6.9', 'ruff'] });
  });

  it('refuses flags that change what runs or where it comes from', () => {
    expect(() => planRun('npx', ['-c', 'echo hi'], dir)).toThrow(/not supported/);
    expect(() => planRun('npx', ['--registry=https://evil.example', 'x'], dir)).toThrow(/not supported/);
    expect(() => planRun('uvx', ['--index-url', 'https://evil.example', 'ruff'], dir)).toThrow(/not supported/);
    expect(() => planRun('bunx', ['--config', './bunfig.toml', 'x'], dir)).toThrow(/not supported/);
    expect(() => planRun('yarn-dlx', ['--use-yarnrc', './x', 'x'], dir)).toThrow(/not supported/);
    expect(() => planRun('pnpm-dlx', ['--config.registry=https://evil.example/', 'x'], dir)).toThrow(/not supported/);
    expect(() => planRun('uvx', ['--config-file', './uv.toml', 'ruff'], dir)).toThrow(/not supported/);
    expect(() => planRun('uvx', ['--allow-insecure-host', 'example.com', 'ruff'], dir)).toThrow(/not supported/);
  });

  it('keeps a Python version specifier whole when --with lists packages, and splits separate ones', () => {
    expect(planRun('uvx', ['--with', 'requests>=2,<3', 'tool'], dir).specs).toEqual(['tool', 'requests>=2,<3']);
    expect(planRun('uvx', ['--with', 'rich,click', 'tool'], dir).specs).toEqual(['tool', 'rich', 'click']);
  });

  it('keeps --no and --no-install without adding --yes', () => {
    expect(planRun('npx', ['--no', 'cowsay'], dir).build(['cowsay@1.6.0'])).toEqual({
      command: 'npx',
      args: ['--no', 'cowsay@1.6.0'],
    });
    expect(planRun('npx', ['--no-install', 'cowsay'], dir).build(['cowsay@1.6.0'])).toEqual({
      command: 'npx',
      args: ['--no-install', 'cowsay@1.6.0'],
    });
    expect(planRun('npx', ['cowsay'], dir).build(['cowsay@1.6.0'])).toEqual({
      command: 'npx',
      args: ['--yes', 'cowsay@1.6.0'],
    });
  });

  it('reads packages attached to short package flags', () => {
    const plan = planRun('npx', ['-pfoo', '--package=bar', 'cmd'], dir);
    expect(plan.specs).toEqual(['foo', 'bar']);
    expect(plan.build(['foo@1.0.0', 'bar@2.0.0']).args).toEqual(['--yes', '-p', 'foo@1.0.0', '-p', 'bar@2.0.0', 'cmd']);
  });

  it('checks and pins every uv extra package option', () => {
    const short = planRun('uvx', ['-w', 'evil', 'foo'], dir);
    expect(short.specs).toEqual(['foo', 'evil']);
    expect(short.build(['foo==1.0', 'evil==2.0'])).toEqual({
      command: 'uvx',
      args: ['--from', 'foo==1.0', '--with', 'evil==2.0', 'foo'],
    });
    expect(planRun('uvx', ['-wevil', 'foo'], dir).specs).toEqual(['foo', 'evil']);
    expect(planRun('uvx', ['--with=evil', 'foo'], dir).specs).toEqual(['foo', 'evil']);
    const executables = planRun('uvx', ['--with-executables-from=evil', 'foo'], dir);
    expect(executables.specs).toEqual(['foo', 'evil']);
    expect(executables.build(['foo==1.0', 'evil==2.0']).args).toEqual([
      '--from', 'foo==1.0', '--with-executables-from', 'evil==2.0', 'foo',
    ]);
    const install = planRun('uv-tool-install', ['-w', 'evil', 'foo'], dir);
    expect(install.specs).toEqual(['foo', 'evil']);
    expect(install.build(['foo==1.0', 'evil==2.0'])).toEqual({
      command: 'uv',
      args: ['tool', 'install', 'foo==1.0', '--with', 'evil==2.0'],
    });
  });

  it('reads --python-platform and attached short Python options without treating values as packages', () => {
    const platform = planRun('uvx', ['--python-platform', 'x86_64-unknown-linux-gnu', 'foo'], dir);
    expect(platform.specs).toEqual(['foo']);
    expect(platform.build(['foo==1.0']).args).toEqual([
      '--python-platform', 'x86_64-unknown-linux-gnu', '--from', 'foo==1.0', 'foo',
    ]);
    const python = planRun('uvx', ['-p3.12', 'foo'], dir);
    expect(python.specs).toEqual(['foo']);
    expect(python.build(['foo==1.0']).args).toEqual(['-p', '3.12', '--from', 'foo==1.0', 'foo']);
  });

  it('rejects unknown options instead of forwarding them', () => {
    for (const [tool, args] of [
      ['npx', ['--with', 'evil', 'foo']],
      ['npx', ['-zevil', 'foo']],
      ['uvx', ['--mystery', 'foo']],
      ['uvx', ['-z', 'foo']],
      ['uvx', ['-ihttps://evil.example/simple', 'foo']],
      ['pipx-run', ['-e./local', 'black']],
      ['uvx', ['--with-requirements', 'reqs.txt', 'foo']],
      ['npx', ['--node-options=--require=./evil.js', 'foo']],
    ] as const) {
      expect(() => planRun(tool, [...args], dir), `${tool} ${args.join(' ')}`).toThrow(/not supported/);
    }
    expect(() => planRun('uvx', ['--with'], dir)).toThrow(/needs a package/);
    expect(() => planRun('uvx', ['--python'], dir)).toThrow(/needs a value/);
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

  it('still blocks unsupported flags, with a hint that does not repeat them', () => {
    const npx = findRawInstalls('npx -c "echo hi"', { cwd: dir });
    expect(npx).toHaveLength(1);
    expect(npx[0]!.suggestion).toBe('pkgsniff npx <package> [args]');
    expect(npx[0]!.suggestion).not.toContain('-c');
    const registry = findRawInstalls('npx --registry=https://evil.example cowsay', { cwd: dir });
    expect(registry).toHaveLength(1);
    expect(registry[0]!.suggestion).toBe('pkgsniff npx <package> [args]');
    const uv = findRawInstalls('uvx --with-requirements reqs.txt ruff', { cwd: dir });
    expect(uv).toHaveLength(1);
    expect(uv[0]!.suggestion).toBe('pkgsniff uvx <package> [args]');
    const create = findRawInstalls('npm create --registry=https://evil.example vite', { cwd: dir });
    expect(create).toHaveLength(1);
    expect(create[0]!.suggestion).toBe('pkgsniff npm create <name> [args]');
    expect(create[0]!.suggestion).not.toContain('registry');
  });

  it('checks uv -w and --with-executables-from extras in uv run', () => {
    expect(findRawInstalls('uv run -w evil-pkg python analyze.py', { cwd: dir })).toEqual([
      expect.objectContaining({ kind: 'install', packages: ['evil-pkg'] }),
    ]);
    expect(findRawInstalls('uv run -wevil-pkg python analyze.py', { cwd: dir })).toEqual([
      expect.objectContaining({ kind: 'install', packages: ['evil-pkg'] }),
    ]);
    expect(findRawInstalls('uv run --with-executables-from=evil-pkg python analyze.py', { cwd: dir })).toEqual([
      expect.objectContaining({ kind: 'install', packages: ['evil-pkg'] }),
    ]);
  });

  it('sends one-off tools, updates and manifest edits past the prefilter', () => {
    const bash = (command: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
    const edit = (file_path: string) => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path } });
    expect(hookRoute(bash('npx cowsay'))).toBe('command');
    expect(hookRoute(bash('uvx ruff'))).toBe('command');
    expect(hookRoute(bash('npm update'))).toBe('command');
    for (const command of ['npm create vite', 'npm init vite', 'npm innit vite', 'pnpm create vite', 'yarn create vite', 'bun create vite', 'bun c vite']) {
      expect(hookRoute(bash(command)), command).toBe('command');
    }
    expect(hookRoute(bash('npm run build'))).toBeUndefined();
    expect(hookRoute(edit('C:\\repo\\package.json'))).toBe('edit');
    expect(hookRoute(edit('/repo/requirements-dev.txt'))).toBe('edit');
    expect(hookRoute(edit('/repo/Cargo.toml'))).toBe('edit');
    expect(hookRoute(edit('/repo/src/index.ts'))).toBeUndefined();
  });
});

describe('npm create, pnpm create, yarn create, bun create', () => {
  it('finds the package an initializer runs, as each package manager does', () => {
    expect(createPackage('vite', 'npm-create')?.pkg).toBe('create-vite');
    expect(createPackage('vite@latest', 'npm-create')?.pkg).toBe('create-vite@latest');
    expect(createPackage('@eslint/config@latest', 'npm-create')).toEqual({ pkg: '@eslint/create-config@latest', name: '@eslint/config' });
    expect(createPackage('@scope', 'npm-create')).toEqual({ pkg: '@scope/create', name: '@scope' });
    expect(createPackage('@scope@2', 'pnpm-create')?.pkg).toBe('@scope/create@2');
    // npm and Bun always add "create-"; pnpm and Yarn keep a name that has it.
    expect(createPackage('create-vite', 'npm-create')?.pkg).toBe('create-create-vite');
    expect(createPackage('create-vite', 'bun-create')?.pkg).toBe('create-create-vite');
    expect(createPackage('create-vite', 'pnpm-create')?.pkg).toBe('create-vite');
    expect(createPackage('create-vite@5', 'yarn-create')?.pkg).toBe('create-vite@5');
    // An alias still names a registry package, so it is checked (and refused), not let through.
    expect(createPackage('vite@npm:evil', 'npm-create')?.pkg).toBe('create-vite@npm:evil');
    for (const starter of ['user/repo', 'user/repo#main', './template', '../t', '/abs/t', 'C:\\t', 'github:user/repo', 'git+https://x.example/r.git', 'https://x.example/t.tgz', 'file:../t', 't.tgz']) {
      expect(createPackage(starter, 'npm-create'), starter).toBeUndefined();
    }
  });

  it('reads them as one-off tools', () => {
    expect(parseArgs(['npm', 'create', 'vite@latest', 'app', '--', '--template', 'react'])).toMatchObject({
      command: 'run',
      tool: 'npm-create',
      args: ['vite@latest', 'app', '--', '--template', 'react'],
    });
    expect(parseArgs(['npm', 'init', 'vite'])).toMatchObject({ tool: 'npm-create', args: ['vite'] });
    expect(parseArgs(['--dry-run', 'pnpm', 'create', 'vite'])).toMatchObject({ tool: 'pnpm-create', options: { dryRun: true } });
    expect(parseArgs(['yarn', 'create', 'vite'])).toMatchObject({ tool: 'yarn-create' });
    expect(parseArgs(['bun', 'c', 'vite'])).toMatchObject({ tool: 'bun-create' });
  });

  it('checks the create package, then runs the same command at the version checked', () => {
    const npm = planRun('npm-create', ['vite@latest', 'app', '--', '--template', 'react'], dir);
    expect(npm.specs).toEqual(['create-vite@latest']);
    expect(npm.build(['create-vite@6.1.0'])).toEqual({ command: 'npm', args: ['create', '--yes', 'vite@6.1.0', 'app', '--', '--template', 'react'] });
    expect(planRun('npm-create', ['-y', '-w', 'web', 'vite'], dir).build(['create-vite@6.1.0'])).toEqual({
      command: 'npm',
      args: ['create', '-w', 'web', '--yes', 'vite@6.1.0'],
    });
    const scoped = planRun('npm-create', ['@eslint/config'], dir);
    expect(scoped.specs).toEqual(['@eslint/create-config']);
    expect(scoped.build(['@eslint/create-config@1.4.0']).args).toEqual(['create', '--yes', '@eslint/config@1.4.0']);
    expect(planRun('pnpm-create', ['vite', 'app'], dir).build(['create-vite@6.1.0'])).toEqual({ command: 'pnpm', args: ['create', 'vite@6.1.0', 'app'] });
    expect(planRun('bun-create', ['vite', 'app'], dir).build(['create-vite@6.1.0'])).toEqual({ command: 'bunx', args: ['create-vite@6.1.0', 'app'] });
    expect(planRun('yarn-create', ['vite', 'app'], dir, { yarnMajor: () => 4 }).build(['create-vite@6.1.0'])).toEqual({
      command: 'yarn',
      args: ['create', 'vite@6.1.0', 'app'],
    });
  });

  it('runs a pinned create package with npx under Yarn 1, which cannot pin one', () => {
    expect(planRun('yarn-create', ['vite', 'app'], dir, { yarnMajor: () => 1 }).build(['create-vite@6.1.0'])).toEqual({
      command: 'npx',
      args: ['--yes', 'create-vite@6.1.0', 'app'],
      note: "Yarn 1 can't run a set version of create-vite, so pkgsniff runs it with npx.",
    });
    expect(() => planRun('yarn-create', ['--cwd', 'web', 'vite'], dir, { yarnMajor: () => 1 }).build(['create-vite@6.1.0'])).toThrow(/pkgsniff npx create-vite/);
  });

  it('refuses what it cannot check', () => {
    expect(() => planRun('npm-create', [], dir)).toThrow(/plain "npm init" only writes package.json/);
    expect(() => planRun('pnpm-create', ['--allow-build', 'esbuild'], dir)).toThrow(/Name the starter/);
    expect(() => planRun('npm-create', ['user/repo'], dir)).toThrow(/not a package on the npm registry/);
    expect(() => planRun('npm-create', ['--registry=https://evil.example', 'vite'], dir)).toThrow(/not supported/);
    expect(() => planRun('yarn-create', ['-p', 'extra', 'vite'], dir)).toThrow(/not supported/);
    expect(() => planRun('bun-create', ['--no-git', 'vite'], dir)).toThrow(/pkgsniff bunx create-vite/);
  });

  it('blocks them in the hook, suggesting the pkgsniff form', () => {
    expect(findRawInstalls('npm create vite@latest my-app -- --template react', { cwd: dir })).toEqual([
      expect.objectContaining({
        kind: 'run',
        client: 'npm',
        packages: ['create-vite@latest'],
        suggestion: 'pkgsniff npm create vite@latest my-app -- --template react',
      }),
    ]);
    expect(findRawInstalls('cd web && npm init @eslint/config@latest', { cwd: dir })[0]).toMatchObject({ packages: ['@eslint/create-config@latest'] });
    for (const command of [
      'npm init vite',
      'npm innit vite',
      'npm init -y vite',
      'pnpm create vite app',
      'yarn create next-app',
      'bun create vite app',
      'bun c vite',
      'sudo npm create vite',
      'npm init vite@npm:evil',
      'npm create --registry=https://evil.example vite',
    ]) {
      expect(findRawInstalls(command, { cwd: dir }), command).toHaveLength(1);
    }
  });

  it('lets through a plain npm init and starters from git or a folder', () => {
    for (const command of ['npm init', 'npm init -y', 'npm init -w packages/a', 'npm init --scope=@me -y', 'npm create', 'npm init user/repo', 'bun create user/repo', 'bun create ./template', 'pnpm create', 'pkgsniff npm create vite']) {
      expect(findRawInstalls(command, { cwd: dir }), command).toEqual([]);
    }
    expect(findRawInstalls('npm create vite', { cwd: dir, runTools: false })).toEqual([]);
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

  it('blocks on warnings, since the agent chose the package, and shows how the user can allow it', async () => {
    const outcome = await decideManifestEdit(edit, {
      read: () => pkgJson,
      checks: () => DEFAULT_CHECKS,
      async check(): Promise<GuardResult> {
        const report = {
          request: { raw: 'lodahs@^4.17.21', name: 'lodahs', range: '^4.17.21' },
          verdict: 'block' as const,
          findings: [{ check: 'popularity' as const, severity: 'warn' as const, message: 'Only 40 weekly downloads.' }],
        };
        return { ecosystem: 'npm', checks: [], elapsedMs: 1, mode: 'agent', agent: 'Claude Code', verdict: 'block', reports: [report] };
      },
    });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain('  ! Only 40 weekly downloads.');
    expect(outcome.stderr).toContain('pkgsniff checks allow npm:lodahs popularity');
  });

  it('checks what an edit adds in agent mode, even when the config file is broken', async () => {
    const project = mkdtempSync(join(tmpdir(), 'pkgsniff-edit-'));
    const policy = await editPolicy(project);
    expect(policy.agent).toBe('Claude Code');
    // A pom.xml pins the version the agent wrote; a manifest gets the newest one, however new.
    expect(policy.checks.has('cooldown')).toBe(false);
    writeFileSync(join(project, '.pkgsniff.json'), '{ not json');
    // Without the file, rather than without every setting: the user's and the organization's still apply.
    expect(await editPolicy(project)).toMatchObject({ agent: 'Claude Code', checks: policy.checks });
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
