import { HELP, parseArgs, splitArgs, type ParsedArgs } from './args.js';
import { defaultCacheDir, FileCache } from './cache.js';
import { DEFAULT_POLICY } from './checks.js';
import { detectProjects } from './detect.js';
import { checkPackages } from './guard.js';
import { httpGet } from './http.js';
import type { ChangeAction } from './init/init.js';
import { formatCommand, runCommand } from './install.js';
import { renderReport, toJson } from './report.js';
import { CLIENTS, ecosystemOf, UsageError, type Client, type Command, type Ecosystem, type EcosystemAdapter, type LookupContext } from './types.js';
import { VERSION } from './version.js';

const REQUEST_TIMEOUT_MS = 10_000;
const REGISTRY_ENV: Partial<Record<Ecosystem, string>> = { npm: 'PKGSNIFF_NPM_REGISTRY', pypi: 'PKGSNIFF_PYPI_INDEX' };

const out = (text: string) => process.stdout.write(`${text}\n`);
const err = (text: string) => process.stderr.write(`${text}\n`);
const usage = (client: Client) =>
  `pkgsniff ${CLIENTS[client].display} ${CLIENTS[client].addVerb} ${CLIENTS[client].ecosystem === 'maven' ? '<groupId:artifactId>' : '<package>'}`;

/** "cargo add a@=1, then cargo add --quiet a@1". */
const describe = (cmds: Command[]): string => cmds.map(formatCommand).join(', then ');

/** Loads only the adapter the command needs: each pulls in its own parsers and libraries. */
async function adapterFor(client: Client, cwd: string, passthrough: string[]): Promise<EcosystemAdapter> {
  const ecosystem = ecosystemOf(client);
  if (ecosystem === 'npm') return (await import('./adapters/npm.js')).npmAdapter;
  if (ecosystem === 'maven') return (await import('./adapters/maven.js')).createMavenAdapter(cwd);
  if (ecosystem === 'crates') {
    const { installedRust, projectRustVersion } = await import('./rust.js');
    const { createCratesAdapter } = await import('./adapters/crates.js');
    const mode = client === 'cargo-install' ? 'install' : 'add';
    // Like Cargo: versions are picked for the project's rust-version (cargo add), else the installed rustc.
    const ignore = passthrough.includes('--ignore-rust-version');
    const declared = mode === 'add' && !ignore ? projectRustVersion(cwd) : undefined;
    let rust: Promise<string | undefined> | undefined;
    const rustVersion = (ctx: LookupContext) =>
      (rust ??= ignore ? Promise.resolve(undefined) : declared ? Promise.resolve(declared) : installedRust(ctx.cache, ctx.now));
    return createCratesAdapter({ mode, rustVersion });
  }
  // Python starts while the adapter loads.
  const { findPython, pythonVersion } = await import('./python.js');
  const python = findPython(cwd);
  const version = pythonVersion(python);
  const { createPypiAdapter } = await import('./adapters/pypi.js');
  return createPypiAdapter({ python, pythonVersion: version, platform: process.platform, arch: process.arch });
}

/** The package manager to use: named on the command line, or the project's only one. */
function chooseClient(named: Client | undefined, cwd: string): Client {
  if (named) return named;
  const projects = detectProjects(cwd);
  if (projects.length === 0) {
    throw new UsageError(
      'Could not tell which package manager this project uses (no package.json, pyproject.toml, requirements.txt, ' +
        `Cargo.toml, pom.xml or build.gradle found). Name it instead: ${usage('npm')}, ${usage('pip')}, ${usage('cargo')} or ${usage('maven')}`,
    );
  }
  if (projects.length > 1) {
    // Never guess between ecosystems from the package name: the same name can exist on both.
    throw new UsageError(
      `This project uses both ${projects.map((p) => CLIENTS[p.client].display).join(' and ')}. ` +
        `Name the package manager: ${projects.map((p) => usage(p.client)).join(' or ')}`,
    );
  }
  return projects[0]!.client;
}

async function runInit(parsed: Extract<ParsedArgs, { command: 'init' }>): Promise<number> {
  const { applyInit, onPath, planInit } = await import('./init/init.js');
  const cwd = process.cwd();
  const projects = detectProjects(cwd);
  const clients: Client[] = projects.length > 0 ? projects.map((p) => p.client) : ['npm', 'pip'];
  const changes = planInit(cwd, { targets: parsed.targets, hook: parsed.hook, clients });
  const dry = parsed.options.dryRun;
  if (!dry) applyInit(cwd, changes);

  const label: Record<ChangeAction, string> = dry
    ? { create: 'would create', update: 'would update', unchanged: 'unchanged', skip: 'skipped' }
    : { create: 'created', update: 'updated', unchanged: 'unchanged', skip: 'skipped' };
  const width = Math.max(...changes.map((c) => c.file.length));
  const found = projects.map((p) => CLIENTS[p.client].display).join(' + ');
  out(`pkgsniff init: ${projects.length > 0 ? `${found} project` : 'no project files found, rules cover npm and pip'}\n`);
  for (const c of changes) {
    out(`  ${label[c.action].padEnd(12)} ${c.note ? `${c.file.padEnd(width)}   ${c.note}` : c.file}`);
  }
  out('');
  if (dry) out('Dry run: nothing was written.');
  else out(`Agents in this project should now add packages with: ${clients.map(usage).join(' or ')}`);
  if (!dry && changes.some((c) => c.file.startsWith('.claude/settings') && (c.action === 'create' || c.action === 'update'))) {
    out('Start a new Claude Code session so it loads the hook.');
  }
  if (!onPath('pkgsniff')) {
    err(
      '\nWarning: "pkgsniff" is not on your PATH, so agents and the hook can\'t call it yet. ' +
        'Install it with "npm install -g pkgsniff" (or run "npm link" in a clone of the pkgsniff repository).',
    );
  }
  return changes.some((c) => c.action === 'skip') ? 1 : 0;
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  switch (parsed.command) {
    case 'help':
      out(HELP);
      return 0;
    case 'version':
      out(VERSION);
      return 0;
    case 'hook':
      throw new UsageError('pkgsniff hook is handled by the entry point.');
    case 'init':
      return runInit(parsed);
    case 'cache': {
      const cache = new FileCache(defaultCacheDir());
      if (parsed.action === 'dir') out(cache.dir);
      else out(`pkgsniff: removed ${cache.clear()} cached entries from ${cache.dir}`);
      return 0;
    }
  }

  const { options } = parsed;
  const cwd = process.cwd();
  const client = chooseClient(parsed.client, cwd);
  const ecosystem = ecosystemOf(client);
  const { specs, passthrough, registry } = splitArgs(parsed.command, client, parsed.args);
  const adapter = await adapterFor(client, cwd, passthrough);
  const requests = specs.map((spec) => adapter.parseSpec(spec));
  // With --json, stdout carries only the JSON report.
  const say = options.json ? err : out;

  if (requests.length === 0) {
    // "add" always names packages; with none found, a flag took the package as its value, and
    // running the command as-is would install it unchecked.
    if (parsed.add) {
      if (parsed.args.length === 0) throw new UsageError('Name at least one package to add.');
      throw new UsageError(
        `No package found in "${parsed.args.join(' ')}". If a flag before the package takes no value, put the package first.`,
      );
    }
    // A plain install restores what the project already lists.
    const cmds = adapter.installCommands([], passthrough, client);
    say(
      `pkgsniff: no packages named, so running "${describe(cmds)}" as-is. ` +
        'Dependencies the project already lists are not re-checked.',
    );
    if (options.dryRun) {
      say(`Would run: ${describe(cmds)}`);
      return 0;
    }
    return runCommands(cmds, options.json);
  }

  const now = new Date();
  const result = await checkPackages(adapter, requests, {
    now,
    policy: { ...DEFAULT_POLICY, strict: options.strict, relaxed: options.relaxed },
    fetch: httpGet,
    registry: registry ?? (REGISTRY_ENV[ecosystem] ? process.env[REGISTRY_ENV[ecosystem]] : undefined),
    timeoutMs: REQUEST_TIMEOUT_MS,
    cache: options.noCache ? undefined : new FileCache(defaultCacheDir()),
  });

  if (options.json) {
    out(JSON.stringify(toJson(result), null, 2));
  } else {
    const color = process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
    out(renderReport(result, { color, now, mode: parsed.command }));
  }

  if (result.verdict === 'block') return 1;
  if (parsed.command === 'check') return 0;

  const items = result.reports.map((r) => ({ request: r.request, spec: r.installSpec! }));
  if (adapter.instructions) {
    // Maven and Gradle: nothing to run; say what to put in the build file.
    say(`
${adapter.instructions(items, passthrough, client)}`);
    return 0;
  }
  const cmds = adapter.installCommands(items, passthrough, client);
  if (options.dryRun) {
    say(`Would run: ${describe(cmds)}`);
    return 0;
  }
  say(`Running: ${describe(cmds)}\n`);
  return runCommands(cmds, options.json);
}

/** Runs the commands in order, stopping at the first that fails. */
async function runCommands(cmds: Command[], json: boolean): Promise<number> {
  for (const cmd of cmds) {
    const code = await runCommand(cmd, { stdoutToStderr: json });
    if (code !== 0) return code;
  }
  return 0;
}
