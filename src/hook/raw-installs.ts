import { parseCrateSpec } from '../adapters/crate-spec.js';
import { parseNpmSpec } from '../adapters/npm.js';
import { parsePypiSpec } from '../adapters/pypi.js';
import { runToolAt, VALUE_FLAGS } from '../args.js';
import { planRun, readCreate, runsNpmPackage } from '../run-tools.js';
import { CLIENTS, ecosystemOf, type Client, type PackageRequest } from '../types.js';

/** A package install, one-off tool run or update in a shell command that bypasses pkgsniff. */
export interface RawInstall {
  /** install: adds packages; run: downloads and runs a tool (npx, uvx); update: moves dependencies to newer versions. */
  kind: 'install' | 'run' | 'update';
  client: Client;
  /** The offending part of the command, re-joined. */
  segment: string;
  packages: string[];
  /** The pkgsniff command to run instead. */
  suggestion: string;
}

export interface RawInstallOptions {
  /** Folder the command runs in, to see whether npx would use a binary the project already has. */
  cwd?: string;
  /** Flag npx, npm create, pnpm dlx, yarn dlx, bunx, uvx, uv tool and pipx (hook-run-tools; default true). */
  runTools?: boolean;
  /** Flag npm update, poetry update, cargo update and similar (hook-updates; default false). */
  updates?: boolean;
}

/** Update subcommands per package manager. */
const UPDATE_COMMANDS: Partial<Record<Client, ReadonlySet<string>>> = {
  npm: new Set(['update', 'up', 'upgrade', 'udpate']),
  pnpm: new Set(['update', 'up', 'upgrade']),
  yarn: new Set(['upgrade', 'up', 'upgrade-interactive']),
  bun: new Set(['update']),
  poetry: new Set(['update']),
  pipenv: new Set(['update', 'upgrade']),
};

/** Subcommands that add packages, per package manager. */
const ADD_COMMANDS: Record<Client, ReadonlySet<string>> = {
  npm: new Set([
    'install', 'i', 'add', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall',
    'install-test', 'it',
  ]),
  pnpm: new Set(['add', 'install', 'i', 'install-test', 'it']),
  yarn: new Set(['add']),
  bun: new Set(['add', 'a', 'install', 'i']),
  pip: new Set(['install']),
  uv: new Set(['add']),
  'uv-pip': new Set(['install']),
  poetry: new Set(['add']),
  // pipenv update and upgrade add a package they name that the Pipfile doesn't have yet.
  pipenv: new Set(['install', 'update', 'upgrade']),
  cargo: new Set(['add']),
  'cargo-install': new Set(['install']),
  // Maven and Gradle have no command that adds a dependency; build-file edits are checked instead (build-files.ts).
  maven: new Set(),
  gradle: new Set(),
};

/** cargo flags that take crates from somewhere other than crates.io, which pkgsniff doesn't check. */
const CARGO_OTHER_SOURCES = new Set(['--git', '--path', '--index', '--base']);

function cargoOtherSource(flags: string[]): boolean {
  for (let k = 0; k < flags.length; k++) {
    const flag = flags[k]!;
    const eq = flag.indexOf('=');
    const name = eq === -1 ? flag : flag.slice(0, eq);
    if (CARGO_OTHER_SOURCES.has(name)) return true;
    if (name === '--registry' && (eq === -1 ? flags[k + 1] : flag.slice(eq + 1)) !== 'crates-io') return true;
  }
  return false;
}

/** Words that run the command after them (sudo npm install x). */
const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'time', 'nohup', 'call', 'corepack']);

/**
 * Splits a shell command into simple commands (split on ; && || | & newlines and
 * parentheses) made of unquoted words. Redirections and their targets are dropped.
 * Good enough for commands an agent writes; not a full shell parser, and command
 * substitution is not expanded.
 */
export function splitCommands(input: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let dropNextWord = false;

  const endWord = () => {
    if (!inWord) return;
    if (dropNextWord) dropNextWord = false;
    else words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (ch === "'") {
      const end = input.indexOf("'", i + 1);
      word += end === -1 ? input.slice(i + 1) : input.slice(i + 1, end);
      inWord = true;
      i = end === -1 ? input.length : end;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < input.length && input[j] !== '"'; j++) {
        if (input[j] === '\\' && j + 1 < input.length) j++;
        word += input[j];
      }
      inWord = true;
      i = j;
    } else if (ch === '\\' && next !== undefined && !/[\w.-]/.test(next)) {
      // A bash escape. Before a letter it is left alone: in PowerShell it's a path separator (C:\nodejs\npm.cmd).
      if (next !== '\n') {
        word += next;
        inWord = true;
      }
      i++;
    } else if (ch === '>' || ch === '<' || (ch === '&' && next === '>')) {
      // Redirection: drop a leading fd number ("2>") and the target ("> log", ">&1").
      if (inWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      } else endWord();
      while (input[i + 1] === '>' || input[i + 1] === '&') i++;
      dropNextWord = true;
    } else if (ch === '`' && (next === '\n' || (next === '\r' && input[i + 2] === '\n'))) {
      // PowerShell's line continuation: the command goes on on the next line.
      endWord();
      i += next === '\r' ? 2 : 1;
    } else if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '`') {
      endCommand();
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/** "C:\\nodejs\\npm.cmd" -> "npm". */
function programName(word: string): string {
  return word.replace(/^.*[\\/]/, '').replace(/\.(cmd|exe|ps1|bat)$/i, '').toLowerCase();
}

/** Single-quotes words that need it; the same quoting works in bash and PowerShell. */
const shellWord = (w: string): string => (/^[\w@./:^~=,+-]+$/.test(w) ? w : `'${w.replace(/'/g, "''")}'`);

function parses(arg: string, parse: (raw: string) => PackageRequest): boolean {
  try {
    parse(arg);
    return true;
  } catch {
    return false;
  }
}

/** Local paths, git and URL sources, and archives: installs pkgsniff leaves to the package manager. */
const NOT_FROM_REGISTRY = [
  /^\.{1,2}(?:[\\/]|$)/, // ./lib, ..
  /^[\\/~]/, // /abs/path, ~/x
  /^[A-Za-z]:[\\/]/, // C:\x
  /^(?:git\+|git:|git@|https?:|ssh:|file:|link:|portal:|workspace:|github:|gitlab:|bitbucket:|gist:)/i,
  /@(?:file|link|portal|workspace):/i, // pnpm "pkg@workspace:*"
  /\.(?:tgz|tar|tar\.gz|tar\.bz2|zip|whl)$/i,
  /^[^@\s][^/\s]*\/[^/\s]+$/, // npm's GitHub shorthand, user/repo
];

/**
 * Whether an argument installs something from the registry. A spec that doesn't parse but
 * isn't a local or git source either (an npm alias "x@npm:y", a pip requirement with
 * markers) counts too, so it is blocked rather than let through unchecked. Cargo rejects
 * crate specs pkgsniff can't read, so for crates only parsing ones count.
 */
function fromRegistry(arg: string, parse: (raw: string) => PackageRequest, ecosystem: string): boolean {
  if (parses(arg, parse)) return true;
  return ecosystem !== 'crates' && !NOT_FROM_REGISTRY.some((re) => re.test(arg));
}

/** Splits arguments into flags (with their values) and positional words. */
function splitWords(rest: string[], valueFlags: ReadonlySet<string>): { flags: string[]; positional: string[] } {
  const flags: string[] = [];
  const positional: string[] = [];
  for (let j = 0; j < rest.length; j++) {
    const w = rest[j]!;
    if (w.startsWith('-') && w !== '-') {
      flags.push(w);
      if (!w.includes('=') && valueFlags.has(w) && rest[j + 1] !== undefined) flags.push(rest[++j]!);
    } else positional.push(w);
  }
  return { flags, positional };
}

/** Which package manager a command runs, and the words that are its own arguments. */
function identify(program: string, rest: string[]): { client: Client; rest: string[] } | undefined {
  const name = programName(program);
  if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun' || name === 'poetry' || name === 'pipenv') {
    return { client: name, rest };
  }
  if (/^pip\d*(?:\.\d+)?$/.test(name)) return { client: 'pip', rest };
  if (name === 'uv') {
    // "uv pip install x" (possibly with global flags first) is uv's pip interface.
    const { positional } = splitWords(rest, VALUE_FLAGS.uv);
    if (positional[0] !== 'pip') return { client: 'uv', rest };
    const at = rest.indexOf('pip');
    return { client: 'uv-pip', rest: [...rest.slice(0, at), ...rest.slice(at + 1)] };
  }
  if (name === 'cargo') {
    // cargo +nightly add x: the toolchain comes first.
    const args = rest[0]?.startsWith('+') ? rest.slice(1) : rest;
    const { flags, positional } = splitWords(args, VALUE_FLAGS.cargo);
    if (cargoOtherSource(flags)) return undefined;
    if (positional[0] === 'add') return { client: 'cargo', rest: args };
    if (positional[0] === 'install') return { client: 'cargo-install', rest: args };
    return undefined;
  }
  if (/^(?:python\d*(?:\.\d+)?|py)$/.test(name)) {
    // python [options] -m pip ...
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j]!;
      if (w === '-m') {
        const module = rest[j + 1] ?? '';
        if (/^pip\d*$/.test(module)) return { client: 'pip', rest: rest.slice(j + 2) };
        if (module === 'uv' || module === 'pipenv') return identify(module, rest.slice(j + 2));
        return undefined;
      }
      if (w === '-c' || !w.startsWith('-')) return undefined; // running code or a script
      if (w === '-X' || w === '-W') j++;
    }
  }
  return undefined;
}

/** Tools that run a command in the project's environment ("poetry run pip install x"), with their value flags. */
const RUNNERS: Record<string, ReadonlySet<string>> = {
  uv: VALUE_FLAGS.uv,
  poetry: VALUE_FLAGS.poetry,
  pipenv: VALUE_FLAGS.pipenv,
  pdm: new Set(),
  hatch: new Set(),
};

/** The command a runner runs ("uv run --with rich pip install x" -> pip install x), if `words` is one. */
function runnerCommand(words: string[]): string[] | undefined {
  const valueFlags = RUNNERS[programName(words[0]!)];
  if (!valueFlags) return undefined;
  if (splitWords(words.slice(1), valueFlags).positional[0] !== 'run') return undefined;
  // run's own options come first; the command is the first word that names a package manager or Python.
  for (let k = words.indexOf('run') + 1; k < words.length; k++) {
    const w = words[k]!;
    if (w === '-m' || w === '--module') return ['python', ...words.slice(k)]; // uv run -m pip install x
    if (identify(w, words.slice(k + 1)) || /^(?:python\d*(?:\.\d+)?|py)$/.test(programName(w))) return words.slice(k);
  }
  return undefined;
}

/** npx, npm create, pnpm dlx, uvx, pipx...: downloads a package and runs it straight away. */
function analyzeRun(words: string[], opts: RawInstallOptions): RawInstall | undefined {
  const run = runToolAt([programName(words[0]!), ...words.slice(1, 3)]);
  if (!run) return undefined;
  const args = words.slice(run.length);
  const npmFamily = runsNpmPackage(run.tool);
  if (run.tool.endsWith('-create')) {
    // A plain "npm init" only writes package.json; a git or local starter isn't from the registry.
    if (readCreate(run.tool, args).pkg === undefined) return undefined;
  } else if (npmFamily && args.some((a) => a === '--no' || a === '--no-install' || a === '--offline')) {
    // npx --no (--no-install) only ever runs what is already installed.
    return undefined;
  }
  let packages: string[] = [];
  try {
    const plan = planRun(run.tool, args, opts.cwd ?? process.cwd());
    if (plan.local) return undefined; // the project's own copy, checked when it was installed
    // "npx pkgsniff npm install x": pkgsniff itself, which then checks x.
    if (plan.specs.length === 1 && /^pkgsniff(?:@|$)/.test(plan.specs[0]!)) return undefined;
    packages = plan.specs;
  } catch {
    // Unusual flags (-c, a registry): still not checked, so still blocked; pkgsniff explains what it supports.
  }
  const segment = words.join(' ');
  return {
    kind: 'run',
    client: npmFamily ? 'npm' : 'pip',
    segment,
    packages,
    suggestion: ['pkgsniff', ...words.slice(0, run.length).map(programName), ...args].map(shellWord).join(' '),
  };
}

/** Values of a flag that can repeat ("-P a -P b", "--upgrade-package=a"). */
function flagValues(flags: string[], names: string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < flags.length; k++) {
    const f = flags[k]!;
    const eq = f.indexOf('=');
    const name = eq === -1 ? f : f.slice(0, eq);
    if (!names.includes(name)) continue;
    const value = eq === -1 ? flags[k + 1] : f.slice(eq + 1);
    if (value !== undefined && !value.startsWith('-')) out.push(value);
  }
  return out;
}

/** npm update, poetry update, uv lock --upgrade, cargo update...: new versions, unchecked. */
function analyzeUpdate(words: string[]): RawInstall | undefined {
  const program = programName(words[0]!);
  const rest = words.slice(1);
  let client: Client | undefined;
  let packages: string[] = [];
  if (program === 'cargo') {
    const args = rest[0]?.startsWith('+') ? rest.slice(1) : rest;
    const { flags, positional } = splitWords(args, new Set([...VALUE_FLAGS.cargo, '--precise']));
    if (positional[0] !== 'update') return undefined;
    client = 'cargo';
    packages = [...positional.slice(1), ...flagValues(flags, ['-p', '--package'])];
  } else if (program === 'uv') {
    const { flags, positional } = splitWords(rest, VALUE_FLAGS.uv);
    if (positional[0] !== 'lock' && positional[0] !== 'sync') return undefined;
    const named = flagValues(flags, ['-P', '--upgrade-package']);
    if (named.length === 0 && !flags.some((f) => f === '-U' || f === '--upgrade')) return undefined;
    client = 'uv';
    packages = named;
  } else {
    const found = identify(words[0]!, rest);
    if (!found) return undefined;
    const updates = UPDATE_COMMANDS[found.client];
    const { positional } = splitWords(found.rest, VALUE_FLAGS[found.client]);
    if (!updates || !updates.has(positional[0] ?? '')) return undefined;
    client = found.client;
    packages = positional.slice(1);
  }
  const { display, addVerb } = CLIENTS[client];
  const pm = ['pkgsniff', ...display.split(' '), addVerb];
  return {
    kind: 'update',
    client,
    segment: words.join(' '),
    packages,
    suggestion:
      packages.length > 0
        ? [...pm, ...packages].map(shellWord).join(' ')
        : `${pm.join(' ')} <package>   (for each dependency to update; pkgsniff picks the newest version that passes)`,
  };
}

function analyze(words: string[], opts: RawInstallOptions = {}): RawInstall | undefined {
  let i = 0;
  while (i < words.length && (WRAPPERS.has(words[i]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!))) i++;
  const program = words[i];
  if (program === undefined) return undefined;
  const inner = runnerCommand(words.slice(i));
  if (inner) {
    const found = analyze(inner, opts);
    return found && { ...found, segment: words.slice(i).join(' ') };
  }
  if (opts.runTools !== false) {
    const run = analyzeRun(words.slice(i), opts);
    if (run) return run;
  }
  if (opts.updates) {
    const update = analyzeUpdate(words.slice(i));
    if (update) return update;
  }
  const found = identify(program, words.slice(i + 1));
  if (!found) return undefined;
  const { client } = found;

  // Flags may come before the subcommand (npm --prefix web install x, pnpm -F web add x).
  const { flags, positional } = splitWords(found.rest, VALUE_FLAGS[client]);

  // yarn global add x / yarn workspace web add x
  let sub = positional.shift();
  if (client === 'yarn' && sub === 'global') sub = positional.shift();
  if (client === 'yarn' && sub === 'workspace') {
    positional.shift(); // workspace name; the suggestion can't keep it, the agent runs it from that folder
    sub = positional.shift();
  }
  if (sub === undefined || !ADD_COMMANDS[client].has(sub)) return undefined;

  const ecosystem = ecosystemOf(client);
  const parse =
    ecosystem === 'npm'
      ? parseNpmSpec
      : ecosystem === 'pypi'
        ? parsePypiSpec
        : (raw: string) => parseCrateSpec(raw, client === 'cargo-install' ? 'install' : 'add');
  const packages = positional.filter((p) => fromRegistry(p, parse, ecosystem));
  if (packages.length === 0) return undefined; // installing what's already listed, or local files

  const { display, addVerb } = CLIENTS[client];
  return {
    kind: 'install',
    client,
    segment: words.slice(i).join(' '),
    packages,
    suggestion: ['pkgsniff', ...display.split(' '), addVerb, ...flags, ...positional].map(shellWord).join(' '),
  };
}

/** Every package install (and tool run, and update when asked) in `command` that doesn't go through pkgsniff. */
export function findRawInstalls(command: string, opts: RawInstallOptions = {}): RawInstall[] {
  return splitCommands(command)
    .map((words) => analyze(words, opts))
    .filter((x): x is RawInstall => x !== undefined);
}
