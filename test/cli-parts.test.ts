import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs, splitArgs } from '../src/args.js';
import { detectProjects } from '../src/detect.js';
import { projectRustVersion } from '../src/rust.js';
import { count, duration } from '../src/format.js';
import { formatCommand, quoteForCmd, runCommand } from '../src/install.js';
import { editDistance, findLookalike, suggestName } from '../src/similarity.js';
import { UsageError } from '../src/types.js';

const NO_OPTIONS = { strict: false, relaxed: false, json: false, dryRun: false, noCache: false, enable: [], disable: [], deep: false };

describe('parseArgs', () => {
  it('reads the package manager, the command and the remaining arguments', () => {
    expect(parseArgs(['npm', 'i', 'react', '-D'])).toEqual({
      command: 'install',
      client: 'npm',
      args: ['react', '-D'],
      add: false,
      options: NO_OPTIONS,
    });
    expect(parseArgs(['pnpm', 'add', 'zod'])).toMatchObject({ client: 'pnpm', add: true });
    expect(parseArgs(['bun', 'check', 'zod'])).toMatchObject({ command: 'check', client: 'bun' });
  });

  it('accepts pip, uv, uv pip and poetry', () => {
    expect(parseArgs(['pip', 'install', 'requests'])).toMatchObject({ command: 'install', client: 'pip', args: ['requests'] });
    expect(parseArgs(['uv', 'add', 'httpx', '--dev'])).toMatchObject({ client: 'uv', args: ['httpx', '--dev'] });
    expect(parseArgs(['uv', 'pip', 'install', 'httpx'])).toMatchObject({ client: 'uv-pip', args: ['httpx'] });
    expect(parseArgs(['poetry', 'add', 'httpx'])).toMatchObject({ client: 'poetry' });
    expect(parseArgs(['pip', 'check', 'requests'])).toMatchObject({ command: 'check', client: 'pip' });
  });

  it('accepts maven (or mvn) and gradle', () => {
    expect(parseArgs(['maven', 'add', 'com.google.guava:guava', '--scope', 'test'])).toMatchObject({ command: 'install', client: 'maven' });
    expect(parseArgs(['mvn', 'check', 'junit:junit'])).toMatchObject({ command: 'check', client: 'maven', args: ['junit:junit'] });
    expect(parseArgs(['gradle', 'add', 'com.google.guava:guava'])).toMatchObject({ client: 'gradle' });
    expect(splitArgs('install', 'maven', ['--scope', 'test', 'junit:junit'])).toMatchObject({ specs: ['junit:junit'], passthrough: ['--scope', 'test'] });
    expect(splitArgs('install', 'gradle', ['--configuration', 'testImplementation', 'junit:junit']).specs).toEqual(['junit:junit']);
  });

  it('tells cargo add (a dependency) from cargo install (a tool)', () => {
    expect(parseArgs(['cargo', 'add', 'serde', '-F', 'derive'])).toMatchObject({ command: 'install', client: 'cargo', args: ['serde', '-F', 'derive'] });
    expect(parseArgs(['cargo', 'install', 'ripgrep'])).toMatchObject({ command: 'install', client: 'cargo-install', args: ['ripgrep'] });
    expect(parseArgs(['cargo', 'check', 'serde'])).toMatchObject({ command: 'check', client: 'cargo' });
    expect(() => parseArgs(['cargo-install', 'ripgrep'])).toThrow(/Unknown command "cargo-install"/);
  });

  it('takes its own flags anywhere and does not forward them', () => {
    expect(parseArgs(['--json', 'install', 'react', '--strict', '--dry-run'])).toEqual({
      command: 'install',
      client: undefined,
      args: ['react'],
      add: false,
      options: { ...NO_OPTIONS, strict: true, json: true, dryRun: true },
    });
  });

  it('understands help and version', () => {
    expect(parseArgs([])).toEqual({ command: 'help' });
    expect(parseArgs(['--version'])).toEqual({ command: 'version' });
  });

  it('parses init options', () => {
    expect(parseArgs(['init'])).toEqual({
      command: 'init',
      targets: ['claude', 'agents', 'cursor'],
      hook: 'project',
      agents: [],
      options: NO_OPTIONS,
    });
    expect(parseArgs(['init', '--only', 'agents,cursor', '--dry-run'])).toMatchObject({
      targets: ['agents', 'cursor'],
      hook: 'none', // the hook is a Claude Code feature
      options: { dryRun: true },
    });
    expect(parseArgs(['init', '--local-hook'])).toMatchObject({ hook: 'local' });
    expect(parseArgs(['init', '--only=claude', '--no-hook'])).toMatchObject({ targets: ['claude'], hook: 'none' });
    expect(() => parseArgs(['init', '--only', 'vscode'])).toThrow(/Unknown init target "vscode"/);
    expect(() => parseArgs(['init', '--force'])).toThrow(/Unknown option --force/);
    expect(parseArgs(['init', '--agent', 'codex,cursor'])).toMatchObject({ hook: 'none', agents: ['codex', 'cursor'] });
    expect(parseArgs(['init', '--agent=claude,cline', '--local-hook'])).toMatchObject({ hook: 'local', agents: ['cline'] });
    expect(parseArgs(['init', '--agent', 'all'])).toMatchObject({
      hook: 'project',
      agents: ['codex', 'copilot', 'cursor', 'gemini', 'devin', 'windsurf', 'cline', 'opencode'],
    });
    expect(parseArgs(['init', '--agent', 'all', '--no-hook'])).toMatchObject({ hook: 'none', agents: [] });
    expect(() => parseArgs(['init', '--agent', 'codex,vim'])).toThrow(/Unknown agent "vim"/);
    expect(() => parseArgs(['init', '--agent'])).toThrow(/--agent needs a list/);
  });

  it('parses --relaxed, and refuses it together with --strict', () => {
    expect(parseArgs(['npm', 'install', 'esbuild', '--relaxed'])).toMatchObject({
      options: { relaxed: true, strict: false },
      args: ['esbuild'], // not forwarded
    });
    expect(() => parseArgs(['npm', 'check', 'x', '--strict', '--relaxed'])).toThrow(/either --strict or --relaxed/);
  });

  it('parses cache commands and --no-cache', () => {
    expect(parseArgs(['cache', 'clear'])).toEqual({ command: 'cache', action: 'clear' });
    expect(parseArgs(['cache', 'dir'])).toEqual({ command: 'cache', action: 'dir' });
    expect(() => parseArgs(['cache'])).toThrow(/pkgsniff cache clear/);
    expect(parseArgs(['npm', 'check', 'react', '--no-cache'])).toMatchObject({ options: { noCache: true } });
  });

  it('parses the hook command', () => {
    expect(parseArgs(['hook', 'claude'])).toEqual({ command: 'hook', agent: 'claude' });
    expect(() => parseArgs(['hook'])).toThrow(UsageError);
  });

  it.each([
    [['npm'], /Missing command, e.g. "pkgsniff npm install/],
    [['uv'], /Missing command, e.g. "pkgsniff uv add/],
    [['npm', 'publish'], /Unknown command "publish"/],
    [['check'], /at least one package/],
    [['pip', 'check', '--strict'], /at least one package/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe('splitArgs', () => {
  it('splits packages from npm flags and keeps flag values with their flag', () => {
    expect(splitArgs('install', 'npm', ['react', '-D', '--workspace', 'web', 'zod@3', '--registry=https://r.example'])).toEqual({
      specs: ['react', 'zod@3'],
      passthrough: ['-D', '--workspace', 'web', '--registry=https://r.example'],
      registry: 'https://r.example',
    });
    expect(splitArgs('install', 'pnpm', ['zod', '--filter', 'web'])).toEqual({
      specs: ['zod'],
      passthrough: ['--filter', 'web'],
      registry: undefined,
    });
    expect(splitArgs('install', 'npm', ['--ci'])).toMatchObject({ specs: [], passthrough: ['--ci'] });
  });

  it("uses each package manager's own flags", () => {
    // pip -r takes a file; npm -f is just --force.
    expect(splitArgs('install', 'pip', ['-r', 'requirements.txt', 'requests', '-U'])).toMatchObject({
      specs: ['requests'],
      passthrough: ['-r', 'requirements.txt', '-U'],
    });
    expect(splitArgs('install', 'npm', ['-f', 'react'])).toMatchObject({ specs: ['react'], passthrough: ['-f'] });
    // pip's -c is a constraints file and -C a build setting, not uv's --config-file.
    expect(splitArgs('install', 'pip', ['-c', 'constraints.txt', '-C', 'k=v', 'requests'])).toMatchObject({
      specs: ['requests'],
      passthrough: ['-c', 'constraints.txt', '-C', 'k=v'],
    });
    expect(splitArgs('install', 'uv', ['--group', 'test', 'pytest'])).toMatchObject({ specs: ['pytest'] });
    expect(splitArgs('install', 'poetry', ['-G', 'dev', 'pytest'])).toMatchObject({ specs: ['pytest'] });
    expect(splitArgs('check', 'pip', ['requests', '-i', 'https://idx.example/simple'])).toEqual({
      specs: ['requests'],
      passthrough: [],
      registry: 'https://idx.example/simple',
    });
    expect(splitArgs('install', 'cargo', ['-F', 'serde/derive', 'serde', '--registry', 'crates-io', '-p', 'web'])).toEqual({
      specs: ['serde'],
      passthrough: ['-F', 'serde/derive', '--registry', 'crates-io', '-p', 'web'],
      registry: undefined,
    });
  });

  it('folds cargo install --version into the crate', () => {
    expect(splitArgs('install', 'cargo-install', ['ripgrep', '--version', '14.1.0', '--locked'])).toMatchObject({
      specs: ['ripgrep@14.1.0'],
      passthrough: ['--locked'],
    });
    expect(splitArgs('check', 'cargo-install', ['--vers=14.1.0', 'ripgrep']).specs).toEqual(['ripgrep@14.1.0']);
    expect(() => splitArgs('install', 'cargo-install', ['a', 'b', '--version', '1.0.0'])).toThrow(/exactly one crate/);
  });

  it.each([
    ['check', 'npm', ['react', '-D'], /Unknown option -D for check/],
    ['check', 'pip', ['-i', 'https://idx.example/simple'], /at least one package/],
    ['install', 'npm', ['react', '--tag', 'next'], /--tag is not supported/],
    ['install', 'npm', ['react', '--registry'], /--registry needs a value/],
    ['install', 'pip', ['requests', '--pre'], /--pre is not supported/],
    ['install', 'pip', ['requests', '--extra-index-url', 'https://x'], /an extra index can serve a different package/],
    ['install', 'uv', ['requests', '--index', 'https://x'], /--index is not supported/],
    ['install', 'cargo', ['serde', '--git', 'https://github.com/serde-rs/serde'], /For a git dependency, run cargo directly/],
    ['install', 'cargo', ['--path', '../local'], /For a local crate, run cargo directly/],
    ['install', 'cargo', ['serde', '--registry', 'corp'], /--registry corp is not supported/],
    ['install', 'cargo-install', ['ripgrep', '--index', 'sparse+https://x/'], /--index is not supported/],
    // Other spellings of the same source-changing flags.
    ['install', 'pip', ['six', '-fhttps://evil.example/'], /-f\) is not supported/],
    ['install', 'pip', ['six', '-qUfhttps://evil.example/'], /\(-f\) is not supported/],
    ['install', 'pip', ['six', '--extra-index=https://evil.example/'], /\(--extra-index-url\) is not supported/],
    ['install', 'pip', ['six', '--find', 'https://evil.example/'], /\(--find-links\) is not supported/],
    ['install', 'pip', ['six', '--no-binary', ':all:'], /--no-binary is not supported/],
    ['install', 'uv', ['six', '--no-binary-package', 'six'], /--no-binary-package is not supported/],
    ['install', 'poetry', ['six', '--source', 'private'], /--source is not supported/],
    ['install', 'npm', ['zod', '--@acme:registry=https://evil.example/'], /scoped registry/],
    ['install', 'npm', ['zod', '--userconfig', './x.npmrc'], /--userconfig is not supported/],
    ['install', 'cargo', ['serde', '--config', 'source.crates-io.replace-with="x"'], /--config is not supported/],
    ['install', 'pnpm', ['zod', '--config.registry=https://evil.example/'], /--config\.registry is not supported/],
    ['install', 'pnpm', ['zod', '--config.@acme:registry=https://evil.example/'], /--config\.@acme:registry is not supported/],
    ['install', 'bun', ['zod', '--config', './bunfig.toml'], /--config is not supported/],
    ['install', 'bun', ['zod', '-c', './bunfig.toml'], /-c is not supported/],
    ['install', 'yarn', ['zod', '--use-yarnrc', './x'], /--use-yarnrc is not supported/],
    ['install', 'uv', ['six', '--config-file', './uv.toml'], /--config-file is not supported/],
    ['install', 'uv', ['six', '--allow-insecure-host', 'example.com'], /--allow-insecure-host is not supported/],
    ['install', 'uv-pip', ['six', '--config-file', './uv.toml'], /--config-file is not supported/],
    ['install', 'npm', ['zod', '--script-shell', '/bin/sh'], /--script-shell is not supported/],
  ] as const)('%s with %s rejects %j', (command, client, args, message) => {
    expect(() => splitArgs(command, client, [...args])).toThrow(message);
  });

  it('reads attached and abbreviated registry flags as the registry', () => {
    expect(splitArgs('install', 'pip', ['six', '-ihttps://idx.example/simple'])).toMatchObject({
      specs: ['six'],
      registry: 'https://idx.example/simple',
    });
    expect(splitArgs('install', 'uv', ['six', '-ihttps://idx.example/simple']).registry).toBe('https://idx.example/simple');
    expect(splitArgs('install', 'npm', ['zod', '--reg=https://r.example'])).toMatchObject({ specs: ['zod'], registry: 'https://r.example' });
    // Long flags that are valid on their own aren't read as abbreviations.
    expect(splitArgs('install', 'uv', ['--extra', 'cli', 'httpx'])).toMatchObject({ specs: ['httpx'], registry: undefined });
    expect(splitArgs('install', 'pip', ['six', '--prefix', '/opt/x'])).toMatchObject({ specs: ['six'], passthrough: ['--prefix', '/opt/x'] });
  });

  it('knows which flags take a value in each npm-registry client', () => {
    // pnpm -w is --workspace-root, a switch: the package after it must still be checked.
    expect(splitArgs('install', 'pnpm', ['-D', '-w', 'vitest']).specs).toEqual(['vitest']);
    expect(splitArgs('install', 'pnpm', ['--workspace', 'zod']).specs).toEqual(['zod']);
    expect(splitArgs('install', 'pnpm', ['-F', 'web', 'zod']).specs).toEqual(['zod']);
    expect(splitArgs('install', 'npm', ['-w', 'web', 'zod']).specs).toEqual(['zod']);
    expect(splitArgs('install', 'npm', ['-F', 'zod']).specs).toEqual(['zod']);
    expect(splitArgs('install', 'yarn', ['-C', 'zod']).specs).toEqual(['zod']);
    expect(splitArgs('install', 'yarn', ['-E', 'zod']).specs).toEqual(['zod']);
  });
});

describe('detectProjects', () => {
  const tempDir = () => mkdtempSync(path.join(tmpdir(), 'pkgsniff-'));
  const npm = [{ ecosystem: 'npm', client: 'npm' }];
  const project = (files: Record<string, string>) => {
    const root = tempDir();
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(root, name), content);
    return root;
  };

  it('finds package.json in the folder or a parent inside the repo', () => {
    const root = tempDir();
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'packages', 'web'), { recursive: true });
    expect(detectProjects(path.join(root, 'packages', 'web'))).toEqual([]);
    writeFileSync(path.join(root, 'package.json'), '{}');
    expect(detectProjects(path.join(root, 'packages', 'web'))).toEqual(npm);
  });

  it('outside a repository, only looks in the folder itself', () => {
    const root = project({ 'package.json': '{}' });
    mkdirSync(path.join(root, 'sub'));
    expect(detectProjects(root)).toEqual(npm);
    expect(detectProjects(path.join(root, 'sub'))).toEqual([]);
  });

  it.each([
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
  ])('picks the npm package manager from %s', (lockfile, client) => {
    expect(detectProjects(project({ 'package.json': '{}', [lockfile]: '' }))).toEqual([{ ecosystem: 'npm', client }]);
  });

  it('uses the workspace root lockfile from a sub-package, and the packageManager field', () => {
    const root = tempDir();
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });
    writeFileSync(path.join(root, 'package.json'), '{}');
    writeFileSync(path.join(root, 'pnpm-lock.yaml'), '');
    writeFileSync(path.join(root, 'apps', 'web', 'package.json'), '{}');
    expect(detectProjects(path.join(root, 'apps', 'web'))[0]?.client).toBe('pnpm');
    expect(detectProjects(project({ 'package.json': '{"packageManager":"yarn@4.1.0"}' }))[0]?.client).toBe('yarn');
  });

  it.each([
    [{ 'requirements.txt': 'requests\n' }, 'pip'],
    [{ 'pyproject.toml': '[project]\nname = "x"\n' }, 'pip'],
    [{ 'pyproject.toml': '[project]\n', 'uv.lock': '' }, 'uv'],
    [{ 'pyproject.toml': '[tool.uv]\ndev-dependencies = []\n' }, 'uv'],
    [{ 'pyproject.toml': '[tool.poetry]\nname = "x"\n' }, 'poetry'],
    [{ 'pyproject.toml': '', 'poetry.lock': '' }, 'poetry'],
  ])('picks the Python package manager from %j', (files, client) => {
    expect(detectProjects(project(files))).toEqual([{ ecosystem: 'pypi', client }]);
  });

  it('finds Rust projects, and Tauri-style folders that are also JavaScript', () => {
    expect(detectProjects(project({ 'Cargo.toml': '[package]\nname = "x"\n' }))).toEqual([{ ecosystem: 'crates', client: 'cargo' }]);
    expect(detectProjects(project({ 'Cargo.toml': '', 'package.json': '{}' }))).toEqual([
      { ecosystem: 'npm', client: 'npm' },
      { ecosystem: 'crates', client: 'cargo' },
    ]);
  });

  it('finds Maven and Gradle projects; Gradle wins when a folder has both', () => {
    expect(detectProjects(project({ 'pom.xml': '<project/>' }))).toEqual([{ ecosystem: 'maven', client: 'maven' }]);
    expect(detectProjects(project({ 'build.gradle.kts': '' }))).toEqual([{ ecosystem: 'maven', client: 'gradle' }]);
    expect(detectProjects(project({ 'settings.gradle': '', 'pom.xml': '' }))).toEqual([{ ecosystem: 'maven', client: 'gradle' }]);
  });

  it("reads the project's rust-version, inherited from the workspace too", () => {
    expect(projectRustVersion(project({ 'Cargo.toml': '[package]\nname = "x"\nrust-version = "1.75"\n' }))).toBe('1.75');
    expect(projectRustVersion(project({ 'Cargo.toml': '[package]\nname = "x"\n' }))).toBeUndefined();
    expect(projectRustVersion(project({ 'Cargo.toml': '[package\n' }))).toBeUndefined();

    const root = tempDir();
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'crates', 'app'), { recursive: true });
    writeFileSync(path.join(root, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n[workspace.package]\nrust-version = "1.80"\n');
    writeFileSync(path.join(root, 'crates', 'app', 'Cargo.toml'), '[package]\nname = "app"\nrust-version.workspace = true\n');
    expect(projectRustVersion(path.join(root, 'crates', 'app'))).toBe('1.80');
  });

  it('reports both when a folder is a JavaScript and a Python project', () => {
    expect(detectProjects(project({ 'package.json': '{}', 'pnpm-lock.yaml': '', 'pyproject.toml': '[tool.uv]\n' }))).toEqual([
      { ecosystem: 'npm', client: 'pnpm' },
      { ecosystem: 'pypi', client: 'uv' },
    ]);
  });
});

describe('similarity', () => {
  it('counts swaps of neighbouring letters as one edit', () => {
    expect(editDistance('react', 'raect')).toBe(1);
    expect(editDistance('lodash', 'lodahs')).toBe(1);
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(editDistance('abc', 'abcdefgh', 2)).toBe(3);
  });

  it('finds lookalikes but not the real thing', () => {
    const popular = new Set(['express', 'cross-env', 'lodash']);
    expect(findLookalike('expres', popular)).toBe('express');
    expect(findLookalike('Cross_Env', popular)).toBe('cross-env');
    expect(findLookalike('express', popular)).toBeUndefined();
    expect(findLookalike('fastify', popular)).toBeUndefined();
  });

  it('suggests close names for missing packages', () => {
    expect(suggestName('reqeusts', new Set(['request', 'react']))).toBe('request');
    expect(suggestName('zzzzzz', new Set(['request']))).toBeUndefined();
  });
});

describe('formatting', () => {
  it('formats durations and counts', () => {
    expect(duration(5 * 60_000)).toBe('5 minutes');
    expect(duration(3 * 3_600_000)).toBe('3 hours');
    expect(duration(12 * 86_400_000)).toBe('12 days');
    expect(duration(15 * 365.25 * 86_400_000)).toBe('15 years');
    expect(count(274_000_000)).toBe('274M');
    expect(count(12_340)).toBe('12.3k');
    expect(count(950)).toBe('950');
  });
});

describe('Windows command quoting', () => {
  it('quotes arguments cmd.exe would split or interpret', () => {
    expect(quoteForCmd('react@19.2.0')).toBe('react@19.2.0');
    expect(quoteForCmd('a&b')).toBe('"a&b"');
    expect(quoteForCmd('>=1 <2')).toBe('">=1 <2"');
    // A trailing backslash would escape the closing quote and merge the next arguments into this one.
    expect(quoteForCmd('C:\\a b\\')).toBe('"C:\\a b\\\\"');
    expect(quoteForCmd('C:\\nodejs\\')).toBe('C:\\nodejs\\');
  });

  it('refuses arguments that cannot be quoted safely', () => {
    expect(() => quoteForCmd('%PATH%')).toThrow(UsageError);
    expect(() => quoteForCmd('a"b')).toThrow(UsageError);
  });

  it('shows commands readably', () => {
    expect(formatCommand({ command: 'npm', args: ['install', '-D', 'a@1.0.0'] })).toBe('npm install -D a@1.0.0');
  });

  it('passes ! and spaces through unchanged and returns the exit code', async () => {
    // On Windows this goes through cmd.exe /v:off, so !OS! is not expanded even if delayed expansion is on.
    const args = ['-e', "process.exit(process.argv[1] === 'a!OS!b c' && process.argv[2] === '!x' ? 7 : 3)", 'a!OS!b c', '!x'];
    expect(await runCommand({ command: 'node', args }, { stdoutToStderr: true })).toBe(7);
  });
});
