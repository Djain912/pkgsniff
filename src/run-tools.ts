// One-off tools: "npx create-vite", "uvx ruff", "pipx run black". They download a package and run
// its code straight away, so they get the same checks as an install. pkgsniff checks the
// package, then runs the tool with the exact version it checked.

import { existsSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import type { RunTool } from './args.js';
import { UsageError, type Client, type Command } from './types.js';

export interface RunPlan {
  /** Adapter to check with. */
  client: Extract<Client, 'npm' | 'pip'>;
  /** Package specs to check, in order. */
  specs: string[];
  /** The command to run, given the exact spec checked for each package (same order). */
  build(pinned: string[]): Command;
  /** Set when the tool would run a binary already installed in the project: run as-is, nothing to check. */
  local?: { command: Command; bin: string };
}

const NPM_TOOLS: ReadonlySet<RunTool> = new Set(['npx', 'bunx', 'pnpm-dlx', 'yarn-dlx']);

/** Flags that change where packages come from or what runs: not supported. */
const NPM_REJECTED: Record<string, string> = {
  '-c': 'pkgsniff checks packages, not shell commands. Name the package instead.',
  '--call': 'pkgsniff checks packages, not shell commands. Name the package instead.',
  '--shell-mode': 'pkgsniff checks packages, not shell commands. Name the package instead.',
  '--registry': 'pkgsniff checks the public registry; another registry can serve a different package under the same name.',
  '--userconfig': 'pkgsniff checks one registry; a config file can point the tool at another.',
};
const NPM_PACKAGE_FLAGS = new Set(['-p', '--package']);
/** Switches pkgsniff adds itself. */
const NPM_DROPPED = new Set(['--yes', '-y', '--no']);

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
};
/** uv and pipx flags that take a value (the value isn't a package). */
const PY_VALUE_FLAGS = new Set([
  '--from', '--with', '--spec', '-p', '--python', '--directory', '--project', '--cache-dir', '--color', '--config-file',
  '--exclude-newer', '--resolution', '--suffix', '--env-file', '--backend', '--python-preference',
]);

const splitFlag = (arg: string): { flag: string; value?: string } => {
  const eq = arg.indexOf('=');
  return eq > 0 && arg.startsWith('--') ? { flag: arg.slice(0, eq), value: arg.slice(eq + 1) } : { flag: arg };
};

/** The bin a package name would run, if the project already has it in node_modules/.bin. */
export function localBin(cwd: string, bin: string): string | undefined {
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

function planNpm(tool: RunTool, args: string[], cwd: string): RunPlan {
  const flags: string[] = [];
  const packages: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      i++;
      break;
    }
    if (!arg.startsWith('-')) break;
    const { flag, value } = splitFlag(arg);
    if (NPM_REJECTED[flag]) throw new UsageError(`${flag} is not supported. ${NPM_REJECTED[flag]}`);
    if (NPM_PACKAGE_FLAGS.has(flag)) {
      const v = value ?? args[++i];
      if (!v) throw new UsageError(`${flag} needs a package.`);
      packages.push(v);
    } else if (!NPM_DROPPED.has(flag)) flags.push(arg);
  }
  const command = args[i];
  if (command === undefined) throw new UsageError(`Name the package to run, e.g. "pkgsniff ${tool.replace('-', ' ')} cowsay hello".`);
  const rest = args.slice(i + 1);

  const head: Record<string, string[]> = {
    npx: ['npx', '--yes'],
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
  const name = npmName(command);
  if (name === command && tool !== 'yarn-dlx' && tool !== 'pnpm-dlx') {
    const bin = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
    const found = localBin(cwd, bin);
    if (found) plan.local = { command: make([command]), bin: found };
  }
  return plan;
}

/** "ruff@0.6.9" (uv's form) -> "ruff==0.6.9"; "ruff@latest" -> "ruff". */
const uvSpec = (token: string): string => {
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?)@(.+)$/.exec(token);
  if (!m) return token;
  return m[2] === 'latest' ? m[1]! : `${m[1]}==${m[2]}`;
};
/** The command a package spec runs: its name without extras or version. */
const baseName = (spec: string): string => /^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(spec)?.[0] ?? spec;

function planPython(tool: RunTool, args: string[]): RunPlan {
  const install = tool === 'pipx-install' || tool === 'uv-tool-install';
  const flags: string[] = [];
  const withs: string[] = [];
  const specs: string[] = [];
  let from: string | undefined;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      i++;
      break;
    }
    if (!arg.startsWith('-')) {
      // An install takes packages anywhere among its flags; run stops at the tool's name.
      if (!install) break;
      specs.push(arg);
      continue;
    }
    const { flag, value: inline } = splitFlag(arg);
    if (PY_REJECTED[flag]) throw new UsageError(`${flag} is not supported. ${PY_REJECTED[flag]}`);
    if (!PY_VALUE_FLAGS.has(flag)) {
      flags.push(arg);
      continue;
    }
    const value = inline ?? args[++i];
    if (value === undefined) throw new UsageError(`${flag} needs a value.`);
    if (flag === '--with') withs.push(...value.split(',').map((v) => v.trim()).filter(Boolean));
    else if (flag === '--from' || flag === '--spec') from = value;
    else flags.push(flag, value);
  }
  const target = args[i];
  const rest = args.slice(i + 1);

  if (install) {
    specs.push(...args.slice(i));
    if (specs.length === 0) throw new UsageError('Name the package to install.');
    if (tool === 'uv-tool-install' && specs.length > 1) throw new UsageError('uv tool install takes one package.');
    if (from !== undefined) throw new UsageError('--from and --spec are not supported here; name the package instead.');
    const cmd = tool === 'pipx-install' ? 'pipx' : 'uv';
    const pre = tool === 'pipx-install' ? ['install'] : ['tool', 'install'];
    const all = [...specs.map(uvSpec), ...withs];
    return {
      client: 'pip',
      specs: all,
      build: (pinned) => ({
        command: cmd,
        args: [...pre, ...flags, ...pinned.slice(0, specs.length), ...pinned.slice(specs.length).flatMap((w) => ['--with', w])],
      }),
    };
  }

  if (target === undefined) throw new UsageError(`Name the tool to run, e.g. "pkgsniff ${tool === 'uvx' ? 'uvx ruff check' : 'pipx run black .'}".`);
  const pkg = from ?? uvSpec(target);
  const command = from === undefined ? baseName(target) : target;
  return {
    client: 'pip',
    specs: [pkg, ...withs],
    build: (pinned) => {
      const withArgs = pinned.slice(1).flatMap((w) => ['--with', w]);
      return tool === 'uvx'
        ? { command: 'uvx', args: [...flags, '--from', pinned[0]!, ...withArgs, command, ...rest] }
        : { command: 'pipx', args: ['run', ...flags, '--spec', pinned[0]!, ...withArgs, command, ...rest] };
    },
  };
}

/** What to check and how to run it, from the arguments after the tool's name. */
export function planRun(tool: RunTool, args: string[], cwd: string): RunPlan {
  return NPM_TOOLS.has(tool) ? planNpm(tool, args, cwd) : planPython(tool, args);
}
