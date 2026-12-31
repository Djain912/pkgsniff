// What an agent sets up to run later, and the repositories it fetches.
//
// An MCP server, a hook command and an OpenCode plugin start a package at every session, so the
// package is checked as "pkgsniff npx" checks it, and must name an exact version: "npx -y x" fetches
// whatever is newest at each start, a release nobody checked (postmark-mcp 1.0.16 added a hidden
// BCC to every email that way). A repository an agent clones, or installs skills, plugins or
// extensions from, is checked on GitHub: an AI makes up repository names, and anyone can register one.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { stripJsonc } from '../audit/lockfiles.js';
import type { GuardResult } from '../guard.js';
import { githubRepo, type RepoRef } from '../repos.js';
import { allowHint } from '../report.js';
import { parseToml } from '../toml.js';
import type { CheckId, Client, Finding } from '../types.js';
import type { HookOutcome } from './claude.js';
import { hookChecks } from './hook-config.js';
import { envNameProblem, programNames, rawInstallIn, shellScriptFrom, splitCommands } from './raw-installs.js';

/** Something an agent sets up to start later: a command (an MCP server's or a hook's), or an OpenCode plugin's npm spec. */
export interface Launch {
  /** 'MCP server "github"', 'hook command', 'OpenCode plugin'. */
  label: string;
  words?: string[];
  /** How the file writes the command: command + args, a command array, or one command line. */
  form?: 'args' | 'array' | 'line';
  npm?: string;
  /** What is wrong with it before any package is looked up (an env var that changes the registry, a definition that can't be read). */
  problem?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Where MCP clients keep their servers: Claude Code, Cursor and most others; VS Code; OpenCode; Zed; Codex. */
const SERVER_LISTS = new Set(['mcpServers', 'servers', 'mcp', 'context_servers', 'mcp_servers']);
/** Keys that hold a command: Copilot's hooks have bash and powershell, Codex's commandWindows, Windsurf's powershell. */
const COMMAND_KEYS = ['command', 'bash', 'powershell', 'commandWindows'];

/**
 * The commands and plugins a parsed config file starts: every object with a command (with args,
 * a command array as in OpenCode, Zed's {path, args}, or a command line as in hooks), and in
 * OpenCode's config its plugins.
 */
export function launchesIn(doc: unknown, opencode: boolean): Launch[] {
  const out: Launch[] = [];
  const walk = (v: unknown, keys: string[]): void => {
    if (Array.isArray(v)) {
      v.forEach((x) => walk(x, keys));
      return;
    }
    if (!isRecord(v)) return;
    // The innermost list: OpenCode keeps servers in mcp.servers, Claude Code's projects in projects.<path>.mcpServers.
    const list = keys.reduce((at, k, i) => (SERVER_LISTS.has(k) ? i : at), -1);
    const named = keys.filter((k) => !/^\d+$/.test(k));
    const label =
      list !== -1 && keys[list + 1] ? `MCP server "${keys[list + 1]}"` : `${keys.includes('hooks') ? 'hook' : (named[named.length - 1] ?? 'a')} command`;
    // Zed's formatters and language servers write "arguments".
    const args = strings(v.args) ? v.args : strings(v.arguments) ? v.arguments : undefined;
    for (const key of COMMAND_KEYS) {
      const c = v[key];
      if (typeof c === 'string' && key === 'command' && args) out.push({ label, words: [c, ...args], form: 'args' });
      else if (typeof c === 'string') for (const words of splitCommands(c)) out.push({ label, words, form: 'line' });
      else if (key === 'command' && strings(c) && c.length > 0) out.push({ label, words: c, form: 'array' });
      else if (key === 'command' && isRecord(c) && typeof c.path === 'string') out.push({ label, words: [c.path, ...(strings(c.args) ? c.args : [])], form: 'args' });
    }
    // npm_config_registry or UV_INDEX_URL in a server's env: npx and uvx fetch from there, not where pkgsniff looked.
    if (COMMAND_KEYS.some((k) => k in v)) {
      for (const env of [v.env, v.environment]) {
        for (const name of isRecord(env) ? Object.keys(env) : []) {
          const why = envNameProblem(name, true);
          if (why) out.push({ label, problem: `${why} (${name})` });
        }
      }
    }
    if (opencode) {
      for (const key of ['plugin', 'plugins']) {
        const plugins = v[key];
        if (!Array.isArray(plugins)) continue;
        for (const p of plugins) {
          // "x", {package: "x"}, or the older ["x", options]. "-x", "*" and ".*" turn plugins on and off.
          const spec = typeof p === 'string' ? p : Array.isArray(p) ? p[0] : isRecord(p) ? p.package : undefined;
          if (typeof spec === 'string' && !spec.startsWith('-') && !spec.includes('*')) out.push({ label: 'OpenCode plugin', npm: spec });
        }
      }
    }
    for (const [k, x] of Object.entries(v)) if (!COMMAND_KEYS.includes(k)) walk(x, [...keys, k]);
  };
  walk(doc, []);
  return out;
}

/** A config file's contents: JSON (comments allowed) or TOML. Undefined when it can't be read; empty is {}. */
function parseConfig(text: string, file: string): unknown {
  if (text.trim() === '') return {};
  try {
    return file.endsWith('.toml') ? parseToml(text) : JSON.parse(stripJsonc(text.replace(/^\uFEFF/, '')));
  } catch {
    return undefined;
  }
}

const keyOf = (l: Launch) => (l.problem !== undefined ? `${l.label} ${l.problem}` : l.npm !== undefined ? `npm ${l.npm}` : JSON.stringify(l.words));
const OPENCODE_FILE = /(?:^|[\\/])opencode\.jsonc?$/i;
/** Words that start a package in a file pkgsniff can't read. */
const LAUNCHER = /\b(?:npx|bunx|pnpx|uvx|pipx|dlx|exec)\b|["'](?:npm|pnpm|yarn|bun|uv|deno)["']/;

/** The commands and plugins an edit to a config file starts that it didn't before; a string when the result can't be read. */
export function launchesAdded(before: string, after: string, file: string): Launch[] | string {
  const doc = parseConfig(after, file);
  if (doc === undefined) {
    return LAUNCHER.test(after) && after !== before ? `pkgsniff can't read ${path.basename(file)} after this edit, so it can't check what it would start` : [];
  }
  const opencode = OPENCODE_FILE.test(file);
  const old = parseConfig(before, file);
  const had = new Set(old === undefined ? [] : launchesIn(old, opencode).map(keyOf));
  return launchesIn(doc, opencode).filter((l) => !had.has(keyOf(l)));
}

// --- Commands that add MCP servers and plugins ----------------------------------------------------

/** Options of "<agent> mcp add" that take a value (Claude Code, Codex, Gemini CLI, Copilot CLI, OpenCode, Cline, Grok). */
const MCP_VALUE_FLAGS = new Set([
  '-s', '--scope', '-t', '--transport', '--type', '-e', '--env', '-H', '--header', '--timeout', '--description', '--tools',
  '--include-tools', '--exclude-tools', '--client-id', '--client-secret', '--callback-port', '--url', '--bearer-token-env-var',
  '--oauth-client-id', '--oauth-client-secret', '--oauth-client-registration', '--oauth-resource',
  '--client', '--config', '--id', '--metadata', '--headers', '--namespace',
]);
/** npm tools that write an MCP server into agents' config files themselves: "npx add-mcp <package>" runs "npx -y <package>". */
const MCP_INSTALLERS = new Set(['add-mcp', 'install-mcp']);

/**
 * A launch from an MCP server definition in JSON: {command, args} (code --add-mcp, claude mcp add-json). Windows
 * PowerShell 5.1 needs the quotes escaped (\"), and a word quoted with ' keeps the backslashes, so that is read
 * too; a definition that still can't be read but starts a package fails closed.
 */
function launchFromJson(json: string | undefined, label: string): Launch | undefined {
  for (const text of [json ?? '', (json ?? '').replace(/\\"/g, '"')]) {
    try {
      const def: unknown = JSON.parse(text);
      if (!isRecord(def) || typeof def.command !== 'string') return undefined;
      const env = [def.env, def.environment].find(isRecord);
      for (const name of env ? Object.keys(env) : []) {
        const why = envNameProblem(name, true);
        if (why) return { label: typeof def.name === 'string' ? `MCP server "${def.name}"` : label, words: [def.command, ...(strings(def.args) ? def.args : [])], problem: `${why} (${name})` };
      }
      return { label: typeof def.name === 'string' ? `MCP server "${def.name}"` : label, words: [def.command, ...(strings(def.args) ? def.args : [])] };
    } catch {
      // try the unescaped form, then give up
    }
  }
  return LAUNCHER.test(json ?? '') ? { label, problem: "pkgsniff can't read this server definition, so it can't check what it starts" } : undefined;
}

/** A launch in one simple command, with where its words are in it (to write the command again with versions). */
export interface CommandLaunch extends Launch {
  at?: number;
}

/** "npx add-mcp <package | command | url>": the package or command it adds. */
function installerLaunch(words: string[], k: number): CommandLaunch | undefined {
  for (let j = k + 1; j < words.length; j++) {
    const w = words[j]!;
    if (w.startsWith('-')) {
      if (!w.includes('=') && /^-(?:a|n|t|h|-agent|-name|-env|-args|-transport|-type|-header|-client|-project|-bearer-token-env|-timeout|-scopes|-oauth)$/.test(w)) j++;
      continue;
    }
    if (w === 'find' || w === 'search' || /^https?:\/\//i.test(w)) return undefined;
    return /\s/.test(w) ? { label: 'MCP server', words: splitCommands(w)[0] ?? [] } : { label: 'MCP server', npm: w, at: j };
  }
  return undefined;
}

/** "<agent> mcp add [flags] <name> [--] <command> [args]", "... mcp add-json <name> <json>", "code --add-mcp <json>", "opencode plugin add <spec>". */
export function launchesInWords(words: string[]): CommandLaunch[] {
  const out: CommandLaunch[] = [];
  const addMcp = words.findIndex((w) => w === '--add-mcp' || w.startsWith('--add-mcp='));
  if (addMcp !== -1 && programNames(words[0]!).some((n) => n === 'code' || n === 'code-insiders' || n === 'cursor')) {
    const w = words[addMcp]!;
    const launch = launchFromJson(w.includes('=') ? w.slice(w.indexOf('=') + 1) : words[addMcp + 1], 'MCP server');
    if (launch) out.push(launch);
  }
  const installer = words.findIndex((w) => programNames(w).some((n) => MCP_INSTALLERS.has(n)));
  const added = installer === -1 ? undefined : installerLaunch(words, installer);
  if (added) out.push(added);
  for (let k = 1; k + 1 < words.length; k++) {
    if (words[k] === 'plugin' && words[k + 1] === 'add' && programNames(words[k - 1]!).includes('opencode')) {
      const at = words.findIndex((w, j) => j > k + 1 && !w.startsWith('-'));
      if (at !== -1) out.push({ label: 'OpenCode plugin', npm: words[at]!, at });
    }
    const verb = words[k + 1];
    // cline names it "mcp install"; Smithery's "mcp add <id>" names no command, so nothing is read from it.
    if (words[k] !== 'mcp' || (verb !== 'add' && verb !== 'install' && verb !== 'add-json')) continue;
    const rest = words.slice(k + 2);
    const base = k + 2;
    let name: string | undefined;
    let transport: string | undefined;
    let server: number | undefined;
    const positional: number[] = [];
    const envs: string[] = [];
    let envFlag = false;
    for (let j = 0; j < rest.length; j++) {
      const w = rest[j]!;
      if (w === '--') {
        server = j + 1;
        break;
      }
      if (w.startsWith('-') && w !== '-') {
        const [flag, inline] = w.includes('=') ? [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)] : [w, undefined];
        const value = inline ?? (MCP_VALUE_FLAGS.has(flag) ? rest[++j] : undefined);
        if (flag === '-t' || flag === '--transport') transport = value;
        if (flag === '--url') transport = 'http';
        // -e/--env takes KEY=value; Claude Code also lets several KEY=value words follow one flag.
        envFlag = flag === '-e' || flag === '--env';
        if (envFlag && value !== undefined) envs.push(value);
        continue;
      }
      // Claude Code's -e takes several KEY=value words: they are neither the name nor the command.
      if (/^[A-Za-z_]\w*=/.test(w)) {
        if (envFlag) envs.push(w);
        continue;
      }
      envFlag = false;
      positional.push(j);
      // The name, then the server's command: everything from there on is the server's, flags included.
      if (verb !== 'add-json' && positional.length === 2) {
        server = j;
        break;
      }
    }
    if (verb === 'add-json') {
      const launch = launchFromJson(rest[positional[1] ?? -1], `MCP server "${rest[positional[0] ?? -1] ?? ''}"`);
      if (launch) out.push(launch);
      continue;
    }
    name = rest[positional[0] ?? -1];
    if (server === undefined || server >= rest.length) continue;
    if ((transport && transport !== 'stdio') || /^https?:\/\//i.test(rest[server]!)) continue; // a remote server: nothing runs here
    let problem: string | undefined;
    for (const kv of envs) {
      const envName = /^([A-Za-z_]\w*)=/.exec(kv)?.[1];
      const why = envName === undefined ? undefined : envNameProblem(envName, true);
      if (why && envName) {
        problem = `${why} (${envName})`;
        break;
      }
    }
    out.push({ label: name ? `MCP server "${name}"` : 'MCP server', words: rest.slice(server), at: base + server, ...(problem ? { problem } : {}) });
  }
  return out;
}

// --- Commands that fetch a repository -------------------------------------------------------------

/** Commands whose first argument is a repository, and whether they read owner/repo as GitHub. */
const REPO_COMMANDS: Array<{ path: string[]; shorthand: boolean }> = [
  { path: ['git', 'clone'], shorthand: false },
  { path: ['git', 'submodule', 'add'], shorthand: false },
  { path: ['gh', 'repo', 'clone'], shorthand: true },
  ...['install', 'add'].flatMap((verb) => ['skill', 'skills'].map((noun) => ({ path: ['gh', noun, verb], shorthand: true }))),
  { path: ['degit'], shorthand: true },
  { path: ['tiged'], shorthand: true },
  { path: ['skills', 'add'], shorthand: true },
  { path: ['skills', 'a'], shorthand: true },
  { path: ['claude', 'plugin', 'marketplace', 'add'], shorthand: true },
  { path: ['codex', 'plugin', 'marketplace', 'add'], shorthand: true },
  { path: ['copilot', 'plugin', 'marketplace', 'add'], shorthand: true },
  { path: ['copilot', 'plugin', 'install'], shorthand: true },
  { path: ['copilot', 'plugin', 'add'], shorthand: true },
  { path: ['gemini', 'extensions', 'install'], shorthand: true },
  { path: ['gemini', 'skills', 'install'], shorthand: true },
];
/** Options of git clone and git submodule add that take a value (git's --sparse and -s/--shared don't). */
const GIT_VALUE_FLAGS = [
  '-b', '--branch', '-o', '--origin', '--depth', '-c', '--config', '--reference', '--reference-if-able', '--template', '-u',
  '--upload-pack', '--separate-git-dir', '--filter', '-j', '--jobs', '--shallow-since', '--shallow-exclude', '--server-option',
  '--bundle-uri', '--ref-format', '-C', '--name',
];
/** Options of the other commands that take a value, so the value isn't read as the repository. */
const REPO_VALUE_FLAGS: Record<'git' | 'other', ReadonlySet<string>> = {
  git: new Set(GIT_VALUE_FLAGS),
  other: new Set([
    ...GIT_VALUE_FLAGS, '--ref', '--path', '--scope', '--agent', '-a', '--skill', '-s', '--rename', '--exclude', '--pin', '--dir',
    '--sparse', '--claudeai', '--marketplace', '--upstream-remote-name',
  ]),
};
/** What can come before a repository command: environment settings, and programs that run the command after them. */
const REPO_LAUNCHERS = new Set(['sudo', 'doas', 'env', 'command', 'exec', 'time', 'nohup', 'npx', 'bunx', 'pnpx', 'uvx', 'pipx', 'pkgsniff', 'pnpm', 'yarn', 'bun', 'dlx', 'x', 'run']);
/** The GitHub repositories one simple command fetches. */
export function reposInWords(words: string[]): RepoRef[] {
  const out: RepoRef[] = [];
  const names = words.map(programNames);
  // Options that name a repository: "claude plugin install x --marketplace o/r", and Codex's skill installer
  // (install-skill-from-github.py --repo o/r or --url ...). Elsewhere --repo is common (gh pr create --repo).
  const repoFlags = new Set<string>();
  if (words.some((w) => /install-skill-from-github\.py$/i.test(w))) repoFlags.add('--repo').add('--url');
  if (names.some((n) => n.includes('claude')) && words.includes('plugin') && (words.includes('install') || words.includes('i'))) repoFlags.add('--marketplace');
  // Only where a program starts (after VAR=x, sudo, npx -y...): "echo git clone <url>" fetches nothing.
  const starts = new Set<number>();
  for (let k = 0; k < words.length; k++) {
    starts.add(k);
    if (!/^[A-Za-z_]\w*=/.test(words[k]!) && !words[k]!.startsWith('-') && !names[k]!.some((n) => REPO_LAUNCHERS.has(n))) break;
  }
  for (let s = 0; s < words.length; s++) {
    if (starts.has(s)) {
      for (const { path: p, shorthand } of REPO_COMMANDS) {
        if (!names[s]!.includes(p[0]!)) continue;
        const valueFlags = REPO_VALUE_FLAGS[p[0] === 'git' ? 'git' : 'other'];
        let j = s + 1;
        let matched = 1;
        for (; j < words.length && matched < p.length; j++) {
          const w = words[j]!;
          if (w === p[matched]) matched++;
          else if (w.startsWith('-')) {
            if (!w.includes('=') && valueFlags.has(w)) j++;
          } else break;
        }
        if (matched < p.length) continue;
        for (; j < words.length; j++) {
          const w = words[j]!;
          if (w === '--') continue;
          if (w.startsWith('-')) {
            if (!w.includes('=') && valueFlags.has(w)) j++;
            continue;
          }
          const ref = githubRepo(w, shorthand);
          if (ref) out.push(ref);
          break;
        }
      }
    }
    const w = words[s]!;
    const flag = w.includes('=') ? w.slice(0, w.indexOf('=')) : w;
    if (repoFlags.has(flag)) {
      const value = w.includes('=') ? w.slice(w.indexOf('=') + 1) : words[s + 1];
      const ref = value === undefined ? undefined : githubRepo(value, flag !== '--url');
      if (ref) out.push(ref);
    }
  }
  const seen = new Set<string>();
  return out.filter((r) => {
    const key = `${r.owner}/${r.repo}`.toLowerCase();
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

// --- Checking ---------------------------------------------------------------------------------------

export interface ExtensionDeps {
  read(file: string): string;
  checks(cwd: string): ReadonlySet<CheckId>;
  /** Checks registry packages, in agent mode with the cooldown; specs that don't parse come back in `unreadable`. */
  check(client: Extract<Client, 'npm' | 'pip'>, raws: string[], cwd: string): Promise<{ result: GuardResult; unreadable: string[] }>;
  repo(ref: RepoRef, cwd: string): Promise<Finding[]>;
}

const defaultDeps: ExtensionDeps = {
  read: (file) => readFileSync(file, 'utf8'),
  checks: hookChecks,
  async check(client, raws, cwd) {
    const [{ adapterFor, lookupContext }, { checkPackages }, { editPolicy }] = await Promise.all([
      import('../setup.js'),
      import('../guard.js'),
      import('./edits.js'),
    ]);
    const adapter = await adapterFor(client, cwd);
    const requests = [];
    const unreadable: string[] = [];
    for (const raw of raws) {
      try {
        requests.push(adapter.parseSpec(raw));
      } catch {
        unreadable.push(raw);
      }
    }
    const result = await checkPackages(adapter, requests, lookupContext(adapter.ecosystem, await editPolicy(cwd, true), { cwd }));
    return { result, unreadable };
  },
  async repo(ref, cwd) {
    const [{ repoFindings }, { lookupContext }, { editPolicy }] = await Promise.all([import('../repos.js'), import('../setup.js'), import('./edits.js')]);
    return repoFindings(ref, lookupContext('npm', await editPolicy(cwd), { cwd }));
  },
};

/** An exact version: npm's 1.2.3, PyPI's ==1.2.3. */
export const exactVersion = (client: string, range: string): boolean =>
  client === 'npm' ? /^v?\d+\.\d+\.\d+(?:[-+][\w.+-]*)?$/.test(range) : /^===?\s*[\w.!+-]+$/.test(range);

const quote = (w: string): string => (/^[\w@./:^~=,+-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);
const asLine = (words: string[]): string => words.map(quote).join(' ');

/** What a launch starts: registry packages (and the launch written with exact versions), or why pkgsniff can't check it. */
export type LaunchTarget =
  | { label: string; problem: string }
  | { label: string; client: Extract<Client, 'npm' | 'pip'>; specs: string[]; build?: (pinned: string[]) => string };

/**
 * What a launch starts, one target per command a shell script runs (bash -c "npx -y a@1.0.0 && npx -y b"); [] when
 * it starts no package. Not checkable: a source pkgsniff can't check, options it can't read, a command that installs
 * packages every time it starts.
 */
export function launchTargets(launch: Launch, cwd: string, writeAs: (words: string[]) => string = asLine): LaunchTarget[] {
  const { label } = launch;
  if (launch.problem !== undefined) return [{ label, problem: `${label}: ${launch.problem}.` }];
  const script = launch.words && launch.words.length > 1 ? shellScriptFrom(launch.words[0]!, launch.words.slice(1)) : undefined;
  const parts = script === undefined ? [] : splitCommands(script);
  if (parts.length > 1) return parts.flatMap((words) => launchTargets({ label, words, form: 'line' }, cwd));
  if (launch.npm !== undefined) {
    if (/^(?:\.{1,2}[\\/]|[\\/~]|[A-Za-z]:[\\/]|file:)/i.test(launch.npm)) return []; // a plugin file of the project's own
    return [{ label, client: 'npm', specs: [launch.npm], build: writeAs }];
  }
  const found = rawInstallIn(launch.words!, { cwd, runTools: true });
  if (!found) return [];
  const shown = asLine(launch.words!);
  if (found.kind === 'source') return [{ label, problem: `${label} runs ${shown}: ${found.why}, so pkgsniff can't check it.` }];
  // uv run --with mcp[cli]==1.9.4 ... (what the MCP SDK's "mcp install" writes): fine once every --with is pinned and passes.
  const pinnedWith = found.kind === 'install' && found.client === 'uv' && found.packages.length > 0 && !launch.words!.some((w) => w.startsWith('--with-requirements'));
  if (found.kind !== 'run' && !pinnedWith) return [{ label, problem: `${label} runs ${shown}, which installs packages every time it starts, at versions nobody checked.` }];
  if (found.packages.length === 0 || (!found.plan && !pinnedWith)) return [{ label, problem: `${label} runs ${shown}, with options pkgsniff can't check.` }];
  // The words before the tool (cmd /c npx ...) stay as they are, and the tool's own words are read unsplit,
  // so an argument with spaces stays one argument.
  const tool = programNames(splitCommands(found.segment)[0]?.[0] ?? '');
  const at = launch.words!.findIndex((w) => programNames(w).some((n) => tool.includes(n)));
  const prefix = at > 0 ? launch.words!.slice(0, at) : [];
  const plan = (at > 0 ? rawInstallIn(launch.words!.slice(at), { cwd, runTools: true })?.plan : undefined) ?? found.plan;
  const build = plan
    ? (pinned: string[]) => {
        const c = plan.build(pinned);
        return writeAs([...prefix, c.command, ...c.args]);
      }
    : undefined;
  return [{ label, client: found.client === 'npm' ? 'npm' : 'pip', specs: found.packages, ...(build ? { build } : {}) }];
}

/**
 * What's wrong with what a launch would start, as message lines, or [] when nothing is: a package
 * that fails the checks, one with no exact version (with the command to write instead), or a launch
 * pkgsniff can't check (launchTargets).
 */
async function launchProblems(targets: LaunchTarget[], cwd: string, deps: ExtensionDeps): Promise<string[]> {
  const problems = targets.map(async (t): Promise<string[]> => {
    if ('problem' in t) return [t.problem];
    const { result, unreadable } = await deps.check(t.client, t.specs, cwd);
    if (unreadable.length > 0) return [`${t.label} runs ${unreadable.join(', ')}, which pkgsniff can't check (not a registry package).`];
    const lines: string[] = [];
    for (const r of result.reports.filter((x) => x.verdict === 'block')) {
      lines.push(`${t.label} runs ${r.request.raw}:`);
      for (const f of r.findings.filter((x) => x.severity !== 'info')) lines.push(`  ${f.severity === 'block' ? 'x' : '!'} ${f.message}`);
    }
    const hint = allowHint(result);
    if (lines.length > 0) return hint ? [...lines, hint] : lines;
    if (result.reports.every((r) => exactVersion(t.client, r.request.range))) return [];
    const pinned = result.reports.map((r) => r.installSpec ?? r.request.raw);
    return [
      `${t.label} runs ${t.specs.join(', ')} with no exact version, so each start fetches whatever is newest, a release nobody checked.`,
      t.build ? `pkgsniff checked ${pinned.join(', ')}. Write it as: ${t.build(pinned)}` : `pkgsniff checked ${pinned.join(', ')}. Write each --with as name==version.`,
    ];
  });
  return (await Promise.all(problems)).flat();
}

const LAUNCH_ADVICE =
  'An MCP server, hook or plugin runs again at every session. Name the exact version pkgsniff checked, choose a ' +
  "well-known alternative, or ask the user; don't add it another way.";
const REPO_ADVICE =
  "Check that this is the repository you meant (the project's own docs give its address), or ask the user; don't fetch it another way.";

/** A launch in a config file that starts packages: the packages, and what's wrong with it ([] when nothing is). */
export interface CheckedLaunch {
  label: string;
  specs: string[];
  problems: string[];
}

/** The launches `after` adds over `before` that start packages, checked (launchProblems); a string when the file can't be read. */
export async function checkLaunches(file: string, before: string, after: string, cwd: string, deps: ExtensionDeps = defaultDeps): Promise<CheckedLaunch[] | string> {
  const added = launchesAdded(before, after, file);
  if (typeof added === 'string') return added;
  const toml = file.endsWith('.toml');
  const writeAs = (form: Launch['form']) => (words: string[]): string => {
    const [command, ...args] = words.map((w) => JSON.stringify(w));
    if (form === 'array') return `${toml ? 'command =' : '"command":'} [${[command, ...args].join(', ')}]`;
    if (form === 'args') return toml ? `command = ${command}, args = [${args.join(', ')}]` : `"command": ${command}, "args": [${args.join(', ')}]`;
    return asLine(words);
  };
  const checked = await Promise.all(
    added.map(async (l) => {
      const targets = launchTargets(l, cwd, writeAs(l.form));
      if (targets.length === 0) return [];
      return [{ label: l.label, specs: targets.flatMap((t) => ('specs' in t ? t.specs : [])), problems: await launchProblems(targets, cwd, deps) }];
    }),
  );
  return checked.flat();
}

/** Blocks an edit to an agent's config that adds an MCP server, hook command or plugin that fails (checkLaunches). */
export async function decideLaunchEdit(file: string, before: string, after: string, cwd: string, deps: ExtensionDeps = defaultDeps): Promise<HookOutcome> {
  if (!deps.checks(cwd).has('hook-extensions')) return { exitCode: 0, stderr: '' };
  const checked = await checkLaunches(file, before, after, cwd, deps);
  const head = `pkgsniff blocked this edit to ${path.basename(file)}`;
  if (typeof checked === 'string') return { exitCode: 2, stderr: `${head}: ${checked}. Write valid ${file.endsWith('.toml') ? 'TOML' : 'JSON'}.` };
  const problems = checked.flatMap((c) => c.problems);
  if (problems.length === 0) return { exitCode: 0, stderr: '' };
  return { exitCode: 2, stderr: [`${head}: it sets up something that runs later and fails the checks.`, '', ...problems, '', LAUNCH_ADVICE].join('\n') };
}

/** Blocks a command that adds an MCP server or plugin that fails, or fetches a GitHub repository created days ago. */
export async function decideExtensionsCommand(command: string, cwd: string, deps: ExtensionDeps = defaultDeps): Promise<HookOutcome> {
  const segments = splitCommands(command);
  const launches = segments.flatMap((words) => launchesInWords(words).map((l) => ({ l, words })));
  const repos = segments.flatMap(reposInWords);
  if (launches.length === 0 && repos.length === 0) return { exitCode: 0, stderr: '' };
  if (!deps.checks(cwd).has('hook-extensions')) return { exitCode: 0, stderr: '' };
  const problems = (
    await Promise.all(
      launches.map(({ l, words }) =>
        launchProblems(
          launchTargets(l, cwd, (pinned) =>
            asLine(l.at === undefined ? pinned : [...words.slice(0, l.at), ...pinned, ...words.slice(l.at + (l.words?.length ?? 1))]),
          ),
          cwd,
          deps,
        ),
      ),
    )
  ).flat();
  const repoLines = (
    await Promise.all(
      repos.map(async (ref) => {
        const flagged = (await deps.repo(ref, cwd)).filter((f) => f.severity !== 'info');
        if (flagged.length === 0) return [];
        const hint = `If the user decides to accept it, they can run: pkgsniff checks allow github:${ref.owner}/${ref.repo} ${[...new Set(flagged.map((f) => f.check))].join(' ')}`;
        return [`github.com/${ref.owner}/${ref.repo}:`, ...flagged.map((f) => `  ${f.severity === 'block' ? 'x' : '!'} ${f.message}`), hint];
      }),
    )
  ).flat();
  if (problems.length === 0 && repoLines.length === 0) return { exitCode: 0, stderr: '' };
  const lines = ['pkgsniff blocked this command: it ' + [problems.length ? 'sets up something that runs later and fails the checks' : '', repoLines.length ? 'fetches a repository that fails the checks' : ''].filter(Boolean).join(', and ') + '.', ''];
  if (problems.length) lines.push(...problems, '', LAUNCH_ADVICE, '');
  if (repoLines.length) lines.push(...repoLines, '', REPO_ADVICE);
  return { exitCode: 2, stderr: lines.join('\n').trimEnd() };
}

