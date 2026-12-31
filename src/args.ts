import { HOOK_AGENTS, type HookAgent } from './hook/agents.js';
import { CLIENTS, ecosystemOf, isClient, UsageError, type Client, type Ecosystem } from './types.js';

export interface Options {
  strict: boolean;
  relaxed: boolean;
  json: boolean;
  dryRun: boolean;
  noCache: boolean;
  /** Checks turned on or off for this run (--enable a,b / --disable c). */
  enable: string[];
  disable: string[];
  /** Check every direct dependency too. */
  deep: boolean;
}

/** One-off tools run through pkgsniff: checked, then run at the version checked. */
export const RUN_TOOLS = [
  'npx', 'bunx', 'pnpm-dlx', 'yarn-dlx', 'npm-create', 'pnpm-create', 'yarn-create', 'bun-create',
  'uvx', 'uv-tool-install', 'pipx-run', 'pipx-install', 'go-run',
] as const;
export type RunTool = (typeof RUN_TOOLS)[number];

export const INIT_TARGETS = ['claude', 'agents', 'cursor'] as const;
export type InitTarget = (typeof INIT_TARGETS)[number];
/** Where init puts the Claude Code hook: shared project settings, personal settings, or nowhere. */
export type HookPlacement = 'project' | 'local' | 'none';
/** Agents other than Claude Code that init can add the hook for. */
export type InitAgent = Exclude<HookAgent, 'claude'>;

export type ParsedArgs =
  | { command: 'help' }
  | { command: 'version' }
  | {
      command: 'install' | 'check';
      /** Undefined: detect from the project's files. */
      client?: Client;
      /** Packages and package-manager flags; split by splitArgs once the client is known. */
      args: string[];
      /** The user typed "add": a package is required (unlike "install", which can mean a restore). */
      add: boolean;
      options: Options;
    }
  | { command: 'init'; targets: InitTarget[]; hook: HookPlacement; agents: InitAgent[]; options: Options }
  | { command: 'hook'; agent: string }
  | { command: 'cache'; action: 'clear' | 'dir' }
  | {
      command: 'checks';
      action: 'list' | 'enable' | 'disable' | 'reset' | 'trust' | 'allow';
      ids: string[];
      /** For allow: the package, as <ecosystem>:<name>. */
      package?: string;
      /** For allow: why, until when (YYYY-MM-DD or "90d") and for which versions. */
      reason?: string;
      expires?: string;
      versions?: string[];
      global: boolean;
      options: Options;
    }
  | { command: 'audit'; paths: string[]; options: Options }
  | { command: 'mcp' }
  | { command: 'mcp-check'; options: Options }
  | { command: 'ci'; base?: string; all: boolean; audit: boolean; options: Options }
  | { command: 'run'; tool: RunTool; args: string[]; options: Options };

export const HELP = `pkgsniff: check packages before they are installed

Usage
  pkgsniff npm install <pkg...> [flags]   Check, then run npm install with the exact versions checked
  pkgsniff pnpm add <pkg...> [flags]      Same for pnpm, yarn and bun
  pkgsniff pip install <pkg...> [flags]   Same for Python: pip, uv add, uv pip install, poetry add, pipenv install
  pkgsniff cargo add <crate...> [flags]   Same for Rust dependencies
  pkgsniff cargo install <crate> [flags]  Check, then build and install a Rust tool
  pkgsniff maven add <group:artifact>     Check, then print the <dependency> to add to pom.xml (--scope test)
  pkgsniff gradle add <group:artifact>    Same for Gradle (--configuration testImplementation)
  pkgsniff gem install <gem...> [flags]   Same for Ruby: gem install, bundle add
  pkgsniff go get <module...> [flags]     Same for Go modules; also go install <pkg>@<version>
  pkgsniff npm check <pkg...>             Check only; nothing is installed (pip check, cargo check, ...)
  pkgsniff install <pkg...>               Package manager detected from the project's files
  pkgsniff check <pkg...>
  pkgsniff npx <pkg> [args]               Check, then run a one-off tool at the version checked
                                          (also bunx, pnpm dlx, yarn dlx, uvx, uv tool install, pipx run|install,
                                          go run <pkg>@<version>)
  pkgsniff npm create <name> [args]       Check the create-<name> package, then run it at the version checked
                                          (also npm init <name>, pnpm create, yarn create, bun create)
  pkgsniff audit [lockfile|folder...]     Look up every locked package in the known-malware database
  pkgsniff checks                         List the checks, which are on, and why
  pkgsniff checks allow npm:<pkg> <id...> Turn checks off for one package (age, popularity, install-scripts,
                                          name-similarity, deprecation); also pypi:, crates:, maven:, rubygems:, go:, github:
                                          --reason <why>, --expires <YYYY-MM-DD|90d>, --version <v>: an accepted risk
  pkgsniff checks enable|disable <id...>  Turn checks on or off for this project (--global: for you)
  pkgsniff checks reset [id...]           Back to the defaults
  pkgsniff checks trust                   Let this project's .pkgsniff.json turn checks off (after you read it)
  pkgsniff init                           Set up AI agents in this project to install through pkgsniff
  pkgsniff mcp                            Run as an MCP server (stdin/stdout) for Cursor, VS Code, Claude and other agents
  pkgsniff mcp check                      Check the MCP servers and hook commands your agents start, here and in your home folder
  pkgsniff ci --base <commit>             For CI: check the dependencies added since <commit>, and audit the lockfiles
                                          (--all: every dependency declared; --no-audit: skip the lockfiles)
  pkgsniff cache clear | dir              Empty the registry cache, or show where it is

  "i" and "add" work as aliases for install (for cargo, add and install do different things).

Options (not forwarded to the package manager)
  --strict     Treat warnings as blocks
  --relaxed    Looser install-script rule: only packages with under 1,000 weekly downloads are
               blocked for running install scripts (other checks are unchanged)
  --json       Print the report as JSON on stdout (the package manager's output goes to stderr)
  --dry-run    Check and show the install command without running it
  --no-cache   Ask the registry instead of using answers saved in the last 24 hours
  --enable <ids>   Turn checks on for this run (comma-separated; "all" for every one)
  --disable <ids>  Turn checks off for this run
  --deep       Check every direct dependency of the packages too
  -h, --help   Show this help
  -v, --version

init options
  --only <list>   Comma-separated: claude (CLAUDE.md), agents (AGENTS.md), cursor (.cursor/rules)
  --agent <list>  Agents to add the hook to, comma-separated: claude (the default), codex, copilot,
                  cursor, gemini, devin, windsurf, cline, opencode, or all
  --no-hook       Don't add any agent's hook
  --local-hook    Put the hook in .claude/settings.local.json (just you) instead of .claude/settings.json
  --dry-run       Show what would change without writing

Checks (run "pkgsniff checks" for the full list)
  On by default: exists on the registry, package age (30+ days), new-version cooldown (72 hours),
  weekly downloads, install-time code, lookalike names, deprecation, known malware (OSV.dev),
  hijacked-release signs (new install script, lost provenance, new publisher, dormant package,
  huge version numbers), dependencies a version adds, private names.
  Off by default: known vulnerabilities, size jumps, all dependencies (--deep), hook rule for updates.
  Settings: .pkgsniff.json in the project, or your user config, e.g.
    {"checks": {"vulnerabilities": true, "popularity": false}, "privateNames": ["@acme/*"],
     "allow": {"npm:left-pad": ["age"]}, "thresholds": {"minPackageAgeDays": 60}}
  Agent mode: when an AI agent runs pkgsniff (Claude Code, Codex, Gemini CLI, Copilot, Cursor, Cline,
  Windsurf, or AI_AGENT is set), and in the hook and the MCP server, warnings block.

Exit codes
  0  allowed (and installed, unless --dry-run or check)
  1  blocked: nothing was installed
  2  usage error
  *  the package manager's own exit code if it fails

Environment
  PKGSNIFF_NPM_REGISTRY   npm registry to check against (default https://registry.npmjs.org)
  PKGSNIFF_PYPI_INDEX     Python index to check against (default https://pypi.org/simple; needs JSON, PEP 691)
  PKGSNIFF_MAVEN_PRIVATE_GROUPS  Java groups from a private repository, not checked (e.g. com.acme,org.acme)
  PKGSNIFF_CACHE_DIR      where to keep the cache (default: your user cache folder)
  PKGSNIFF_ENABLE, PKGSNIFF_DISABLE  checks to turn on or off (comma-separated)
  PKGSNIFF_AGENT          1: agent mode on (warnings block); 0: off, for a person in an agent's terminal
  PKGSNIFF_CONFIG         user config file (default %APPDATA%\\pkgsniff\\config.json or ~/.config/pkgsniff/config.json)
  HTTPS_PROXY, NO_PROXY   send requests through a proxy, except to the hosts listed (Node.js 22.21+ or 24.5+)
  NO_COLOR                 disable colours`;

const OWN_FLAGS: Record<string, 'strict' | 'relaxed' | 'json' | 'dryRun' | 'noCache'> = {
  '--strict': 'strict',
  '--relaxed': 'relaxed',
  '--json': 'json',
  '--dry-run': 'dryRun',
  '--no-cache': 'noCache',
};

const INSTALL_ACTIONS = new Set(['install', 'i', 'add']);

// Each npm-registry client has its own list: a flag that takes a value in one is a switch in
// another (npm -w names a workspace; pnpm -w is --workspace-root), and a switch read as taking
// a value would swallow the package after it, which then goes uninstalled-but-unchecked.
const NPM_VALUE_FLAGS = [
  '--registry', '--prefix', '-C', '--workspace', '-w', '--omit', '--include', '--cache', '--userconfig',
  '--globalconfig', '--install-strategy', '--loglevel', '--otp', '--save-prefix', '--script-shell', '--cpu',
  '--os', '--libc',
];
// pnpm: -w (--workspace-root), --workspace and -r are switches.
const PNPM_VALUE_FLAGS = [
  '--registry', '--filter', '-F', '--dir', '-C', '--reporter', '--loglevel', '--store-dir', '--global-dir',
  '--virtual-store-dir', '--modules-dir', '--lockfile-dir', '--allow-build', '--save-catalog-name',
  '--test-pattern', '--changed-files-ignore-pattern', '--cpu', '--os', '--libc', '--network-concurrency',
  '--child-concurrency', '--resolution-mode',
];
// yarn 1 and yarn 2+: -C (--caret), -E, -T, -W are switches.
const YARN_VALUE_FLAGS = [
  '--registry', '--cwd', '--mode', '--cache-folder', '--modules-folder', '--global-folder', '--link-folder',
  '--network-timeout', '--mutex', '--use-yarnrc', '--otp',
];
const BUN_VALUE_FLAGS = [
  '--registry', '--cwd', '--cache-dir', '-c', '--config', '--backend', '--omit', '--filter', '-F', '--ca',
  '--cafile', '--concurrent-scripts', '--network-concurrency', '--linker',
];
const PIP_VALUE_FLAGS = [
  '-r', '--requirement', '-c', '--constraint', '-e', '--editable', '-i', '--index-url', '--extra-index-url',
  '-t', '--target', '--prefix', '--root', '-f', '--find-links', '--platform', '--python-version',
  '--implementation', '--abi', '--src', '--upgrade-strategy', '--progress-bar', '--log', '--cache-dir',
  '--trusted-host', '--proxy', '--timeout', '--retries', '--exists-action', '--cert', '--client-cert',
  '--no-binary', '--only-binary', '-C', '--config-settings', '--global-option', '--python', '--report',
];
const UV_VALUE_FLAGS = [
  '--group', '--optional', '--extra', '--package', '--index', '--default-index', '-i', '--index-url',
  '--extra-index-url', '-r', '--requirements', '--requirement', '-c', '--constraints', '--constraint',
  '-p', '--python', '--directory', '--project', '--branch', '--tag', '--rev', '-m', '--marker', '-f',
  '--find-links', '--prefix', '--target', '--python-platform', '--python-version', '--config-file',
  '--cache-dir', '--index-strategy', '--keyring-provider', '--resolution', '--prerelease', '--exclude-newer',
  '--link-mode', '-P', '--upgrade-package', '--reinstall-package', '--no-build-package', '--no-binary-package',
  '--color', '--bounds', '--from', '--spec', '--with', '-w', '--with-executables-from', '--with-editable',
  '--with-requirements', '--overrides', '--python-preference', '--torch-backend', '--allow-insecure-host',
  '--fork-strategy', '--refresh-package', '--build-constraints', '--module', '--suffix', '--env-file', '--backend',
];
const POETRY_VALUE_FLAGS = [
  '-G', '--group', '-E', '--extras', '--source', '--python', '--platform', '--markers', '-C', '--directory',
  '-P', '--project',
];
// pipenv's options (argparse): -d (--dev), --system, --deploy, --all, --skip-lock and --ignore-pipfile are switches.
const PIPENV_VALUE_FLAGS = [
  '-e', '--editable', '-r', '--requirements', '--categories', '--extras', '--python', '--pypi-mirror', '-i', '--index',
  '--extra-pip-args', '--resolver', '--config-settings',
];
// cargo add and cargo install, plus cargo's global flags.
const CARGO_VALUE_FLAGS = [
  '-F', '--features', '--rename', '--registry', '-p', '--package', '--manifest-path', '--lockfile-path', '--target',
  '--path', '--git', '--branch', '--tag', '--rev', '--base', '--version', '--vers', '--root', '--index',
  '--target-dir', '--profile', '--bin', '--example', '-j', '--jobs', '--message-format', '--color', '--config',
  '-Z', '-C',
];
// gem install (Ruby's OptionParser; -p and --document take the next word unless it is an option) and bundle add (Thor).
// -C is gem's own, before the command: gem -C dir install x.
const GEM_VALUE_FLAGS = [
  '-v', '--version', '--platform', '-i', '--install-dir', '-n', '--bindir', '--build-root', '-P', '--trust-policy',
  '--without', '-B', '--bulk-threshold', '-s', '--source', '--config-file', '--target-rbconfig', '-g', '--file',
  '-j', '--build-jobs', '--cooldown', '--document', '-p', '--http-proxy', '-C',
];
// go get, go install and go run: Go's flag package reads -flag and --flag alike; the rest are switches.
const GO_VALUE_FLAGS = [
  'C', 'modfile', 'mod', 'tags', 'ldflags', 'gcflags', 'asmflags', 'gccgoflags', 'overlay', 'pkgdir', 'toolexec', 'exec', 'p',
  'pgo', 'o', 'covermode', 'coverpkg', 'buildmode', 'compiler', 'installsuffix', 'debug-actiongraph', 'debug-runtime-trace', 'debug-trace',
].flatMap((f) => [`-${f}`, `--${f}`]);
const BUNDLE_VALUE_FLAGS = [
  '-v', '--version', '-g', '--group', '-r', '--require', '-s', '--source', '--path', '--git', '--github', '--branch', '--ref', '--glob',
  '--cooldown', '--retry', '--gemfile',
];

/** Flags whose value is the next argument, per package manager, so the value isn't mistaken for a package. */
export const VALUE_FLAGS: Record<Client, ReadonlySet<string>> = {
  npm: new Set(NPM_VALUE_FLAGS),
  pnpm: new Set(PNPM_VALUE_FLAGS),
  yarn: new Set(YARN_VALUE_FLAGS),
  bun: new Set(BUN_VALUE_FLAGS),
  pip: new Set(PIP_VALUE_FLAGS),
  uv: new Set(UV_VALUE_FLAGS),
  'uv-pip': new Set(UV_VALUE_FLAGS),
  poetry: new Set(POETRY_VALUE_FLAGS),
  pipenv: new Set(PIPENV_VALUE_FLAGS),
  cargo: new Set(CARGO_VALUE_FLAGS),
  'cargo-install': new Set(CARGO_VALUE_FLAGS),
  maven: new Set(['--scope']),
  gradle: new Set(['--configuration']),
  gem: new Set(GEM_VALUE_FLAGS),
  bundle: new Set(BUNDLE_VALUE_FLAGS),
  go: new Set(GO_VALUE_FLAGS),
  'go-install': new Set(GO_VALUE_FLAGS),
};

/** Flags that point at the registry or index; pkgsniff checks against the same one. */
const REGISTRY_FLAGS: Record<Client, readonly string[]> = {
  npm: ['--registry'],
  pnpm: ['--registry'],
  yarn: ['--registry'],
  bun: ['--registry'],
  pip: ['-i', '--index-url'],
  uv: ['-i', '--index-url', '--default-index'],
  'uv-pip': ['-i', '--index-url', '--default-index'],
  poetry: [],
  pipenv: ['--pypi-mirror'],
  // --registry names a registry from Cargo's config, not a URL; only crates-io is supported (splitArgs).
  cargo: [],
  'cargo-install': [],
  // Maven Central (and Google's repository for its own groups) only.
  maven: [],
  gradle: [],
  // rubygems.org only.
  gem: [],
  bundle: [],
  // proxy.golang.org; the checksum database makes every proxy serve the same code for a public module.
  go: [],
  'go-install': [],
};

/** Flags that change where packages come from or which version is picked, behind pkgsniff's back. */
const REJECTED_FLAGS: Record<Ecosystem, Record<string, string>> = {
  npm: {
    '--tag': 'Put the tag on the package instead, e.g. react@next.',
    '--before': 'Put the version on the package instead, e.g. react@18.2.0.',
    '--userconfig': 'pkgsniff checks one registry; a config file can point the install at another.',
    '--globalconfig': 'pkgsniff checks one registry; a config file can point the install at another.',
    '--script-shell': 'pkgsniff checks the install scripts; --script-shell runs them through another program.',
  },
  pypi: {
    '--pre': 'Put the pre-release on the package instead, e.g. "pkg==2.0rc1".',
    '--prerelease': 'Put the pre-release on the package instead, e.g. "pkg==2.0rc1".',
    '--extra-index-url': 'pkgsniff checks one index; an extra index can serve a different package under the same name.',
    '--index': 'pkgsniff checks one index; an extra index can serve a different package under the same name.',
    '-f': 'pkgsniff checks the index; --find-links can serve a different package under the same name.',
    '--find-links': 'pkgsniff checks the index; --find-links can serve a different package under the same name.',
    '--source': 'pkgsniff checks one index; another source can serve a different package under the same name.',
    '--extra-pip-args': 'pkgsniff checks one index; extra pip arguments can point the install at another one.',
    '--no-binary': 'pkgsniff checks the wheel that would be installed; --no-binary builds from source instead, running the package\'s build code.',
    '--no-binary-package': 'pkgsniff checks the wheel that would be installed; --no-binary-package builds from source instead, running the package\'s build code.',
  },
  crates: {
    '--config': 'pkgsniff checks crates.io; a config override can replace it with another source.',
    '--git': 'pkgsniff checks crates.io crates. For a git dependency, run cargo directly.',
    '--branch': 'pkgsniff checks crates.io crates. For a git dependency, run cargo directly.',
    '--tag': 'pkgsniff checks crates.io crates. For a git dependency, run cargo directly.',
    '--rev': 'pkgsniff checks crates.io crates. For a git dependency, run cargo directly.',
    '--path': 'pkgsniff checks crates.io crates. For a local crate, run cargo directly.',
    '--base': 'pkgsniff checks crates.io crates. For a local crate, run cargo directly.',
    '--index': 'pkgsniff checks crates.io; another index can serve a different crate under the same name.',
  },
  maven: {},
  rubygems: {
    '-s': 'pkgsniff checks rubygems.org; another source can serve a different gem under the same name.',
    '--source': 'pkgsniff checks rubygems.org; another source can serve a different gem under the same name.',
    '--config-file': 'pkgsniff checks rubygems.org; a config file can point the install at another source.',
    '--pre': 'Put the pre-release on the gem instead, e.g. rails:8.2.0.beta1.',
    '--prerelease': 'Put the pre-release on the gem instead, e.g. rails:8.2.0.beta1.',
    '--git': 'pkgsniff checks gems from rubygems.org. For a git dependency, run bundle directly.',
    '--github': 'pkgsniff checks gems from rubygems.org. For a git dependency, run bundle directly.',
    '--branch': 'pkgsniff checks gems from rubygems.org. For a git dependency, run bundle directly.',
    '--ref': 'pkgsniff checks gems from rubygems.org. For a git dependency, run bundle directly.',
    '--path': 'pkgsniff checks gems from rubygems.org. For a local gem, run bundle directly.',
    '--glob': 'pkgsniff checks gems from rubygems.org. For a local gem, run bundle directly.',
  },
  // A module's path names where it comes from; -u is handled in splitArgs.
  go: {},
};

const UV_REJECTED = {
  '--config-file': 'pkgsniff checks one index; a config file can point the install at another.',
  '--allow-insecure-host': 'pkgsniff checks packages from the index over HTTPS; --allow-insecure-host lets it install from an untrusted host.',
};

/** Flags refused for one package manager only, where its meaning differs from the others'. */
const CLIENT_REJECTED_FLAGS: Partial<Record<Client, Record<string, string>>> = {
  // uv's own flags; pip would read --config or --allow as abbreviations of them.
  uv: UV_REJECTED,
  'uv-pip': UV_REJECTED,
  yarn: { '--use-yarnrc': 'pkgsniff checks one registry; a Yarn config file can point the install at another.' },
  bun: {
    '-c': 'pkgsniff checks one registry; a Bun config file can point the install at another.',
    '--config': 'pkgsniff checks one registry; a Bun config file can point the install at another.',
  },
  // pipenv's -i is --index (pip's -i is --index-url, the index pkgsniff checks).
  pipenv: { '-i': 'pkgsniff checks one index; another index can serve a different package under the same name. Use --pypi-mirror for a PyPI mirror.' },
  gem: {
    '-g': 'It installs what a Gemfile lists; name the gems instead, so pkgsniff checks them.',
    '--file': 'It installs what a Gemfile lists; name the gems instead, so pkgsniff checks them.',
    '-l': 'It installs .gem files from this machine, which pkgsniff can\'t check.',
    '--local': 'It installs .gem files from this machine, which pkgsniff can\'t check.',
    '--development': 'It also installs development dependencies, which pkgsniff doesn\'t check.',
    '--development-all': 'It also installs development dependencies, which pkgsniff doesn\'t check.',
    '-C': 'Run the command from that folder instead.',
  },
};

/** A package from a URL or a git repository (or npm's github:, gitlab: and git@ forms): pkgsniff can't check it. */
export const REMOTE_SOURCE = /:\/\/|^(?:git\+|git@|git:|github:|gitlab:|bitbucket:|gist:)/i;

/** The requirements files the hook checks when they change; hook/manifests.ts reads the same names. */
export function isRequirementsFile(file: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(file)) return false; // pip reads "-r https://..." too
  const parts = file.toLowerCase().split(/[\\/]/);
  const base = parts.at(-1) ?? '';
  return /^requirements.*\.(?:txt|in)$/.test(base) || (parts.at(-2) === 'requirements' && /\.(?:txt|in)$/.test(base));
}

/**
 * The Gemfiles the hook checks when they change; hook/manifests.ts reads the same names: Gemfile and its
 * variants (Gemfile.next, gemfiles/rails_7.gemfile), gems.rb, gem.deps.rb and gemspecs, never a lockfile.
 */
export function isGemfile(file: string): boolean {
  const base = file.toLowerCase().split(/[\\/]/).at(-1) ?? '';
  return !base.endsWith('.lock') && /^(?:gemfile(?:\..+)?|gems\.rb|gem\.deps\.rb|.+\.gemfile|.+\.gemspec)$/.test(base);
}

/** pip, uv and pipenv flags that install what a file lists, or an editable project from wherever it points. */
const REQUIREMENT_FLAGS = ['-r', '--requirement', '--requirements'];
const EDITABLE_FLAGS = ['-e', '--editable'];

/** Why a pip, uv or pipenv flag installs packages pkgsniff can't check, if it does. */
function sourceProblem(client: Client, flag: string, value: string): string | undefined {
  if (ecosystemOf(client) !== 'pypi') return undefined;
  if (REQUIREMENT_FLAGS.includes(flag) && !isRequirementsFile(value)) {
    return `${flag} ${value} installs a list of packages pkgsniff hasn't checked (it checks requirements*.txt files when they change)`;
  }
  if (EDITABLE_FLAGS.includes(flag) && REMOTE_SOURCE.test(value)) return `${flag} ${value} installs from a URL or git repository`;
  return undefined;
}

/** The first flag in `args` (a pip, uv or pipenv command line) that installs packages pkgsniff can't check, and why. */
export function sourceFlagProblem(client: Client, args: readonly string[]): string | undefined {
  const valueFlags = VALUE_FLAGS[client];
  for (let j = 0; j < args.length; j++) {
    if (!args[j]!.startsWith('-')) continue;
    const read = readFlag(client, args[j]!, { value: valueFlags, sensitive: [...REQUIREMENT_FLAGS, ...EDITABLE_FLAGS] });
    const value = read.value ?? (valueFlags.has(read.flag) ? args[++j] : undefined);
    const problem = value === undefined ? undefined : sourceProblem(client, read.flag, value);
    if (problem) return problem;
  }
  return undefined;
}

/** Clients whose parsers accept a long option abbreviated (pip's optparse, npm's nopt, pipenv's argparse, gem's OptionParser): --reg means --registry. */
const ABBREVIATING_CLIENTS: ReadonlySet<Client> = new Set(['pip', 'npm', 'pnpm', 'pipenv', 'gem']);

/**
 * The flag a package manager will actually read, so a source-changing flag can't slip past
 * under another spelling: "-ihttps://x" (pip, uv) is -i with a value, "--extra-index" (pip)
 * is --extra-index-url, "--reg" (npm) is --registry.
 */
function readFlag(
  client: Client,
  arg: string,
  known: { value: ReadonlySet<string>; sensitive: readonly string[] },
): { flag: string; value?: string } {
  if (client === 'bundle') {
    // Thor reads "-v8" and "-v8.1" as -v with a number.
    const m = /^(-[a-z])([-+]?(?:\d*\.\d+|\d+))$/i.exec(arg);
    if (m) return { flag: m[1]!, value: m[2]! };
  }
  if ((ecosystemOf(client) === 'pypi' || client === 'gem') && /^-[A-Za-z]./.test(arg)) {
    // A cluster of one-letter switches, possibly ending in one that takes the rest as its value ("-qUihttps://x").
    for (let k = 1; k < arg.length; k++) {
      const flag = `-${arg[k]}`;
      if (known.sensitive.includes(flag) || known.value.has(flag)) {
        const value = arg.slice(k + 1).replace(/^=/, '');
        return value === '' ? { flag } : { flag, value };
      }
      if (!/[A-Za-z]/.test(arg[k]!)) break;
    }
  }
  const eq = arg.indexOf('=');
  let flag = eq === -1 ? arg : arg.slice(0, eq);
  const value = eq === -1 ? undefined : arg.slice(eq + 1);
  if (ABBREVIATING_CLIENTS.has(client) && flag.startsWith('--') && flag.length > 3 && !known.value.has(flag) && !known.sensitive.includes(flag)) {
    flag = known.sensitive.find((s) => s.startsWith('--') && s.startsWith(flag)) ?? flag;
  }
  return value === undefined ? { flag } : { flag, value };
}

/** Clients typed as two words ("uv pip", "cargo install"), never as one. */
const COMPOUND_CLIENTS: ReadonlySet<string> = new Set(['uv-pip', 'cargo-install', 'go-install']);

function parseInit(args: string[], options: Options): ParsedArgs {
  let targets: InitTarget[] = [...INIT_TARGETS];
  let hook: HookPlacement = 'project';
  let agents: HookAgent[] | undefined;
  let noHook = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--no-hook') noHook = true;
    else if (arg === '--local-hook') hook = 'local';
    else if (arg === '--agent' || arg.startsWith('--agent=')) {
      const value = arg === '--agent' ? args[++i] : arg.slice('--agent='.length);
      if (!value) throw new UsageError('--agent needs a list, e.g. --agent codex,cursor');
      const picked = value === 'all' ? [...HOOK_AGENTS] : value.split(',').map((t) => t.trim()).filter(Boolean);
      const unknown = picked.filter((a) => !(HOOK_AGENTS as readonly string[]).includes(a));
      if (unknown.length > 0 || picked.length === 0) {
        throw new UsageError(`Unknown agent "${unknown.join(', ')}". Choose from: ${HOOK_AGENTS.join(', ')}, or all.`);
      }
      agents = picked as HookAgent[];
    } else if (arg === '--only' || arg.startsWith('--only=')) {
      const value = arg === '--only' ? args[++i] : arg.slice('--only='.length);
      if (!value) throw new UsageError('--only needs a list, e.g. --only claude,agents');
      const picked = value.split(',').map((t) => t.trim()).filter(Boolean);
      const unknown = picked.filter((t) => !(INIT_TARGETS as readonly string[]).includes(t));
      if (unknown.length > 0 || picked.length === 0) {
        throw new UsageError(`Unknown init target "${unknown.join(', ')}". Choose from: ${INIT_TARGETS.join(', ')}.`);
      }
      targets = picked as InitTarget[];
    } else throw new UsageError(`Unknown option ${arg} for init.`);
  }
  // Claude Code's hook: unless --agent leaves it out, or (without --agent) --only leaves out CLAUDE.md.
  if (noHook || (agents ? !agents.includes('claude') : !targets.includes('claude'))) hook = 'none';
  const others = noHook ? [] : (agents ?? []).filter((a): a is InitAgent => a !== 'claude');
  return { command: 'init', targets, hook, agents: others, options };
}

export const defaultOptions = (): Options => ({
  strict: false,
  relaxed: false,
  json: false,
  dryRun: false,
  noCache: false,
  enable: [],
  disable: [],
  deep: false,
});

/**
 * Reads one of pkgsniff's own flags at argv[i] into `options`. Returns how many arguments it
 * took (0: not one of them).
 */
export function readOwnFlag(argv: string[], i: number, options: Options): number {
  const arg = argv[i]!;
  const own = OWN_FLAGS[arg];
  if (own) {
    options[own] = true;
    return 1;
  }
  if (arg === '--deep') {
    options.deep = true;
    return 1;
  }
  const m = /^--(enable|disable)(?:=(.*))?$/.exec(arg);
  if (!m) return 0;
  const value = m[2] ?? argv[i + 1];
  if (value === undefined || value === '' || (m[2] === undefined && value.startsWith('-'))) {
    throw new UsageError(`--${m[1]} needs a list of checks, e.g. --${m[1]} vulnerabilities,size-jump`);
  }
  options[m[1] as 'enable' | 'disable'].push(value);
  return m[2] === undefined ? 2 : 1;
}

function parseCi(args: string[], options: Options): ParsedArgs {
  let base: string | undefined;
  let all = false;
  let audit = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const m = /^--base(?:=(.*))?$/.exec(arg);
    if (m) {
      const value = m[1] ?? args[++i];
      if (!value || value.startsWith('-')) throw new UsageError('--base needs a commit, e.g. --base origin/main');
      base = value;
    } else if (arg === '--all') all = true;
    else if (arg === '--no-audit') audit = false;
    else throw new UsageError(`Unknown argument ${arg} for ci. Usage: pkgsniff ci [--base <commit> | --all] [--no-audit]`);
  }
  if (base !== undefined && all) throw new UsageError('Use either --base or --all, not both.');
  if (base === undefined && !all && !audit) throw new UsageError('With --no-audit there is nothing to do: add --base <commit> or --all.');
  return { command: 'ci', base, all, audit, options };
}

/** "npx", "pnpm dlx", "uv tool run", ... at the start of `words`: the tool and how many words name it. */
export function runToolAt(words: string[]): { tool: RunTool; length: number } | undefined {
  const [a, b, c] = words;
  if (a === 'npx') return { tool: 'npx', length: 1 };
  if (a === 'npm' && (b === 'exec' || b === 'x')) return { tool: 'npx', length: 2 };
  if (a === 'bunx') return { tool: 'bunx', length: 1 };
  if (a === 'bun' && b === 'x') return { tool: 'bunx', length: 2 };
  if (a === 'pnpx') return { tool: 'pnpm-dlx', length: 1 };
  if (a === 'pnpm' && b === 'dlx') return { tool: 'pnpm-dlx', length: 2 };
  if (a === 'yarn' && b === 'dlx') return { tool: 'yarn-dlx', length: 2 };
  // "npm create vite" runs the create-vite package, like "npx create-vite".
  if (a === 'npm' && (b === 'create' || b === 'init' || b === 'innit')) return { tool: 'npm-create', length: 2 };
  if (a === 'pnpm' && b === 'create') return { tool: 'pnpm-create', length: 2 };
  if (a === 'yarn' && b === 'create') return { tool: 'yarn-create', length: 2 };
  if (a === 'bun' && (b === 'create' || b === 'c')) return { tool: 'bun-create', length: 2 };
  if (a === 'uvx') return { tool: 'uvx', length: 1 };
  if (a === 'go' && b === 'run') return { tool: 'go-run', length: 2 };
  if (a === 'uv' && b === 'tool' && (c === 'run' || c === 'install')) return { tool: c === 'run' ? 'uvx' : 'uv-tool-install', length: 3 };
  if (a === 'pipx' && (b === 'run' || b === 'install')) return { tool: b === 'run' ? 'pipx-run' : 'pipx-install', length: 2 };
  return undefined;
}

function parseChecksCommand(rest: string[], options: Options): ParsedArgs {
  let global = false;
  const words: string[] = [];
  const risk: { reason?: string; expires?: string; versions?: string[] } = {};
  for (let k = 0; k < rest.length; k++) {
    const arg = rest[k]!;
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (flag === '--reason' || flag === '--expires' || flag === '--version') {
      const value = inline ?? rest[++k];
      if (value === undefined || value.trim() === '' || (inline === undefined && value.startsWith('-'))) throw new UsageError(`${flag} needs a value, e.g. ${flag} ${flag === '--reason' ? '"reviewed by security"' : flag === '--expires' ? '90d' : '1.3.0'}.`);
      if (flag === '--reason') risk.reason = value.trim();
      else if (flag === '--expires') risk.expires = value.trim();
      else risk.versions = [...(risk.versions ?? []), ...value.split(',').map((v) => v.trim()).filter(Boolean)];
    } else if (arg === '--global' || arg === '-g') global = true;
    else if (arg.startsWith('-')) throw new UsageError(`Unknown option ${arg} for checks.`);
    else words.push(arg);
  }
  const action = words[0] ?? 'list';
  if (action !== 'list' && action !== 'enable' && action !== 'disable' && action !== 'reset' && action !== 'trust' && action !== 'allow') {
    throw new UsageError(
      `Unknown checks command "${action}". Use: pkgsniff checks [list | enable <id...> | disable <id...> | reset [id...] | trust | allow <ecosystem:package> <id...>]`,
    );
  }
  if (action === 'allow') {
    if (words.length < 3) throw new UsageError('Name the package and the checks to turn off for it, e.g. pkgsniff checks allow npm:left-pad age');
    return { command: 'checks', action, package: words[1], ids: words.slice(2), global, options, ...risk };
  }
  if (Object.keys(risk).length > 0) throw new UsageError('--reason, --expires and --version go with pkgsniff checks allow.');
  const ids = words.slice(1);
  if ((action === 'enable' || action === 'disable') && ids.length === 0) {
    throw new UsageError(`Name the checks to ${action}, e.g. pkgsniff checks ${action} vulnerabilities. Run "pkgsniff checks" to see them.`);
  }
  if (action === 'list' && ids.length > 0) throw new UsageError('Usage: pkgsniff checks');
  if (action === 'trust' && (ids.length > 0 || global)) throw new UsageError('Usage: pkgsniff checks trust (in the project folder)');
  return { command: 'checks', action, ids, global, options };
}

export function parseArgs(argv: string[]): ParsedArgs {
  const options = defaultOptions();
  // pkgsniff's own flags can go anywhere, except after the package of a one-off tool: from
  // there on everything belongs to the tool ("pkgsniff npx eslint --json" is eslint's --json).
  const positional: string[] = [];
  let i = 0;
  while (i < argv.length && positional.length === 0) {
    const took = readOwnFlag(argv, i, options);
    if (took === 0) positional.push(argv[i++]!);
    else i += took;
  }
  const runTool = runToolAt([...positional, ...argv.slice(i, i + 2)]);
  if (runTool) {
    // pkgsniff's flags may also come between the tool and its package ("pkgsniff npx --dry-run cowsay").
    // uv has its own --no-cache, which is left to uv.
    const toolArgs: string[] = [];
    let k = i + runTool.length - 1;
    for (; k < argv.length && argv[k]!.startsWith('-'); ) {
      const uvOwn = argv[k] === '--no-cache' && (runTool.tool === 'uvx' || runTool.tool === 'uv-tool-install');
      const took = uvOwn ? 0 : readOwnFlag(argv, k, options);
      if (took === 0) toolArgs.push(argv[k++]!);
      else k += took;
    }
    if (options.strict && options.relaxed) throw new UsageError('Use either --strict or --relaxed, not both.');
    return { command: 'run', tool: runTool.tool, args: [...toolArgs, ...argv.slice(k)], options };
  }
  const rest: string[] = [...positional];
  while (i < argv.length) {
    const took = readOwnFlag(argv, i, options);
    if (took === 0) rest.push(argv[i++]!);
    else i += took;
  }
  if (options.strict && options.relaxed) throw new UsageError('Use either --strict or --relaxed, not both.');

  const first = rest[0];
  if (first === undefined || first === '-h' || first === '--help' || first === 'help') return { command: 'help' };
  if (first === '-v' || first === '--version' || first === 'version') return { command: 'version' };
  if (first === 'init') return parseInit(rest.slice(1), options);
  if (first === 'cache') {
    const action = rest[1];
    if ((action !== 'clear' && action !== 'dir') || rest.length > 2) {
      throw new UsageError('Usage: pkgsniff cache clear | pkgsniff cache dir');
    }
    return { command: 'cache', action };
  }
  if (first === 'checks') return parseChecksCommand(rest.slice(1), options);
  if (first === 'audit') {
    const unknown = rest.slice(1).find((a) => a.startsWith('-'));
    if (unknown) throw new UsageError(`Unknown option ${unknown} for audit.`);
    return { command: 'audit', paths: rest.slice(1), options };
  }
  if (first === 'ci') return parseCi(rest.slice(1), options);
  if (first === 'mcp') {
    if (rest[1] === 'check' && rest.length === 2) return { command: 'mcp-check', options };
    if (rest.length > 1) throw new UsageError('Usage: pkgsniff mcp (an MCP server on stdin and stdout), or pkgsniff mcp check.');
    return { command: 'mcp' };
  }
  // Run by the entry point (cli.ts), which checks the agent's name.
  if (first === 'hook') {
    if (rest[1] === undefined) throw new UsageError('Usage: pkgsniff hook <agent> (reads the hook event on stdin).');
    return { command: 'hook', agent: rest[1] };
  }

  let client: Client | undefined;
  let at = 0;
  if (first === 'uv' && rest[1] === 'pip') {
    client = 'uv-pip';
    at = 2;
  } else if (isClient(first) && !COMPOUND_CLIENTS.has(first)) {
    client = first;
    at = 1;
  } else if (first === 'mvn') {
    client = 'maven';
    at = 1;
  }
  const action = rest[at];
  // cargo add adds a dependency; cargo install builds and installs a tool. So do go get and go install.
  if (client === 'cargo' && (action === 'install' || action === 'i')) client = 'cargo-install';
  if (client === 'go' && action !== undefined) {
    if (action === 'install') client = 'go-install';
    else if (action !== 'get' && action !== 'check') throw new UsageError(`Unknown command "${action}". pkgsniff handles go get, go install, go run and go check.`);
  }
  if (action === undefined) {
    const name = client ? CLIENTS[client].display : 'npm';
    throw new UsageError(`Missing command, e.g. "pkgsniff ${name} ${client ? CLIENTS[client].addVerb : 'install'} <package>".`);
  }
  const command = action === 'check' ? 'check' : INSTALL_ACTIONS.has(action) || (client === 'go' && action === 'get') ? 'install' : undefined;
  if (command === undefined) {
    throw new UsageError(`Unknown command "${action}". pkgsniff handles install, check, audit, checks and init.`);
  }
  const args = rest.slice(at + 1);
  if (command === 'check' && !args.some((a) => !a.startsWith('-'))) {
    throw new UsageError('Name at least one package to check.');
  }
  return { command, client, args, add: action === 'add', options };
}

export interface SplitArgs {
  specs: string[];
  /** Flags forwarded to the package manager unchanged. */
  passthrough: string[];
  registry?: string;
}

/** Separates packages from package-manager flags, using that package manager's flags. */
export function splitArgs(command: 'install' | 'check', client: Client, args: string[]): SplitArgs {
  const valueFlags = VALUE_FLAGS[client];
  const registryFlags = REGISTRY_FLAGS[client];
  const crates = ecosystemOf(client) === 'crates';
  const gems = ecosystemOf(client) === 'rubygems';
  const rejectedFlags = { ...REJECTED_FLAGS[ecosystemOf(client)], ...CLIENT_REJECTED_FLAGS[client] };
  const specs: string[] = [];
  const passthrough: string[] = [];
  let registry: string | undefined;
  let crateVersion: string | undefined;
  for (let j = 0; j < args.length; j++) {
    const arg = args[j]!;
    if (!arg.startsWith('-')) {
      specs.push(arg);
      continue;
    }
    if (gems && arg === '--') {
      // gem install pg -- --with-pg-config=/usr/bin/pg_config: the rest are build options, never gems.
      if (command === 'install') passthrough.push(...args.slice(j));
      break;
    }
    const read = readFlag(client, arg, {
      value: valueFlags,
      sensitive: [...Object.keys(rejectedFlags), ...registryFlags, ...REQUIREMENT_FLAGS, ...EDITABLE_FLAGS],
    });
    const flag = read.flag;
    if (ecosystemOf(client) === 'go' && (flag === '-u' || flag === '--u')) {
      throw new UsageError(`${flag} also moves the module's dependencies to newer versions pkgsniff hasn't checked. Name each module to update instead.`);
    }
    const rejected = rejectedFlags[flag];
    if (rejected) {
      const written = arg.startsWith('--') ? arg.split('=')[0]! : arg;
      throw new UsageError(`${written === flag ? flag : `${written} (${flag})`} is not supported. ${rejected}`);
    }
    // pnpm takes any setting as --config.<key>=<value>, including the registry and scoped registries.
    if (client === 'pnpm' && /^--config\./i.test(flag)) {
      throw new UsageError(`${flag} is not supported. pkgsniff checks one registry; a config override can replace it with another.`);
    }
    if (ecosystemOf(client) === 'npm' && /^--@[^=]*:registry$/i.test(flag)) {
      throw new UsageError(`${flag} is not supported. pkgsniff checks one registry; a scoped registry can serve a different package under the same name.`);
    }
    // cargo install's and gem's --version is folded into the spec, so it isn't forwarded.
    const versionFlag =
      (client === 'cargo-install' && (flag === '--version' || flag === '--vers')) || (gems && (flag === '-v' || flag === '--version'));
    if (command === 'check' && !registryFlags.includes(flag) && !versionFlag) {
      throw new UsageError(`Unknown option ${flag} for check.`);
    }

    let value = read.value;
    const forward = command === 'install' && !versionFlag;
    if (forward) passthrough.push(arg);
    // gem install -Nv 13.0: the switches before -v still apply.
    else if (versionFlag && command === 'install' && /^-[A-Za-z]+v/.test(arg) && arg.indexOf('v') > 1) passthrough.push(arg.slice(0, arg.indexOf('v')));
    if (value === undefined && valueFlags.has(flag)) {
      value = args[++j];
      if (value === undefined) throw new UsageError(`${flag} needs a value.`);
      if (forward) passthrough.push(value);
    }
    if (registryFlags.includes(flag)) registry = value;
    // gem adds up repeated requirements (-v '< 8' -v '>= 7.1'); cargo and Thor keep the last.
    if (versionFlag) crateVersion = client === 'gem' && crateVersion !== undefined ? `${crateVersion}, ${value}` : value;
    const problem = value === undefined ? undefined : sourceProblem(client, flag, value);
    if (problem) throw new UsageError(`${problem}. Name the packages instead, so pkgsniff checks them.`);
    if (crates && flag === '--registry' && value !== 'crates-io') {
      throw new UsageError(
        `--registry ${value} is not supported. pkgsniff checks crates.io; another registry can serve a different crate under the same name.`,
      );
    }
  }
  // "cargo install ripgrep --version 14.1.0" means ripgrep@14.1.0, "gem install rails -v 8.1.4" rails:8.1.4.
  if (crateVersion !== undefined) {
    const [sep, example] = gems ? [':', 'rails:8.1.4'] : ['@', 'ripgrep@14.1.0'];
    if (specs.length !== 1 || specs[0]!.includes(sep)) {
      throw new UsageError(`--version works with exactly one ${gems ? 'gem' : 'crate'}. Put the version on it instead, e.g. ${example}.`);
    }
    specs[0] = `${specs[0]}${sep}${crateVersion}`;
  }
  if (command === 'check' && specs.length === 0) throw new UsageError('Name at least one package to check.');
  return { specs, passthrough, registry };
}

/**
 * Whether an argument to a package-manager command changes the registry, index, config file or
 * install source. Reads abbreviations and short-flag clusters the same way splitArgs does.
 */
export function isLooseningPackageManagerFlag(client: Client, arg: string): boolean {
  if (!arg.startsWith('-') || arg === '-') return false;
  if ((client === 'pnpm' || client === 'bun') && /^--config\./i.test(arg)) return true;
  if (ecosystemOf(client) === 'npm' && /^--@[^=]*:registry(?:=|$)/i.test(arg)) return true;
  const rejected = { ...REJECTED_FLAGS[ecosystemOf(client)], ...CLIENT_REJECTED_FLAGS[client] };
  const sensitive = [...new Set([...Object.keys(rejected), ...REGISTRY_FLAGS[client]])];
  const read = readFlag(client, arg, { value: VALUE_FLAGS[client], sensitive });
  return sensitive.includes(read.flag);
}
