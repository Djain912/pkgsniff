// One-off tools: "npx create-vite", "npm create vite", "uvx ruff", "pipx run black". They download
// a package and run its code straight away, so they get the same checks as an install. pkgsniff
// checks the package, then runs the tool with the exact version it checked.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { VALUE_FLAGS, type RunTool } from './args.js';
import { UsageError, type Client, type Command } from './types.js';

export interface RunPlan {
  /** Adapter to check with. */
  client: Extract<Client, 'npm' | 'pip' | 'go'>;
  /** Package specs to check, in order. */
  specs: string[];
  /** The command to run, given the exact spec checked for each package (same order), and anything to tell the user about it. */
  build(pinned: string[]): Command & { note?: string };
  /** Set when the tool would run a binary already installed in the project: run as-is, nothing to check. */
  local?: { command: Command; bin: string };
}

export interface RunDeps {
  /** Yarn's major version in a folder; only asked for "yarn create", when it is about to run. */
  yarnMajor?: (cwd: string) => number | undefined;
}

const NPM_TOOLS: ReadonlySet<RunTool> = new Set(['npx', 'bunx', 'pnpm-dlx', 'yarn-dlx']);
/** "npm create vite", "pnpm create vite"...: run the create-vite package. */
const CREATE_TOOLS: ReadonlySet<RunTool> = new Set(['npm-create', 'pnpm-create', 'yarn-create', 'bun-create']);

/** Tools that run an npm package. */
export const runsNpmPackage = (tool: RunTool): boolean => NPM_TOOLS.has(tool) || CREATE_TOOLS.has(tool);

/** Flags that change where packages come from or what runs: not supported. */
const NPM_REJECTED: Record<string, string> = {
  '-c': 'pkgsniff checks packages, not shell commands. Name the package instead.',
  '--call': 'pkgsniff checks packages, not shell commands. Name the package instead.',
  '--shell-mode': 'pkgsniff checks packages, not shell commands. Name the package instead.',
  '--shell': 'pkgsniff checks packages, not the shell that runs them. Name the package instead.',
  '--registry': 'pkgsniff checks the public registry; another registry can serve a different package under the same name.',
  '--userconfig': 'pkgsniff checks one registry; a config file can point the tool at another.',
  '--globalconfig': 'pkgsniff checks one registry; a config file can point the tool at another.',
  '--tag': 'Put the version on the package instead, e.g. react@next.',
  '--before': 'Put the version on the package instead, e.g. react@18.2.0.',
  '--node-options': 'Node options can run other code before the checked package.',
  '--node-arg': 'Node arguments can run other code before the checked package.',
  '--config': 'pkgsniff checks one registry; a config file can point the tool at another.',
  '--use-yarnrc': 'pkgsniff checks one registry; a Yarn config file can point the tool at another.',
  '--script-shell': 'pkgsniff checks the install scripts; --script-shell runs them through another program.',
};
const NPM_PACKAGE_FLAGS = new Set(['-p', '--package']);
/** Switches pkgsniff sets itself unless the user asked for the opposite. */
const NPM_YES_FLAGS = new Set(['--yes', '-y']);
const NPM_BOOLEAN_FLAGS = new Set([
  '--no', '--no-install', '--ignore-existing', '--prefer-offline', '--prefer-online', '--offline',
  '--no-audit', '--no-fund', '--no-update-notifier', '--no-progress', '--progress', '--color', '--no-color',
  '--silent', '-s', '--quiet', '-q', '--verbose', '-v', '--json', '--parseable', '--long', '--no-unicode', '--unicode',
  '--timing', '--no-save', '--save', '--global', '-g', '--no-git-tag-version', '--no-package-lock', '--package-lock',
  '--workspaces', '--no-workspaces', '--include-workspace-root', '--ignore-scripts', '--no-ignore-scripts', '--no-git',
  '--git', '--yarn', '--no-yarn', '--npm', '--no-npm', '--pnpm', '--no-pnpm', '--bun', '--no-bun', '--prod',
  '--production', '--dev', '-D', '--save-dev', '-S', '--save-prod', '--save-optional', '-O', '--save-exact', '-E',
  '--recursive', '--stream', '--workspace-root',
]);
/** Npm-family options that take a value and are safe to pass on with the install. */
const NPM_VALUE_FLAGS = new Set([
  '--prefix', '-C', '--workspace', '-w', '--omit', '--include', '--cache', '--install-strategy', '--loglevel', '--otp',
  '--save-prefix', '--cpu', '--os', '--libc', '--filter', '-F', '--dir', '--reporter', '--allow-build', '--save-catalog-name',
  '--network-concurrency', '--child-concurrency', '--resolution-mode', '--cwd', '--mode', '--cache-folder', '--modules-folder',
  '--global-folder', '--link-folder', '--network-timeout', '--mutex', '--use-yarnrc', '--store-dir', '--global-dir',
  '--virtual-store-dir', '--modules-dir', '--lockfile-dir', '--test-pattern', '--changed-files-ignore-pattern',
  '--cache-dir', '--config', '--backend', '--ca', '--cafile', '--concurrent-scripts', '--linker',
]);

const PY_REJECTED: Record<string, string> = {
  '-i': 'pkgsniff checks one index; another index can serve a different package under the same name.',
  '--index': 'pkgsniff checks one index; another index can serve a different package under the same name.',
  '--index-url': 'pkgsniff checks one index; another index can serve a different package under the same name.',
  '--default-index': 'pkgsniff checks one index; another index can serve a different package under the same name.',
  '--extra-index-url': 'pkgsniff checks one index; an extra index can serve a different package under the same name.',
  '-f': 'pkgsniff checks the index; --find-links can serve a different package under the same name.',
  '--find-links': 'pkgsniff checks the index; --find-links can serve a different package under the same name.',
  '--with-editable': 'pkgsniff checks packages from the index. For a local package, run the tool directly.',
  '--with-requirements': 'Name the extra packages with --with instead, so each is checked.',
  '--editable': 'pkgsniff checks packages from the index. For a local package, run the tool directly.',
  '-e': 'pkgsniff checks packages from the index. For a local package, run the tool directly.',
  '--pip-args': 'pip arguments can change where packages come from; pkgsniff checks the index.',
  '--prerelease': 'Put the pre-release on the package instead, e.g. "tool==2.0rc1".',
  '--no-binary': 'pkgsniff checks the wheel that would be installed; --no-binary builds from source instead, running the package\'s build code.',
  '--no-binary-package': 'pkgsniff checks the wheel that would be installed; --no-binary-package builds from source instead, running the package\'s build code.',
  '--config-file': 'pkgsniff checks one index; a config file can point the tool at another.',
  '--allow-insecure-host': 'pkgsniff checks packages from the index over HTTPS; --allow-insecure-host lets it install from an untrusted host.',
};
/** uv and pipx flags that take a value (the value isn't a package). */
const PY_VALUE_FLAGS = new Set([
  '--from', '--spec', '--with', '-w', '--with-executables-from', '-p', '--python', '--directory', '--project', '--cache-dir',
  '--color', '--config-file', '--exclude-newer', '--resolution', '--suffix', '--env-file', '--backend', '--python-preference',
  '--python-platform', '--python-version', '--index-strategy', '--keyring-provider', '--link-mode', '--refresh-package',
  '--torch-backend', '--allow-insecure-host', '--fork-strategy', '--reinstall-package', '--no-build-package',
  '--build-constraints', '--overrides', '--constraints', '-c', '--requirements', '-r', '--upgrade-package', '-P',
  '-m', '--module',
]);
/** Python tool switches that don't take a value. */
const PY_BOOLEAN_FLAGS = new Set([
  '-q', '--quiet', '-v', '--verbose', '-U', '--upgrade', '--no-cache', '-n', '--refresh', '--isolated', '--offline',
  '--no-config', '--no-progress', '--no-project', '--no-sync', '--active', '--no-active', '--compile-bytecode',
  '--no-compile-bytecode', '--native-tls', '--no-native-tls', '--preview', '--no-preview', '--managed-python',
  '--no-managed-python', '--no-python-downloads', '--no-sources', '--no-build-isolation', '--no-build', '--no-env-file',
  '--force', '--reinstall', '--no-deps', '--system-site-packages', '--include-deps', '--global', '--no-index',
]);
/** Short Python options that consume the rest of the word or the next argument. */
const PY_SHORT_VALUE = new Set(
  [...PY_VALUE_FLAGS, ...Object.keys(PY_REJECTED)].filter((flag) => /^-[^-]$/.test(flag)),
);

/** The bin a package name would run, if the project already has it in node_modules/.bin. */
export function localBin(cwd: string, bin: string): string | undefined {
  // Only a bare file name can be a bin: a path ("../../package.json") would run a file outside node_modules/.bin.
  if (bin === '' || bin === '.' || bin === '..' || /[\\/:]/.test(bin)) return undefined;
  let dir = cwd;
  const { root } = parse(cwd);
  for (;;) {
    const base = join(dir, 'node_modules', '.bin', bin);
    if (existsSync(base) || existsSync(`${base}.cmd`)) return base;
    if (dir === root || dirname(dir) === dir) return undefined;
    dir = dirname(dir);
  }
}

/** "name@1.2", "@scope/name@^2", "name" -> name. */
const npmName = (spec: string): string => {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at === -1 ? spec : spec.slice(0, at);
};

/** pnpm's -w is --workspace-root (a switch), not npm's --workspace (which takes a value). */
const PNPM_BOOLEAN_FLAGS = new Set([...NPM_BOOLEAN_FLAGS, '-w']);

interface CliFlag {
  flag: string;
  inline?: string;
  hasInline: boolean;
}

/** Reads --flag=value or a short flag with its value attached (-pfoo, -Cweb). */
function readNpmFlag(arg: string, booleanFlags: ReadonlySet<string>): CliFlag {
  if (arg.startsWith('--')) {
    const eq = arg.indexOf('=');
    return eq === -1
      ? { flag: arg, hasInline: false }
      : { flag: arg.slice(0, eq), inline: arg.slice(eq + 1), hasInline: true };
  }
  const first = arg.slice(0, 2);
  if (arg.length > 2 && (NPM_PACKAGE_FLAGS.has(first) || (!booleanFlags.has(first) && NPM_VALUE_FLAGS.has(first)))) {
    return { flag: first, inline: arg.slice(2).replace(/^=/, ''), hasInline: true };
  }
  return { flag: arg, hasInline: false };
}

function planNpm(tool: RunTool, args: string[], cwd: string): RunPlan {
  const booleanFlags = tool === 'pnpm-dlx' ? PNPM_BOOLEAN_FLAGS : NPM_BOOLEAN_FLAGS;
  const flags: string[] = [];
  const packages: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      i++;
      break;
    }
    if (arg === '-' || !arg.startsWith('-')) break;
    const piece = readNpmFlag(arg, booleanFlags);
    const { flag } = piece;
    if (NPM_REJECTED[flag]) throw new UsageError(`${flag} is not supported. ${NPM_REJECTED[flag]}`);
    if (/^--config\./i.test(flag)) {
      throw new UsageError(`${flag} is not supported. pkgsniff checks one registry; a config override can replace it with another.`);
    }
    if (NPM_PACKAGE_FLAGS.has(flag)) {
      const v = piece.hasInline ? piece.inline : args[++i];
      if (!v) throw new UsageError(`${flag} needs a package.`);
      packages.push(v);
      continue;
    }
    if (NPM_YES_FLAGS.has(flag)) {
      if (piece.hasInline) throw new UsageError(`${flag} does not take a value.`);
      continue; // pkgsniff adds --yes unless --no/--no-install/--offline was asked for
    }
    if (booleanFlags.has(flag)) {
      if (piece.hasInline) throw new UsageError(`${flag} does not take a value.`);
      flags.push(flag);
      continue;
    }
    if (NPM_VALUE_FLAGS.has(flag)) {
      const v = piece.hasInline ? piece.inline : args[++i];
      if (v === undefined || v === '') throw new UsageError(`${flag} needs a value.`);
      flags.push(flag, v);
      continue;
    }
    throw new UsageError(`${flag} is not supported. pkgsniff checks packages from the public registry and runs them with the versions it checked.`);
  }
  const command = args[i];
  if (command === undefined) throw new UsageError(`Name the package to run, e.g. "pkgsniff ${tool.replace('-', ' ')} cowsay hello".`);
  const rest = args.slice(i + 1);

  const noYes = flags.some((flag) => flag === '--no' || flag === '--no-install' || flag === '--offline');
  const head: Record<string, string[]> = {
    npx: noYes ? ['npx'] : ['npx', '--yes'],
    bunx: ['bunx'],
    'pnpm-dlx': ['pnpm', 'dlx'],
    'yarn-dlx': ['yarn', 'dlx'],
  };
  const [cmd, ...pre] = head[tool]!;
  const packageFlag = tool === 'pnpm-dlx' ? '--package' : '-p';
  const make = (middle: string[]): Command => ({ command: cmd!, args: [...pre, ...flags, ...middle, ...rest] });

  if (packages.length > 0) {
    // The packages are named with -p; the command is one of their bins.
    return {
      client: 'npm',
      specs: packages,
      build: (pinned) => make([...pinned.flatMap((p) => [packageFlag, p]), command]),
    };
  }
  const plan: RunPlan = { client: 'npm', specs: [command], build: (pinned) => make([pinned[0]!]) };
  // "npx eslint" in a project with eslint installed runs that copy, which was checked when it was installed.
  // Not for a scoped name: npm looks for node_modules/.bin/@evil/vitest, finds no such bin, and fetches the package.
  const name = npmName(command);
  if (name === command && !name.startsWith('@') && tool !== 'yarn-dlx' && tool !== 'pnpm-dlx') {
    const found = localBin(cwd, name);
    if (found) plan.local = { command: make([command]), bin: found };
  }
  return plan;
}

const CREATE_PM: Record<string, { command: string; client: Extract<Client, 'npm' | 'pnpm' | 'yarn' | 'bun'> }> = {
  'npm-create': { command: 'npm', client: 'npm' },
  'pnpm-create': { command: 'pnpm', client: 'pnpm' },
  'yarn-create': { command: 'yarn', client: 'yarn' },
  'bun-create': { command: 'bun', client: 'bun' },
};
/** npm init's own options that take a value. */
const NPM_INIT_VALUE_FLAGS = [
  '--scope', '--init-author-name', '--init-author-email', '--init-author-url', '--init-license', '--init-module',
  '--init-version', '--init-type',
];

/** Git repos, URLs, archives and local paths: initializers that don't come from the registry. */
const NOT_REGISTRY_INITIALIZER = [
  /^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/])/, // ./x, ../x, /x, ~/x, C:\x
  /^(?:git\+|git:|git@|https?:|ssh:|file:|github:|gitlab:|bitbucket:|gist:)/i,
  /\.(?:tgz|tar|tar\.gz)$/i,
  /^[^@\s][^/\s]*\/[^/\s]+$/, // user/repo on GitHub
];

/**
 * The package an initializer names, the way the package managers read it: "vite@6" ->
 * "create-vite@6", "@scope/app" -> "@scope/create-app", "@scope" -> "@scope/create".
 * pnpm and Yarn keep a name that already starts with "create-"; npm and Bun always add it.
 * Undefined for git repos, URLs, archives and local paths, which don't come from the registry.
 * Anything else counts as a registry package, so an odd one is checked (and refused) rather
 * than let through.
 */
export function createPackage(initializer: string, tool: RunTool): { pkg: string; name: string } | undefined {
  if (NOT_REGISTRY_INITIALIZER.some((re) => re.test(initializer))) return undefined;
  const m = /^(?:(@[^\s/@]+)(?:\/([^\s/@]+))?|([^\s/@]+))(?:@(\S*))?$/.exec(initializer);
  if (!m) return { pkg: initializer, name: initializer };
  const [, scope, scopedName, plainName, version] = m;
  const base = scope ? scopedName : plainName;
  const keep = (tool === 'pnpm-create' || tool === 'yarn-create') && base !== undefined && /^create(?:-|$)/.test(base);
  const created = base === undefined ? 'create' : keep ? base : `create-${base}`;
  const name = scope ? `${scope}/${created}` : created;
  return {
    pkg: version === undefined || version === '' ? name : `${name}@${version}`,
    name: scope ? (scopedName === undefined ? scope : `${scope}/${scopedName}`) : plainName!,
  };
}

export interface CreateCall {
  /** Options before the initializer. */
  flags: string[];
  /** "vite@latest" in "npm create vite@latest app"; undefined for a plain "npm init". */
  initializer?: string;
  /** The initializer's name without its version ("vite", "@scope/app"). */
  initializerName?: string;
  /** The create package it runs, if it comes from the registry. */
  pkg?: string;
  /** Everything after the initializer, passed on to the create package. */
  rest: string[];
}

/** Reads "npm create [options] <initializer> [args]" and the like. */
export function readCreate(tool: RunTool, args: string[]): CreateCall {
  const { client } = CREATE_PM[tool]!;
  const valueFlags = new Set([...VALUE_FLAGS[client], ...(client === 'npm' ? NPM_INIT_VALUE_FLAGS : [])]);
  const flags: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      i++;
      break;
    }
    if (!arg.startsWith('-')) break;
    flags.push(arg);
    if (!arg.includes('=') && valueFlags.has(arg) && args[i + 1] !== undefined) flags.push(args[++i]!);
  }
  const initializer = args[i];
  if (initializer === undefined) return { flags, rest: [] };
  const found = createPackage(initializer, tool);
  return { flags, initializer, initializerName: found?.name, pkg: found?.pkg, rest: args.slice(i + 1) };
}

/** Yarn's major version in `cwd`. Corepack can pick a different Yarn for each project, so it is asked there. */
export function yarnMajor(cwd: string): number | undefined {
  const run =
    process.platform === 'win32'
      ? spawnSync('yarn --version', {
          cwd,
          shell: true,
          encoding: 'utf8',
          timeout: 20_000,
          env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
        })
      : spawnSync('yarn', ['--version'], { cwd, encoding: 'utf8', timeout: 20_000 });
  const m = /^(\d+)\./.exec((run.stdout ?? '').trim());
  return m ? Number(m[1]) : undefined;
}

const CREATE_VALUE_FLAGS = new Set([...NPM_VALUE_FLAGS, ...NPM_INIT_VALUE_FLAGS]);

/** Rejects create options pkgsniff doesn't know, so none can change where the initializer comes from. */
function validateCreateFlags(tool: RunTool, flags: string[], pkg: string): void {
  const { client } = CREATE_PM[tool]!;
  const readValueFlags = new Set([...VALUE_FLAGS[client], ...(client === 'npm' ? NPM_INIT_VALUE_FLAGS : [])]);
  const booleanFlags = tool === 'pnpm-create' ? PNPM_BOOLEAN_FLAGS : NPM_BOOLEAN_FLAGS;
  for (let i = 0; i < flags.length; i++) {
    const arg = flags[i]!;
    if (tool === 'bun-create' && arg.startsWith('-')) {
      throw new UsageError(`${arg} is not supported here. bun create runs the package with bunx, so use "pkgsniff bunx ${pkg}" instead.`);
    }
    const piece = readNpmFlag(arg, booleanFlags);
    const { flag } = piece;
    if (tool === 'yarn-create' && (flag === '-p' || flag === '--package')) {
      throw new UsageError(`${flag} is not supported: pkgsniff checks the create package only. Add other packages to the project with pkgsniff yarn add.`);
    }
    if (NPM_REJECTED[flag]) throw new UsageError(`${flag} is not supported. ${NPM_REJECTED[flag]}`);
    if (NPM_YES_FLAGS.has(flag) || booleanFlags.has(flag)) {
      if (piece.hasInline) throw new UsageError(`${flag} does not take a value.`);
      continue;
    }
    if (CREATE_VALUE_FLAGS.has(flag) && readValueFlags.has(flag)) {
      if (piece.hasInline) {
        if (!piece.inline) throw new UsageError(`${flag} needs a value.`);
        continue;
      }
      const value = readValueFlags.has(arg) ? flags[i + 1] : undefined;
      if (value === undefined || value === '' || value.startsWith('-')) throw new UsageError(`${flag} needs a value.`);
      i++;
      continue;
    }
    throw new UsageError(`${flag} is not supported here. pkgsniff only passes options it knows keep the initializer on the public registry.`);
  }
}

function planCreate(tool: RunTool, args: string[], cwd: string, deps: RunDeps): RunPlan {
  const { command } = CREATE_PM[tool]!;
  const call = readCreate(tool, args);
  const said = `${command} create`;
  if (call.initializer === undefined) {
    const plain = tool === 'npm-create' ? 'A plain "npm init" only writes package.json, so there is nothing to check: run it directly. ' : '';
    throw new UsageError(`${plain}Name the starter to run, e.g. "pkgsniff ${said} vite@latest my-app".`);
  }
  if (call.pkg === undefined) {
    throw new UsageError(`"${call.initializer}" is not a package on the npm registry (git, URL or local path). pkgsniff can only check registry packages.`);
  }
  const { flags, rest, initializerName } = call;
  validateCreateFlags(tool, flags, call.pkg);
  const pkgName = npmName(call.pkg);
  /** create-vite@6.1.0 -> vite@6.1.0: the initializer, at the version checked. */
  const pinnedInitializer = (pinned: string) => `${initializerName}@${pinned.slice(pkgName.length + 1)}`;
  return {
    client: 'npm',
    specs: [call.pkg],
    build: ([pinned]) => {
      if (tool === 'npm-create') {
        const own = flags.filter((f) => f !== '-y' && f !== '--yes');
        return { command: 'npm', args: ['create', ...own, '--yes', pinnedInitializer(pinned!), ...rest] };
      }
      if (tool === 'pnpm-create') return { command: 'pnpm', args: ['create', ...flags, pinnedInitializer(pinned!), ...rest] };
      if (tool === 'bun-create') return { command: 'bunx', args: [pinned!, ...rest] };
      // Yarn 2+ runs "yarn create vite@6.1.0". Yarn 1 installs create-vite globally and can't take a version.
      const major = (deps.yarnMajor ?? yarnMajor)(cwd);
      if (major !== 1) return { command: 'yarn', args: ['create', ...flags, pinnedInitializer(pinned!), ...rest] };
      if (flags.length > 0) {
        throw new UsageError(`Yarn 1 can't run a set version of ${pkgName}, and pkgsniff can't pass ${flags.join(' ')} on to npx. Run "pkgsniff npx ${pkgName} ..." from the folder you want instead.`);
      }
      return {
        command: 'npx',
        args: ['--yes', pinned!, ...rest],
        note: `Yarn 1 can't run a set version of ${pkgName}, so pkgsniff runs it with npx.`,
      };
    },
  };
}

/** "ruff@0.6.9" (uv's form) -> "ruff==0.6.9"; "ruff@latest" -> "ruff". */
const uvSpec = (token: string): string => {
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?)@(.+)$/.exec(token);
  if (!m) return token;
  return m[2] === 'latest' ? m[1]! : `${m[1]}==${m[2]}`;
};
/**
 * Splits a comma-separated list of Python requirements without breaking version specifiers:
 * "requests>=2,<3" stays whole, while "rich,click" is two packages.
 */
export function splitPythonSpecs(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '[' || ch === '(') depth++;
    else if ((ch === ']' || ch === ')') && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      const next = value.slice(i + 1).trimStart();
      if (/^(?:===|~=|==|!=|<=|>=|<|>)/.test(next)) continue; // a version specifier clause
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(value.slice(start).trim());
  return out.filter(Boolean);
}

/** The command a package spec runs: its name without extras or version. */
const baseName = (spec: string): string => /^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(spec)?.[0] ?? spec;

/** Reads a Python-tool flag, including short values attached or clustered (-p3.12, -qw foo, -wfoo). */
function readPythonFlag(arg: string): CliFlag[] {
  if (arg.startsWith('--')) {
    const eq = arg.indexOf('=');
    return [
      eq === -1
        ? { flag: arg, hasInline: false }
        : { flag: arg.slice(0, eq), inline: arg.slice(eq + 1), hasInline: true },
    ];
  }
  const body = arg.slice(1);
  const pieces: CliFlag[] = [];
  for (let k = 0; k < body.length; k++) {
    const flag = `-${body[k]}`;
    if (PY_SHORT_VALUE.has(flag)) {
      const rest = body.slice(k + 1);
      const hasInline = rest.length > 0;
      pieces.push({ flag, inline: hasInline ? rest.replace(/^=/, '') : undefined, hasInline });
      return pieces;
    }
    if (PY_BOOLEAN_FLAGS.has(flag)) {
      pieces.push({ flag, hasInline: false });
      continue;
    }
    return [{ flag, hasInline: false }];
  }
  return pieces;
}

function planPython(tool: RunTool, args: string[]): RunPlan {
  const install = tool === 'pipx-install' || tool === 'uv-tool-install';
  const flags: string[] = [];
  const positional: string[] = [];
  const extras: Array<{ flag: '--with' | '--with-executables-from'; spec: string }> = [];
  let from: string | undefined;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      i++;
      break;
    }
    if (arg === '-' || !arg.startsWith('-')) {
      // An install takes packages anywhere among its flags; run stops at the tool's name.
      if (!install) break;
      positional.push(arg);
      continue;
    }
    for (const piece of readPythonFlag(arg)) {
      const { flag } = piece;
      if (PY_REJECTED[flag]) throw new UsageError(`${flag} is not supported. ${PY_REJECTED[flag]}`);
      if (flag === '--with' || flag === '-w' || flag === '--with-executables-from') {
        const value = piece.hasInline ? piece.inline : args[++i];
        if (value === undefined || value === '') throw new UsageError(`${flag} needs a package.`);
        const canonical = flag === '--with-executables-from' ? flag : '--with';
        for (const spec of splitPythonSpecs(value)) extras.push({ flag: canonical, spec });
        continue;
      }
      if (flag === '--from' || flag === '--spec') {
        const value = piece.hasInline ? piece.inline : args[++i];
        if (value === undefined || value === '') throw new UsageError(`${flag} needs a value.`);
        from = value;
        continue;
      }
      if (PY_VALUE_FLAGS.has(flag)) {
        const value = piece.hasInline ? piece.inline : args[++i];
        if (value === undefined || value === '') throw new UsageError(`${flag} needs a value.`);
        flags.push(flag, value);
        continue;
      }
      if (PY_BOOLEAN_FLAGS.has(flag)) {
        if (piece.hasInline) throw new UsageError(`${flag} does not take a value.`);
        flags.push(flag);
        continue;
      }
      throw new UsageError(`${flag} is not supported. pkgsniff checks one public index and runs the exact versions it checked.`);
    }
  }
  const target = args[i];
  const rest = args.slice(i + 1);

  if (install) {
    positional.push(...args.slice(i));
    if (positional.length === 0) throw new UsageError('Name the package to install.');
    if (tool === 'uv-tool-install' && positional.length > 1) throw new UsageError('uv tool install takes one package.');
    if (from !== undefined) throw new UsageError('--from and --spec are not supported here; name the package instead.');
    const cmd = tool === 'pipx-install' ? 'pipx' : 'uv';
    const pre = tool === 'pipx-install' ? ['install'] : ['tool', 'install'];
    const specs = [...positional.map(uvSpec), ...extras.map((e) => e.spec)];
    const installed = specs.length;
    return {
      client: 'pip',
      specs,
      build: (pinned) => ({
        command: cmd,
        args: [
          ...pre,
          ...flags,
          ...pinned.slice(0, installed - extras.length),
          ...extras.flatMap((e, k) => [e.flag, pinned[installed - extras.length + k]!]),
        ],
      }),
    };
  }

  if (target === undefined) throw new UsageError(`Name the tool to run, e.g. "pkgsniff ${tool === 'uvx' ? 'uvx ruff check' : 'pipx run black .'}".`);
  const pkg = from ?? uvSpec(target);
  const command = from === undefined ? baseName(target) : target;
  return {
    client: 'pip',
    specs: [pkg, ...extras.map((e) => e.spec)],
    build: (pinned) => {
      const extraArgs = extras.flatMap((e, k) => [e.flag, pinned[k + 1]!]);
      return tool === 'uvx'
        ? { command: 'uvx', args: [...flags, '--from', pinned[0]!, ...extraArgs, command, ...rest] }
        : { command: 'pipx', args: ['run', ...flags, '--spec', pinned[0]!, ...extraArgs, command, ...rest] };
    },
  };
}

/** What to check and how to run it, from the arguments after the tool's name. */
/**
 * go run [build flags] pkg@version [args]: the program's own arguments follow the package. Without a version
 * it runs a package of this module, or one go.mod already requires, at the version there.
 */
function planGoRun(args: string[]): RunPlan {
  let i = 0;
  for (; i < args.length && args[i]!.startsWith('-'); i++) {
    if (!args[i]!.includes('=') && VALUE_FLAGS.go.has(args[i]!) && ++i >= args.length) throw new UsageError(`${args[i - 1]} needs a value.`);
  }
  const target = args[i];
  if (target === undefined) throw new UsageError('Name the package to run, e.g. "pkgsniff go run golang.org/x/tools/cmd/stringer@latest".');
  const flags = args.slice(0, i);
  const rest = args.slice(i + 1);
  const run = (spec: string): Command => ({ command: 'go', args: ['run', ...flags, spec, ...rest] });
  // A variable, xargs' input (the hook's "xargs-input") or -modfile can hide where the package comes from.
  const local = !target.includes('@') && !/[$%`{]|xargs-input/.test(target) && !flags.some((f) => /^--?modfile(?:=|$)/.test(f));
  if (local) return { client: 'go', specs: [], build: () => run(target), local: { command: run(target), bin: target } };
  return { client: 'go', specs: [target], build: ([pinned]) => run(pinned!) };
}

export function planRun(tool: RunTool, args: string[], cwd: string, deps: RunDeps = {}): RunPlan {
  if (tool === 'go-run') return planGoRun(args);
  if (CREATE_TOOLS.has(tool)) return planCreate(tool, args, cwd, deps);
  return NPM_TOOLS.has(tool) ? planNpm(tool, args, cwd) : planPython(tool, args);
}
