import semver from 'semver';
import { parseCrateSpec } from '../adapters/crate-spec.js';
import { parseNpmSpec } from '../adapters/npm.js';
import { parsePypiSpec } from '../adapters/pypi.js';
import { parseGoSpec } from '../adapters/go.js';
import { parseGemSpec, RUBYGEMS_URL } from '../adapters/rubygems.js';
import { isGemfile, isLooseningPackageManagerFlag, REMOTE_SOURCE, runToolAt, sourceFlagProblem, VALUE_FLAGS, type RunTool } from '../args.js';
import { BUILD_FILE, filePath, MANIFEST_FILE, MCP_CONFIG, WRITES_FILE } from './prefilter.js';
import { writtenFiles } from './shell-writes.js';
import { planRun, readCreate, runsNpmPackage, splitPythonSpecs, type RunPlan } from '../run-tools.js';
import { CLIENTS, ecosystemOf, isClient, type Client, type PackageRequest } from '../types.js';
import { VERSION } from '../version.js';

/** A package install, one-off tool run or update in a shell command that bypasses pkgsniff. */
export interface RawInstall {
  /**
   * install: adds packages; run: downloads and runs a tool (npx, uvx); update: moves dependencies to newer
   * versions; source: installs from a URL, git or a file pkgsniff can't check (no suggestion, `why` says why).
   */
  kind: 'install' | 'run' | 'update' | 'source';
  client: Client;
  /** The offending part of the command, re-joined. */
  segment: string;
  packages: string[];
  /** The pkgsniff command to run instead. */
  suggestion: string;
  why?: string;
  /** run: how pkgsniff would run it, to write the command with the versions it checked. */
  plan?: RunPlan;
}

export type HookShell = 'bash' | 'powershell';

export interface RawInstallOptions {
  /** Folder the command runs in, to see whether npx would use a binary the project already has. */
  cwd?: string;
  /** Flag npx, npm create, pnpm dlx, yarn dlx, bunx, uvx, uv tool and pipx (hook-run-tools; default true). */
  runTools?: boolean;
  /** Flag npm update, poetry update, cargo update and similar (hook-updates; default false). */
  updates?: boolean;
  /** Shell the suggested commands will be pasted into (default bash). */
  shell?: HookShell;
}

/** Update subcommands per package manager. */
const UPDATE_COMMANDS: Partial<Record<Client, ReadonlySet<string>>> = {
  npm: new Set(['update', 'up', 'upgrade', 'udpate']),
  pnpm: new Set(['update', 'up', 'upgrade']),
  yarn: new Set(['upgrade', 'up', 'upgrade-interactive']),
  bun: new Set(['update']),
  poetry: new Set(['update']),
  pipenv: new Set(['update', 'upgrade']),
  gem: new Set(['update', 'up']),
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
  // gem takes any unique prefix of a command, and "i" for install.
  gem: new Set(['install', 'i', 'ins', 'inst', 'insta', 'instal']),
  // Bundler (Thor) takes any unique prefix too: add is the only command starting with "a".
  bundle: new Set(['add', 'ad', 'a']),
  go: new Set(['get']),
  // go install pkg@version; without a version it builds what go.mod already requires.
  'go-install': new Set(['install']),
};

/**
 * Where cargo takes crates from when not from crates.io; pkgsniff checks neither: "remote" (a git repository or
 * an index URL) or "yours" (a local folder, or a registry named in your own Cargo config).
 */
function cargoOtherSource(flags: string[]): 'remote' | 'yours' | undefined {
  let found: 'yours' | undefined;
  for (let k = 0; k < flags.length; k++) {
    const flag = flags[k]!;
    const eq = flag.indexOf('=');
    const name = eq === -1 ? flag : flag.slice(0, eq);
    if (name === '--git' || name === '--index') return 'remote';
    if (name === '--path' || name === '--base') found = 'yours';
    if (name === '--registry' && (eq === -1 ? flags[k + 1] : flag.slice(eq + 1)) !== 'crates-io') found = 'yours';
  }
  return found;
}

/**
 * Where gem or bundle takes gems from when not from rubygems.org: "remote" (another source, git) or "yours"
 * (this machine). --source https://rubygems.org is rubygems.org; bundle add --glob alone changes nothing.
 */
function gemOtherSource(flags: string[]): 'remote' | 'yours' | undefined {
  let found: 'yours' | undefined;
  for (let k = 0; k < flags.length; k++) {
    const [name, attached] = flags[k]!.split(/=(.*)/s) as [string, string | undefined];
    if ((name === '-s' || name === '--source') && RUBYGEMS_URL.test(attached ?? flags[k + 1] ?? '')) continue;
    if (['-s', '--source', '--git', '--github', '--config-file'].includes(name)) return 'remote';
    if (['--path', '-l', '--local'].includes(name)) found = 'yours';
  }
  return found;
}

/** Local folders and files: the user's own code, installed as it is. */
const LOCAL_SOURCE = /^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/]|(?:file|link|portal|workspace):)|@(?:file|link|portal|workspace):/i;
/** npm's GitHub shorthand, user/repo. */
const NPM_SHORTHAND = /^[^@\s][^/\s]*\/[^/\s]+$/;

/** Why an install takes a package from somewhere pkgsniff can't check, if it does: a URL, git, or a list it hasn't checked. */
function unverifiableSource(client: Client, rest: string[], flags: string[], positional: string[]): string | undefined {
  const ecosystem = ecosystemOf(client);
  const remote = positional.find((p) => !LOCAL_SOURCE.test(p) && (REMOTE_SOURCE.test(p) || (ecosystem === 'npm' && NPM_SHORTHAND.test(p))));
  if (remote) return `${remote} is not from the registry`;
  if (ecosystem === 'crates') return cargoOtherSource(flags) === 'remote' ? 'it takes the crate from outside crates.io' : undefined;
  if (ecosystem === 'rubygems') {
    if (gemOtherSource(flags) === 'remote') return 'it takes the gem from outside rubygems.org';
    // gem install -g deps.rb, like pip install -r: fine for a Gemfile the hook checks when it changes.
    const list = flagValues(flags, ['-g', '--file']).find((f) => !isGemfile(f));
    return list === undefined ? undefined : `it installs what ${list} lists, which pkgsniff hasn't checked (it checks Gemfiles when they change)`;
  }
  return sourceFlagProblem(client, rest);
}

/**
 * Programs that run the command after them, possibly after options of their own (sudo -u bob npm install x),
 * including version managers (rbenv exec, asdf exec, mise exec --, chruby-exec 3.3 --, rvm 3.3 do), wsl and
 * Windows' start (cmd /c start /b npx x).
 */
const WRAPPERS = new Set([
  'sudo', 'doas', 'env', 'command', 'exec', 'time', 'nohup', 'call', 'corepack', 'timeout', 'nice', 'stdbuf', 'xargs', 'watch',
  'rbenv', 'pyenv', 'nodenv', 'asdf', 'mise', 'rvm', 'chruby-exec', 'wsl', 'start',
]);
/** Shell keywords that can start a simple command (if ! npm ls x; then npm i x; fi). */
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!']);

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
        // Inside double quotes a backslash only escapes another quote, a backslash, or a shell variable.
        // It stays a path separator in Windows paths like "C:\\Users\\bob\\npm\\npm.cmd".
        if (input[j] === '\\' && j + 1 < input.length && /["\\$`\n]/.test(input[j + 1]!)) j++;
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
    } else if ((ch === '{' || ch === '}') && !inWord && !(ch === '{' && next === '}')) {
      // A group or block: { npm i x; }, PowerShell's if (...) { npm i x }. Inside a word (${VAR}) it's left alone.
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

/**
 * The names a word can invoke, after Windows and POSIX path/escape handling: a Windows
 * path can end in "\\", while in bash a backslash escapes a character in the name
 * ("np\\m" is npm). "C:\\nodejs\\npm.cmd" -> ["npm"], "np\\m" -> ["m", "npm"].
 */
export function programNames(word: string): string[] {
  const clean = (w: string) => w.replace(/@.*$/, '').replace(/\.(cmd|exe|ps1|bat)$/i, '').toLowerCase();
  const windows = clean(word.replace(/^.*[\\/]/, ''));
  const posix = clean(word.replace(/\\/g, '').replace(/^.*\//, ''));
  return windows === posix ? [windows] : [windows, posix];
}

/** The name to show or match: the first spelling that is a known program, else the raw one. */
function knownProgramName(word: string, known: (name: string) => boolean): string {
  return programNames(word).find(known) ?? programNames(word)[0]!;
}

/** Single-quotes words that need it, for the shell the command runs in. */
const shellWord = (w: string, shell: HookShell = 'bash'): string => {
  if (/^[\w@./:^~=,+-]+$/.test(w)) return w;
  return shell === 'powershell' ? `'${w.replace(/'/g, "''")}'` : `'${w.replace(/'/g, "'\\''")}'`;
};

function parses(arg: string, parse: (raw: string) => PackageRequest): boolean {
  try {
    parse(arg);
    return true;
  } catch {
    return false;
  }
}

/** A Go module or package from outside this module: its first element is a domain (github.com/x/y/..., gopkg.in/yaml.v3). */
const GO_REMOTE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/@]|$)/i;
/** A word whose value the hook can't see: a variable, a command substitution, xargs' input. */
const GO_UNSEEN = /[$%`{]|xargs-input/;
/** -modfile: requirements from a file the hook doesn't read, so even a package with no version can come from anywhere. */
const GO_MODFILE = /^--?modfile(?:=|$)/;
/** go get's -u and -u=patch: the dependencies move to newer versions too. */
const GO_UPDATE_FLAG = /^--?u(?:=|$)/;

/** Local paths, git and URL sources, and archives: installs pkgsniff leaves to the package manager. */
const NOT_FROM_REGISTRY = [
  /^\.{1,2}(?:[\\/]|$)/, // ./lib, ..
  /^[\\/~]/, // /abs/path, ~/x
  /^[A-Za-z]:[\\/]/, // C:\x
  /^(?:git\+|git:|git@|https?:|ssh:|file:|link:|portal:|workspace:|github:|gitlab:|bitbucket:|gist:)/i,
  /@(?:file|link|portal|workspace):/i, // pnpm "pkg@workspace:*"
  /\.(?:tgz|tar|tar\.gz|tar\.bz2|zip|whl|gem)$/i,
  /^[^@\s][^/\s]*\/[^/\s]+$/, // npm's GitHub shorthand, user/repo
];

/**
 * Whether an argument installs something from the registry. A spec that doesn't parse but
 * isn't a local or git source either (an npm alias "x@npm:y", a pip requirement with
 * markers) counts too, so it is blocked rather than let through unchecked. Cargo rejects
 * crate specs pkgsniff can't read, so for crates only parsing ones count.
 */
function fromRegistry(arg: string, parse: (raw: string) => PackageRequest, ecosystem: string): boolean {
  // Anything but a path starting with a domain is the standard library, this module or a pattern (./..., all); @none removes.
  if (ecosystem === 'go') return (GO_REMOTE.test(arg) || GO_UNSEEN.test(arg)) && !/\.go$|@none$/i.test(arg);
  if (parses(arg, parse)) return true;
  return ecosystem !== 'crates' && !NOT_FROM_REGISTRY.some((re) => re.test(arg));
}

/** Splits arguments into flags (with their values) and positional words, with their indexes in `rest`. */
function splitWords(
  rest: string[],
  valueFlags: ReadonlySet<string>,
): { flags: string[]; positional: string[]; positions: number[] } {
  const flags: string[] = [];
  const positional: string[] = [];
  const positions: number[] = [];
  for (let j = 0; j < rest.length; j++) {
    const w = rest[j]!;
    if (w.startsWith('-') && w !== '-') {
      flags.push(w);
      if (!w.includes('=') && valueFlags.has(w) && rest[j + 1] !== undefined) flags.push(rest[++j]!);
    } else {
      positional.push(w);
      positions.push(j);
    }
  }
  return { flags, positional, positions };
}

const isPip = (name: string): boolean => /^pip\d*(?:\.\d+)?$/.test(name);
const isPython = (name: string): boolean => /^(?:python\d*(?:\.\d+)?|py)$/.test(name);
/** gem3.3 and bundle3.3 (Debian's versioned binaries), and bundler, the same program as bundle. */
const rubyTool = (name: string): 'gem' | 'bundle' | undefined =>
  /^gem\d*(?:\.\d+)?$/.test(name) ? 'gem' : /^bundler?\d*(?:\.\d+)?$/.test(name) ? 'bundle' : undefined;
const isRuby = (name: string): boolean => /^(?:j|truffle)?ruby\d*(?:\.\d+)?$/.test(name);
/** go, and the go1.22.0 style commands golang.org/dl installs. */
const isGo = (name: string): boolean => /^go(?:\d+(?:\.\d+)*(?:rc\d+|beta\d+)?|tip)?$/.test(name);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'poetry', 'pipenv', 'uv', 'cargo']);
/** ruby's options that take the next word as their value. */
const RUBY_VALUE_FLAGS = new Set(['-I', '-r', '-C', '-E', '-F', '-K', '-x']);

/** Which package manager a command runs, and the words that are its own arguments. */
function identify(program: string, rest: string[]): { client: Client; rest: string[] } | undefined {
  let name: string | undefined;
  for (const candidate of programNames(program)) {
    if (PACKAGE_MANAGERS.has(candidate) || isPip(candidate) || isPython(candidate) || isRuby(candidate) || isGo(candidate)) name = candidate;
    name = rubyTool(candidate) ?? name;
  }
  if (name === undefined) return undefined;
  if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun' || name === 'poetry' || name === 'pipenv') {
    return { client: name, rest };
  }
  if (isPip(name)) return { client: 'pip', rest };
  if (isGo(name)) return { client: splitWords(rest, VALUE_FLAGS.go).positional[0] === 'install' ? 'go-install' : 'go', rest };
  if (name === 'gem' || name === 'bundle') {
    return gemOtherSource(splitWords(rest, VALUE_FLAGS[name]).flags) === 'yours' ? undefined : { client: name, rest };
  }
  if (isRuby(name)) {
    // ruby -S gem install x, ruby /usr/bin/bundle add x: the script it runs.
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j]!;
      if (w === '-S') return rest[j + 1] === undefined ? undefined : identify(rest[j + 1]!, rest.slice(j + 2));
      if (w === '-e' || w === '--') return undefined;
      if (!w.startsWith('-')) return programNames(w).some((n) => rubyTool(n)) ? identify(w, rest.slice(j + 1)) : undefined;
      if (RUBY_VALUE_FLAGS.has(w)) j++;
    }
    return undefined;
  }
  if (name === 'uv') {
    // "uv pip install x" (possibly with global flags first) is uv's pip interface.
    const { positional, positions } = splitWords(rest, VALUE_FLAGS.uv);
    if (positional[0] === undefined || !programNames(positional[0]).includes('pip')) return { client: 'uv', rest };
    const at = positions[0]!;
    return { client: 'uv-pip', rest: [...rest.slice(0, at), ...rest.slice(at + 1)] };
  }
  if (name === 'cargo') {
    // cargo +nightly add x: the toolchain comes first.
    const args = rest[0]?.startsWith('+') ? rest.slice(1) : rest;
    const { flags, positional } = splitWords(args, VALUE_FLAGS.cargo);
    if (cargoOtherSource(flags) === 'yours') return undefined;
    if (positional[0] === 'add') return { client: 'cargo', rest: args };
    if (positional[0] === 'install') return { client: 'cargo-install', rest: args };
    return undefined;
  }
  if (isPython(name)) {
    // python [options] -m pip ...
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j]!;
      // -m pip, -mpip, -Im pip: switches that take no value can share the dash with -m.
      const m = /^-[bBdEiIOPqsSuvx]*m(.*)$/.exec(w);
      if (m) {
        const module = m[1] || (rest[j + 1] ?? '');
        const after = rest.slice(j + (m[1] ? 1 : 2));
        const mod = programNames(module);
        if (mod.some((n) => /^pip\d*$/.test(n))) return { client: 'pip', rest: after };
        if (mod.some((n) => n === 'uv' || n === 'pipenv')) return identify(module, after);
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
  bundle: new Set(['--gemfile']),
  bundler: new Set(['--gemfile']),
};

const RUN_PROGRAMS = new Set(['npx', 'npm', 'bunx', 'bun', 'pnpx', 'pnpm', 'yarn', 'uvx', 'uv', 'pipx', 'go']);

/** The command a runner runs ("uv run --with rich pip install x" -> pip install x), if `words` is one. */
function runnerCommand(words: string[]): string[] | undefined {
  const valueFlags = programNames(words[0]!).map((name) => RUNNERS[name]).find((flags) => flags !== undefined);
  if (!valueFlags) return undefined;
  const { positional, positions } = splitWords(words.slice(1), valueFlags);
  // bundle exec gem install x (Bundler also takes e, ex and exe for exec)
  if (!['run', 'exec', 'e', 'ex', 'exe'].includes(positional[0] ?? '')) return undefined;
  const runAt = positions[0]! + 1;
  // run's own options come first; the command is the first word that names a package manager or Python.
  for (let k = runAt + 1; k < words.length; k++) {
    const w = words[k]!;
    if (w === '--') {
      const next = words[k + 1];
      return next !== undefined && (identify(next, words.slice(k + 2)) || programNames(next).some(isPython)) ? words.slice(k + 1) : undefined;
    }
    if (w.startsWith('-')) {
      if (w === '-m' || w === '--module') return ['python', ...words.slice(k)]; // uv run -m pip install x
      if (!w.includes('=') && valueFlags.has(w)) k++;
      continue;
    }
    if (identify(w, words.slice(k + 1)) || programNames(w).some(isPython)) return words.slice(k);
    return undefined;
  }
  return undefined;
}

/** What to suggest when a tool's flags are not supported: never repeat the rejected flags. */
const RUN_HINTS: Record<RunTool, string> = {
  npx: 'pkgsniff npx <package> [args]',
  bunx: 'pkgsniff bunx <package> [args]',
  'pnpm-dlx': 'pkgsniff pnpm dlx <package> [args]',
  'yarn-dlx': 'pkgsniff yarn dlx <package> [args]',
  'npm-create': 'pkgsniff npm create <name> [args]',
  'pnpm-create': 'pkgsniff pnpm create <name> [args]',
  'yarn-create': 'pkgsniff yarn create <name> [args]',
  'bun-create': 'pkgsniff bun create <name> [args]',
  uvx: 'pkgsniff uvx <package> [args]',
  'uv-tool-install': 'pkgsniff uv tool install <package>',
  'pipx-run': 'pkgsniff pipx run <package> [args]',
  'pipx-install': 'pkgsniff pipx install <package>',
  'go-run': 'pkgsniff go run <package>@<version> [args]',
};

/** Whether a one-off tool spec runs pkgsniff at a version at least as new as this build. */
function trustedPkgsniff(spec: string): boolean {
  if (spec === 'pkgsniff' || spec === 'pkgsniff@latest') return true;
  const m = /^pkgsniff@(.+)$/.exec(spec);
  if (!m) return false;
  const version = semver.valid(m[1]!);
  return version !== null && semver.valid(VERSION) !== null && semver.gte(version, VERSION);
}

/** npx, npm create, pnpm dlx, uvx, pipx...: downloads a package and runs it straight away. */
function analyzeRun(words: string[], opts: RawInstallOptions): RawInstall | undefined {
  const name = knownProgramName(words[0]!, (n) => RUN_PROGRAMS.has(n) || isGo(n));
  const program = isGo(name) ? 'go' : name;
  let head = [program, ...words.slice(1, 3)];
  let run = runToolAt(head);
  let args = run ? words.slice(run.length) : [];
  let lead: string[] = [];
  if (!run) {
    // The package manager's own options may come before the subcommand: npm -y exec x, pnpm -C web dlx x, uv -q tool run x.
    const { flags, positions } = splitWords(
      words.slice(1),
      (VALUE_FLAGS as Partial<Record<string, ReadonlySet<string>>>)[program] ?? new Set(),
    );
    const at = positions[0] === undefined ? -1 : positions[0] + 1;
    if (flags.length === 0 || at === -1) return undefined;
    head = [program, ...words.slice(at, at + 2)];
    run = runToolAt(head);
    if (!run) return undefined;
    lead = words.slice(1, at);
    args = words.slice(at + run.length - 1);
  }
  const npmFamily = runsNpmPackage(run.tool);
  if (run.tool.endsWith('-create')) {
    // A plain "npm init" only writes package.json; a git or local starter isn't from the registry.
    try {
      if (readCreate(run.tool, args).pkg === undefined) return undefined;
    } catch {
      // Let the caller block with a generic suggestion.
    }
  } else if (npmFamily && [...lead, ...args].some((a) => a === '--no' || a === '--no-install' || a === '--offline')) {
    // npx --no (--no-install) only ever runs what is already installed.
    return undefined;
  }
  let packages: string[] = [];
  let suggestion = RUN_HINTS[run.tool];
  let plan: RunPlan | undefined;
  try {
    plan = planRun(run.tool, args, opts.cwd ?? process.cwd());
    if (plan.local) return undefined; // the project's own copy, checked when it was installed
    // "npx pkgsniff npm install x": pkgsniff itself, which then checks x. An old pinned copy isn't trusted.
    if (plan.specs.length === 1 && trustedPkgsniff(plan.specs[0]!)) return undefined;
    packages = plan.specs;
    suggestion = ['pkgsniff', ...head.slice(0, run.length), ...args].map((w) => shellWord(w, opts.shell)).join(' ');
  } catch {
    // Unusual flags (-c, a registry): still not checked, so still blocked; the generic hint
    // points at pkgsniff without repeating flags it refuses.
  }
  const segment = words.join(' ');
  return {
    kind: 'run',
    client: run.tool === 'go-run' ? 'go' : npmFamily ? 'npm' : 'pip',
    segment,
    packages,
    suggestion,
    ...(plan ? { plan } : {}),
  };
}

/** "uv run --with rich script.py": uv installs rich from PyPI before running the script. */
function analyzeUvRunWith(words: string[], opts: RawInstallOptions): RawInstall | undefined {
  if (!programNames(words[0]!).includes('uv')) return undefined;
  const { positional, positions } = splitWords(words.slice(1), VALUE_FLAGS.uv);
  if (positional[0] !== 'run') return undefined;
  const runAt = positions[0]! + 1;
  const packages: string[] = [];
  let unknown = false;
  let remote: string | undefined;
  const addPackages = (value: string) => {
    const values = splitPythonSpecs(value);
    remote ??= values.find((v) => REMOTE_SOURCE.test(v));
    packages.push(...values.filter((v) => fromRegistry(v, parsePypiSpec, 'pypi')));
  };
  // run's own options come before the command it runs.
  for (let k = runAt + 1; k < words.length; k++) {
    const w = words[k]!;
    if (w === '--' || !w.startsWith('-')) break;
    const long = /^--(with(?:-requirements|-editable|-executables-from)?)(?:=(.*))?$/.exec(w);
    const short = /^-[qvUhV]*w(.*)$/.exec(w);
    if (long) {
      const flag = long[1]!;
      const value = (long[2] ?? words[++k] ?? '').replace(/^=/, '');
      if (flag === 'with-requirements') unknown = true;
      else if (flag === 'with-editable' && REMOTE_SOURCE.test(value)) remote ??= value;
      else if (flag === 'with' || flag === 'with-executables-from') addPackages(value);
    } else if (short) {
      addPackages((short[1] || words[++k] || '').replace(/^=/, ''));
    } else if (!w.includes('=') && VALUE_FLAGS.uv.has(w)) {
      k++; // another option's value, not a package
    }
  }
  if (remote) return { kind: 'source', client: 'uv', segment: words.join(' '), packages: [], suggestion: '', why: `${remote} is not from the registry` };
  if (packages.length === 0 && !unknown) return undefined;
  const quote = (w: string) => shellWord(w, opts.shell);
  return {
    kind: 'install',
    client: 'uv',
    segment: words.join(' '),
    packages,
    suggestion:
      packages.length > 0
        ? `${['pkgsniff', 'uv', 'add', ...packages].map(quote).join(' ')}   (then run it without --with or --with-executables-from)`
        : 'pkgsniff uv add <package>   (for each package in the requirements file, then run it without --with-requirements)',
  };
}

/** Values of a flag that can repeat ("-P a -P b", "-Pa", "--upgrade-package=a"). */
function flagValues(flags: string[], names: string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < flags.length; k++) {
    const f = flags[k]!;
    const eq = f.indexOf('=');
    const name = eq === -1 ? f : f.slice(0, eq);
    if (names.includes(name)) {
      const value = eq === -1 ? flags[k + 1] : f.slice(eq + 1);
      if (value !== undefined && !value.startsWith('-')) out.push(value);
    } else if (!f.startsWith('--') && names.includes(f.slice(0, 2)) && f.length > 2) {
      const value = f.slice(2).replace(/^=/, '');
      if (value !== '') out.push(value);
    }
  }
  return out;
}

/** npm update, poetry update, uv lock --upgrade, cargo update...: new versions, unchecked. */
function analyzeUpdate(words: string[], opts: RawInstallOptions): RawInstall | undefined {
  const names = programNames(words[0]!);
  const program = names.includes('cargo') ? 'cargo' : names.includes('uv') ? 'uv' : undefined;
  const rest = words.slice(1);
  let client: Client | undefined;
  let packages: string[] = [];
  const found = program ? undefined : identify(words[0]!, rest);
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
  } else if (found?.client === 'go') {
    // go get -u [modules], go get -u=patch ./...: dependencies move to newer versions.
    const { flags, positional } = splitWords(rest, VALUE_FLAGS.go);
    if (positional[0] !== 'get' || !flags.some((f) => GO_UPDATE_FLAG.test(f))) return undefined;
    client = 'go';
    packages = positional.slice(1).filter((p) => fromRegistry(p, parseGoSpec, 'go'));
  } else {
    if (!found) return undefined;
    const updates = UPDATE_COMMANDS[found.client];
    const { flags, positional } = splitWords(found.rest, VALUE_FLAGS[found.client]);
    if (!updates || !updates.has(positional[0] ?? '')) return undefined;
    client = found.client;
    packages = positional.slice(1);
    // gem update --system [version] installs the rubygems-update gem.
    if (client === 'gem' && flags.includes('--system')) packages = [`rubygems-update${packages[0] ? `:${packages[0]}` : ''}`];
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
        ? [...pm, ...packages].map((w) => shellWord(w, opts.shell)).join(' ')
        : `${pm.join(' ')} <package>   (for each dependency to update; pkgsniff picks the newest version that passes)`,
  };
}

/** The command line a shell is told to run: bash -c "npm i x", cmd /c npm i x, pwsh -Command "npm i x", eval "npm i x". */
function shellScript(name: string, args: string[]): string | undefined {
  if (name === 'eval') return args.join(' ');
  if (/^(?:ba|z|da|k)?sh$/.test(name)) {
    const at = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
    return at === -1 ? undefined : args[at + 1];
  }
  const at =
    name === 'cmd'
      ? args.findIndex((a) => /^\/[ck]$/i.test(a))
      : name === 'powershell' || name === 'pwsh'
        ? args.findIndex((a) => /^-c(?:ommand)?$/i.test(a))
        : -1;
  // Unquoted, the rest of the line is the command (cmd /c npm i x).
  return at === -1 ? undefined : args.slice(at + 1).join(' ');
}

/** The script a shell program runs, trying every spelling the first word can have. */
export function shellScriptFrom(program: string, args: string[]): string | undefined {
  for (const name of programNames(program)) {
    const script = shellScript(name, args);
    if (script !== undefined) return script;
  }
  return undefined;
}

function analyze(words: string[], opts: RawInstallOptions = {}): RawInstall | undefined {
  let i = 0;
  while (i < words.length && (SHELL_KEYWORDS.has(words[i]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!))) i++;
  const program = words[i];
  if (program === undefined) return undefined;
  const wrapper = programNames(program).find((name) => WRAPPERS.has(name));
  if (wrapper === 'xargs') return analyzeXargs(words.slice(i), opts);
  if (wrapper) {
    // rvm 3.3,jruby do gem install x / mise x node@20 -- npm i x: the command comes after "do" or "--".
    const start = wrapper === 'rvm' ? words.indexOf('do', i) : wrapper === 'mise' ? words.indexOf('--', i) : -1;
    if (start !== -1) return analyze(words.slice(start + 1), opts);
    // The wrapped command follows the wrapper's options, some of which take a value (sudo -u bob, timeout -s KILL 300).
    let afterFlag = false;
    for (let k = i + 1; k < words.length; k++) {
      const w = words[k]!;
      if (w === '') continue; // start "" npx x: an empty window title
      if (w.startsWith('-') || (wrapper === 'start' && /^\/[a-z]+$/i.test(w))) {
        afterFlag = !w.includes('=');
        continue;
      }
      const found = analyze(words.slice(k), opts);
      if (found) return found;
      if (!afterFlag && !/^\d/.test(w)) return undefined; // the program it runs, which installs nothing
      afterFlag = false;
    }
    return undefined;
  }
  const script = shellScriptFrom(program, words.slice(i + 1));
  if (script !== undefined) return findRawInstalls(script, opts)[0];
  // uv run --with rich pip install x: the install it runs first; the next try then meets --with.
  const inner = runnerCommand(words.slice(i));
  const ran = inner && analyze(inner, opts);
  if (ran) return { ...ran, segment: words.slice(i).join(' ') };
  const withPackages = analyzeUvRunWith(words.slice(i), opts);
  if (withPackages || inner) return withPackages;
  if (opts.runTools !== false) {
    const run = analyzeRun(words.slice(i), opts);
    if (run) return run;
  }
  if (opts.updates) {
    const update = analyzeUpdate(words.slice(i), opts);
    if (update) return update;
  }
  const found = identify(program, words.slice(i + 1));
  if (!found) return undefined;
  const { client } = found;

  // gem install pg -- --with-pg-config=...: the words after "--" are build options, kept last.
  const cut = ecosystemOf(client) === 'rubygems' ? found.rest.indexOf('--') : -1;
  const build = cut === -1 ? [] : found.rest.slice(cut);
  // Flags may come before the subcommand (npm --prefix web install x, pnpm -F web add x).
  const { flags, positional } = splitWords(cut === -1 ? found.rest : found.rest.slice(0, cut), VALUE_FLAGS[client]);

  // yarn global add x / yarn workspace web add x
  let sub = positional.shift();
  if (client === 'yarn' && sub === 'global') sub = positional.shift();
  if (client === 'yarn' && sub === 'workspace') {
    positional.shift(); // workspace name; the suggestion can't keep it, the agent runs it from that folder
    sub = positional.shift();
  }
  if (client === 'bundle' && sub === 'plugin' && positional[0] === 'install') {
    const why = 'it installs Bundler plugins, which run inside every later bundle command, and pkgsniff has no command that checks them';
    return { kind: 'source', client, segment: words.slice(i).join(' '), packages: [], suggestion: '', why };
  }
  if (sub === undefined || !ADD_COMMANDS[client].has(sub)) return undefined;
  const why = unverifiableSource(client, found.rest, flags, positional);
  if (why) return { kind: 'source', client, segment: words.slice(i).join(' '), packages: [], suggestion: '', why };

  const ecosystem = ecosystemOf(client);
  const parse =
    ecosystem === 'npm'
      ? parseNpmSpec
      : ecosystem === 'pypi'
        ? parsePypiSpec
        : ecosystem === 'rubygems'
          ? parseGemSpec
          : ecosystem === 'go'
            ? parseGoSpec
            : (raw: string) => parseCrateSpec(raw, client === 'cargo-install' ? 'install' : 'add');
  const modfile = ecosystem === 'go' && flags.some((f) => GO_MODFILE.test(f));
  const packages = positional.filter((p) => fromRegistry(p, parse, ecosystem) && (client !== 'go-install' || modfile || /@|[$%`{]|xargs-input/.test(p)));
  if (packages.length === 0) return undefined; // installing what's already listed, or local files

  const { display, addVerb } = CLIENTS[client];
  // pkgsniff turns down go get -u (newer dependencies, unchecked): the suggestion leaves it out.
  const shown = ecosystem === 'go' ? flags.filter((f) => !GO_UPDATE_FLAG.test(f)) : flags;
  return {
    kind: 'install',
    client,
    segment: words.slice(i).join(' '),
    packages,
    suggestion: ['pkgsniff', ...display.split(' '), addVerb, ...shown, ...positional, ...build]
      .map((w) => shellWord(w, opts.shell))
      .join(' '),
  };
}

/** xargs options that take the next word as their value. */
const XARGS_VALUE_FLAGS = new Set(['-a', '-d', '-E', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--eof', '--max-lines', '--max-args', '--max-procs', '--max-chars']);

/**
 * xargs runs a command with the words it reads added at the end, or in place of -I's placeholder. An install or
 * tool run whose package comes from there installs one nobody can see; any other command is read as it is.
 */
function analyzeXargs(words: string[], opts: RawInstallOptions): RawInstall | undefined {
  let placeholder: string | undefined;
  for (let k = 1; k < words.length; k++) {
    const w = words[k]!;
    const replace = /^-I(.*)$/.exec(w) ?? /^(?:-i|--replace=?)(.*)$/.exec(w);
    if (replace) {
      placeholder = replace[1] || (w === '-I' ? words[++k] : '{}');
      continue;
    }
    if (w.startsWith('-')) {
      if (XARGS_VALUE_FLAGS.has(w)) k++;
      continue;
    }
    const command = words.slice(k);
    // splitCommands drops {}, so a -I{} placeholder reads as if the input came last.
    const at = placeholder !== undefined && command.some((x) => x.includes(placeholder!));
    const fed = analyze(at ? command.map((x) => x.split(placeholder!).join('xargs-input')) : [...command, 'xargs-input'], opts);
    if (!fed?.packages.some((p) => p.includes('xargs-input'))) return analyze(command, opts);
    // xargs npm i x: the packages it names, as without xargs.
    const own = at ? undefined : analyze(command, opts);
    if (own?.packages.length) return own;
    const why = "it installs the packages xargs reads from its input, which pkgsniff can't see. Name them on the command line instead, where pkgsniff checks them";
    return { kind: 'source', client: fed.client, segment: words.join(' '), packages: [], suggestion: '', why };
  }
  return undefined;
}

/** The install or tool run in one command given as words (an MCP server's command and args), if it has one. */
export const rawInstallIn = (words: string[], opts: RawInstallOptions = {}): RawInstall | undefined => analyze(words, opts);

/** Every package install (and tool run, and update when asked) in `command` that doesn't go through pkgsniff. */
export function findRawInstalls(command: string, opts: RawInstallOptions = {}): RawInstall[] {
  return splitCommands(command)
    .map((words) => analyze(words, opts))
    .filter((x): x is RawInstall => x !== undefined);
}

/** Environment variables that turn checks off or change what pkgsniff trusts. */
const SETTINGS_ENV = /PKGSNIFF_(?:DISABLE|CONFIG|CACHE_DIR|NPM_REGISTRY|PYPI_INDEX|MAVEN_PRIVATE_GROUPS|AGENT)\b(?:\s*=|['"]\s*,)|\bsetx\s+PKGSNIFF_/i;
/**
 * In a command that runs pkgsniff: the variables that say an agent is installing (agent mode), set, unset or
 * emptied in any way, or the whole environment cleared. Read with quotes and escapes removed.
 */
const AGENT_ENV = /\b(?:CLAUDECODE|AI_AGENT|PKGSNIFF_AGENT)\b|\benv\b[^;&|]*\s(?:-[a-z]*i[a-z]*|--ignore-environment|-)(?=\s|$)|Env:\S*\*/i;
/** Saved for every later session, the hook's included: setx CLAUDECODE 0, SetEnvironmentVariable, the registry (read with \ as /). */
const AGENT_ENV_SAVED = /\bsetx\s+['"]?(?:CLAUDECODE|AI_AGENT|PKGSNIFF_AGENT)\b|SetEnvironmentVariable\W+(?:CLAUDECODE|AI_AGENT|PKGSNIFF_AGENT)\b|HK(?:CU|EY_CURRENT_USER):?\/Environment\b[^;&|]*\b(?:CLAUDECODE|AI_AGENT|PKGSNIFF_AGENT)\b/i;
/** The folders pkgsniff's settings are read from: the user's (always trusted), and on Windows the organization's policy. */
const SETTINGS_HOMES = 'APPDATA|XDG_CONFIG_HOME|HOME|USERPROFILE|PROGRAMDATA|ALLUSERSPROFILE';
/** In a command that runs pkgsniff: moving one of those folders. */
const CONFIG_HOME_ENV = new RegExp(`\\b(?:${SETTINGS_HOMES})(?:\\s*=|['"]\\s*,)|Env:(?:${SETTINGS_HOMES})\\b|-Name\\s+['"]?(?:${SETTINGS_HOMES})\\b`, 'i');
/** In any command: moving one of them for every later session, the hook's included (read with / for a backslash). */
const CONFIG_HOME_SAVED = new RegExp(
  `\\bsetx\\s+['"]?(?:${SETTINGS_HOMES})\\b|SetEnvironmentVariable\\W+(?:${SETTINGS_HOMES})\\b|HK(?:CU|EY_CURRENT_USER):?/Environment\\b[^;&|]*\\b(?:${SETTINGS_HOMES})\\b`,
  'i',
);
/** pkgsniff's settings files, and the folders they are in (rm -rf /etc/pkgsniff, cd C:/ProgramData/pkgsniff), read with / for a backslash. */
const SETTINGS_PATH = /\.pkgsniff\.json|pkgsniff\/(?:config|trusted|policy)\.json/i;
const SETTINGS_FOLDER = /(?:ProgramData|ALLUSERSPROFILE|\/etc|Application Support|(?<![a-z])APPDATA|Roaming|\.config|XDG_CONFIG_HOME)%?\/pkgsniff(?![\w.-])|PKGSNI~\d/i;
/** Ways to replace or break a file besides writing it, for those folders only ("install" would match npm install elsewhere). */
const BREAKS_FILE = /\b(?:ln|mklink|truncate|chmod|chown|icacls|install|shred|dd)\b/i;
/**
 * Environment variables that point a package manager at another registry or index than the one pkgsniff checked,
 * or at a config file that can (GEMRC, Bundler's config folders). Bundler's mirror names hold a URL
 * (BUNDLE_MIRROR__HTTPS://RUBYGEMS__ORG/), so they run up to the "=".
 */
const REGISTRY_ENV_NAMES =
  'npm_config_(?:registry|userconfig|globalconfig|strict_ssl)|PIP_(?:INDEX_URL|EXTRA_INDEX_URL|FIND_LINKS|CONFIG_FILE|TRUSTED_HOST|NO_BINARY)|' +
  'UV_(?:INDEX_URL|EXTRA_INDEX_URL|DEFAULT_INDEX|INDEX|FIND_LINKS|CONFIG_FILE|NO_BINARY|NO_BINARY_PACKAGE|INSECURE_HOST)|' +
  'CARGO_REGISTRIES_\\w+_INDEX|YARN_NPM_REGISTRY_SERVER|BUN_CONFIG_REGISTRY|GEMRC|BUNDLE_(?:CONFIG|USER_CONFIG|USER_HOME|APP_CONFIG)|' +
  'POETRY_(?:REPOSITORIES_\\w+_URL|CONFIG_FILE)|NODE_TLS_REJECT_UNAUTHORIZED|GO(?:PROXY|NOPROXY|PRIVATE|NOSUMDB|NOSUMCHECK|SUMDB|INSECURE|ENV)';
/** Go's settings files: go env -w writes the user's, and GOROOT/go.env holds the defaults (GOPROXY, GOSUMDB). */
const GO_ENV_FILE = /(?:^|\/)go\/env$|(?:^|\/)go\.env$/i;
const REGISTRY_ENV = new RegExp(
  `\\b(?:(?:${REGISTRY_ENV_NAMES})\\b|BUNDLE_MIRROR__[^\\s='"]+)(?:\\s*=|['"]\\s*,)|\\bsetx\\s+(?:${REGISTRY_ENV_NAMES}|BUNDLE_MIRROR__)`,
  'i',
);
const REGISTRY_ENV_NAME = new RegExp(`^(?:${REGISTRY_ENV_NAMES}|BUNDLE_MIRROR__.+)$`, 'i');

/**
 * Why an environment variable set in an agent's or an MCP server's settings loosens pkgsniff, if it does.
 * registryOnly: for a server's own variables, which reach only the programs it starts, never the hook.
 */
export function envNameProblem(name: string, registryOnly = false): string | undefined {
  if (REGISTRY_ENV_NAME.test(name)) return 'it sets an environment variable that changes where packages are installed from';
  if (registryOnly) return undefined;
  if (/^(?:PKGSNIFF_\w+|CLAUDECODE|AI_AGENT)$/i.test(name)) return 'it sets an environment variable that changes what pkgsniff checks';
  return new RegExp(`^(?:${SETTINGS_HOMES})$`, 'i').test(name) ? 'it moves the folder pkgsniff reads its settings from' : undefined;
}

/** The Gemfile a command points Bundler at: BUNDLE_GEMFILE=x, --gemfile x, bundle config set gemfile x. */
const BUNDLE_GEMFILE =
  /\bBUNDLE_GEMFILE['"]?\s*=\s*['"]?([^\s'";&|]+)|\bsetx\s+BUNDLE_GEMFILE\s+['"]?([^\s'";&|]+)|\bbundler?\b[^;&|]*\s--gemfile(?:=|\s+)['"]?([^\s'";&|]+)|\bbundler?\s+config\b[^;&|]*\bgemfile\s+['"]?([^\s'";&|]+)/i;
/** Package-manager config files that can name the registry or index. */
const REGISTRY_CONFIG_FILE = /\.npmrc|\.yarnrc|bunfig\.toml|pip\.(?:conf|ini)|uv\.toml|\.cargo[\\/]config|\.gemrc|\.bundle[\\/]config|[\\/]go[\\/]env\b|go\.env\b/i;
/** Claude Code's settings and the other agents' hook files (prefilter.ts, AGENT_SETTINGS). */
const AGENT_SETTINGS_FILE = new RegExp(
  [
    String.raw`\.claude[\\/]settings(?:\.local)?\.json|\.codex[\\/](?:hooks\.json|config\.toml)|\.gemini[\\/]settings\.json`,
    String.raw`\.github[\\/](?:hooks(?:[\\/][^\\/\s'"]*\.json|(?![\\/][\w.-]))|copilot[\\/]settings)|\.cursor[\\/]hooks\.json`,
    String.raw`\.devin[\\/](?:hooks\.v1|config)|\.windsurf[\\/]hooks\.json|(?:\.clinerules|cline)[\\/]hooks|\.opencode[\\/]plugins?\b|opencode\.jsonc?`,
    // The whole folder: rm -rf .codex, mv .opencode x, rm .codex/*.json, cd .codex && rm hooks.json.
    String.raw`(?:^|[\s"'=;&|(\\/])\.(?:claude|codex|gemini|cursor|devin|windsurf|clinerules|opencode|github)(?![\w.-]|[\\/][\w.-])`,
  ].join('|'),
  'i',
);
/** pkgsniff options that turn checks off or check against another registry. */
const LOOSENING_FLAG = /^(?:--disable|--relaxed|--registry|--index|--index-url|--default-index|--extra-index-url|--pypi-mirror|-i)(?:=|$)/;
/** A word that runs pkgsniff: the command, or its script run by node ("node node_modules/pkgsniff/dist/cli.js", or .../dist/cli). */
const isPkgsniff = (word: string): boolean => programNames(word).includes('pkgsniff') || /pkgsniff\S*(?:\.[cm]?js|[\\/]cli)$/i.test(word);
/** Whether a command writes a file of MCP servers, where the servers it adds go unchecked; the Edit and Write tools are checked. */
export const writesMcpConfig = (command: string): boolean => writtenFiles(command).some((file) => MCP_CONFIG.test(filePath(file)));

/** Whether a command writes a package manifest or build file (npm pkg set dependencies.x too), so what it adds goes unchecked, as above. */
export const writesManifest = (command: string): boolean =>
  writtenFiles(command, true).some((file) => MANIFEST_FILE.test(filePath(file)) || BUILD_FILE.test(filePath(file)));

/**
 * Why a command loosens pkgsniff, if it does: it turns checks off, points pkgsniff or the
 * package manager at another registry, or rewrites pkgsniff's settings. Only the user decides that.
 */
/** The package managers a pkgsniff command line invokes: the word after pkgsniff (skipping its own flags). */
function packageManagerClientsIn(args: string[]): Client[] {
  let at = 0;
  while (at < args.length && args[at]!.startsWith('-')) {
    // pkgsniff's own value flags can take the next word.
    if (/^--(?:enable|disable)$/.test(args[at]!)) at++;
    at++;
  }
  const out: Client[] = [];
  const first = args[at];
  const second = args[at + 1];
  if (first === undefined) return out;
  for (const name of programNames(first)) {
    if (isClient(name)) out.push(name);
    else if (name === 'mvn') out.push('maven');
  }
  if (programNames(first).includes('uv') && second !== undefined && programNames(second).includes('pip')) out.push('uv-pip');
  if (programNames(first).includes('cargo') && (second === 'install' || second === 'i')) out.push('cargo-install');
  return out;
}

export function loosensPkgsniff(command: string): string | undefined {
  // As the shell reads it: "export PKGSNIFF_AGENT\"=0\"" and "unset CLAUDE''CODE" set and unset those variables.
  const flat = command.replace(/['"`\\^]/g, '');
  const runsPkgsniff = /pkgsniff(?!_)/i.test(flat);
  if (SETTINGS_ENV.test(command) || SETTINGS_ENV.test(flat)) return 'it sets an environment variable that changes what pkgsniff checks';
  if (runsPkgsniff && AGENT_ENV.test(flat)) return 'it changes the variables that tell pkgsniff an AI agent is installing';
  if (AGENT_ENV_SAVED.test(command.replace(/\\+/g, '/')) || AGENT_ENV_SAVED.test(flat)) return 'it changes the variables that tell pkgsniff an AI agent is installing';
  // Paths as the file system reads them: quotes gone, \ as /, doubled separators and ./ parts collapsed.
  const paths = command.replace(/['"`^]/g, '').replace(/[\\/]+(?:\.[\\/]+)*/g, '/');
  if ((runsPkgsniff && (CONFIG_HOME_ENV.test(flat) || CONFIG_HOME_ENV.test(command))) || CONFIG_HOME_SAVED.test(paths)) {
    return 'it moves the folder pkgsniff reads its settings from';
  }
  if (REGISTRY_ENV.test(command) || REGISTRY_ENV.test(flat)) return 'it sets an environment variable that changes where packages are installed from';
  // GOFLAGS=-modfile=x and GOWORK=x: requirements and replacements from a file the hook doesn't read.
  if (/\bGOFLAGS\b[^;&|]*-modfile|\bGOWORK\s*=\s*(?!off\b)\S/i.test(flat)) return "it points Go at a list of modules pkgsniff doesn't check";
  if (writtenFiles(command).some((f) => GO_ENV_FILE.test(filePath(f)))) return "it rewrites Go's settings, which say where modules come from";
  const gemfile = BUNDLE_GEMFILE.exec(command)?.slice(1).find(Boolean);
  if (gemfile !== undefined && !isGemfile(gemfile)) return `it points Bundler at ${gemfile}, a list of gems pkgsniff doesn't check (it checks Gemfiles when they change)`;
  if ((SETTINGS_PATH.test(paths) && WRITES_FILE.test(command)) || (SETTINGS_FOLDER.test(paths) && (WRITES_FILE.test(command) || BREAKS_FILE.test(command)))) {
    return "it rewrites pkgsniff's settings";
  }
  if (AGENT_SETTINGS_FILE.test(command) && WRITES_FILE.test(command)) return "it changes an AI agent's settings, which run the pkgsniff hook";
  if (/\bclaude\s+plugins?\s+(?:disable|uninstall|remove|rm)\b.*pkgsniff/i.test(command)) return 'it turns the pkgsniff plugin off';
  // The hook "pkgsniff init" sets up runs the pkgsniff command: once it is gone, the hook fails and the agent runs the tool call anyway.
  if (/\b(?:npm|pnpm|yarn|bun)\b[^;&|]*\s(?:uninstall|un|unlink|remove|rm|r)\s(?:[^;&|]*\s)?pkgsniff(?![\w.-])/i.test(flat)) return 'it uninstalls pkgsniff, which runs the hook';
  if (
    (/registry|index|replace-with|find-links|source|mirror/i.test(command) &&
      (/\bconfig\s+set\b/i.test(command) || (REGISTRY_CONFIG_FILE.test(command) && WRITES_FILE.test(command)))) ||
    // gem takes any unique prefix of a command (gem sou -a), and -ahttps://... or --append/--prepend.
    /\bpoetry\s+source\s+add\b|\bgem\s+so\w*\b[^;&|]*\s(?:-[a-z]*[ap]|--(?:add|append|prepend))|\bbundler?\s+config\b(?!\s+(?:get|unset)\b).*\bmirror\./i.test(command)
  ) {
    return 'it changes the registry packages are installed from';
  }
  for (const words of splitCommands(command)) {
    // bash -c "pkgsniff checks trust", eval "...": the command the shell is told to run.
    for (let i = 0; i < words.length; i++) {
      const script = shellScriptFrom(words[i]!, words.slice(i + 1));
      const why = script === undefined ? undefined : loosensPkgsniff(script);
      if (why) return why;
    }
    const at = words.findIndex(isPkgsniff);
    if (at === -1) continue;
    const args = words.slice(at + 1).map((a) => a.replace(/\\/g, ''));
    // pkgsniff reads its flags anywhere ("pkgsniff --json checks disable x", "pkgsniff checks -g disable x"), and a
    // flag can take the next word ("--enable checks checks trust", "checks --reason enable allow x age"): after any
    // "checks", only list, enable or nothing is safe, and no later word may be an action that loosens.
    const positional = args.filter((a) => !a.startsWith('-'));
    const action =
      positional.find((a, i) => positional[i - 1] === 'checks' && a !== 'enable' && a !== 'list') ??
      (positional.includes('checks') ? positional.slice(positional.indexOf('checks') + 1).find((a) => /^(?:disable|reset|trust|allow)$/.test(a)) : undefined);
    if (action !== undefined) return `it runs "pkgsniff checks ${action}"`;
    const flag = args.find((a) => LOOSENING_FLAG.test(a));
    if (flag) return `it runs pkgsniff with ${flag.replace(/=.*/, '')}`;
    // A flag the package manager reads as another source, including abbreviations (--reg) and clusters (-qi...).
    const clients = packageManagerClientsIn(args);
    const pmFlag = args.find((a) => clients.some((client) => isLooseningPackageManagerFlag(client, a)));
    if (pmFlag) return `it runs pkgsniff with ${pmFlag.replace(/=.*/, '')}`;
  }
  return undefined;
}
