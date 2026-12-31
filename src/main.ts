import { HELP, parseArgs, splitArgs, type ParsedArgs } from './args.js';
import { defaultCacheDir, FileCache } from './cache.js';
import { detectProjects } from './detect.js';
import { checkPackages } from './guard.js';
import type { ChangeAction } from './init/init.js';
import { formatCommand, runCommand } from './install.js';
import { renderReport, toJson } from './report.js';
import { allowNote, untrustedNote } from './config.js';
import { adapterFor, agentOf, configFor, lookupContext, policyFor } from './setup.js';
import { CLIENTS, ecosystemOf, UsageError, type Client, type Command } from './types.js';
import { VERSION } from './version.js';

const out = (text: string) => process.stdout.write(`${text}\n`);
const err = (text: string) => process.stderr.write(`${text}\n`);

function configWithNote(cwd: string, options: Parameters<typeof configFor>[1]): ReturnType<typeof configFor> {
  const config = configFor(cwd, options);
  for (const note of [untrustedNote(config.untrusted, config.ignored), allowNote(config.notApplied)]) if (note) err(note);
  return config;
}
const usage = (client: Client) =>
  `pkgsniff ${CLIENTS[client].display} ${CLIENTS[client].addVerb} ${CLIENTS[client].ecosystem === 'maven' ? '<groupId:artifactId>' : '<package>'}`;

/** "cargo add a@=1, then cargo add --quiet a@1". */
const describe = (cmds: Command[]): string => cmds.map(formatCommand).join(', then ');

const useColor = () => process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== 'dumb';

/** The package manager to use: named on the command line, or the project's only one. */
function chooseClient(named: Client | undefined, cwd: string): Client {
  if (named) return named;
  const projects = detectProjects(cwd);
  if (projects.length === 0) {
    throw new UsageError(
      'Could not tell which package manager this project uses (no package.json, pyproject.toml, requirements.txt, ' +
        `Cargo.toml, Gemfile, go.mod, pom.xml or build.gradle found). Name it instead: ${usage('npm')}, ${usage('pip')}, ${usage('cargo')}, ${usage('gem')}, ${usage('go')} or ${usage('maven')}`,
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
  let manifestEdits = true;
  try {
    manifestEdits = configFor(cwd, parsed.options).checks.has('hook-manifest-edits');
  } catch {
    // a broken config file is reported by the commands that use it
  }
  const changes = planInit(cwd, { targets: parsed.targets, hook: parsed.hook, agents: parsed.agents, clients, manifestEdits });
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
  if (!dry && changes.some((c) => !/\.mdc?$/.test(c.file) && (c.action === 'create' || c.action === 'update'))) {
    out('Start a new agent session so it loads the hook.');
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
    case 'checks':
      return (await import('./checks-command.js')).runChecksCommand(parsed, process.cwd(), { out, color: useColor() });
    case 'audit':
      return (await import('./audit/audit.js')).runAudit(parsed, process.cwd(), { out, err, color: useColor() });
    case 'run':
      return runTool(parsed);
    case 'ci':
      return (await import('./ci.js')).runCi(parsed, process.cwd(), { out, err, color: useColor() });
    case 'mcp-check':
      return (await import('./mcp-check.js')).runMcpCheck(process.cwd(), { out, err, color: useColor() });
    case 'mcp': {
      const [{ createServer }, { serveStdio }] = await Promise.all([import('./mcp/tools.js'), import('./mcp/server.js')]);
      if (process.stdin.isTTY) {
        err('pkgsniff mcp: an MCP server on stdin and stdout. Add it to your MCP client instead of running it here: https://github.com/Djain912/pkgsniff#mcp-server');
      }
      await serveStdio(createServer());
      return 0;
    }
  }

  const { options } = parsed;
  const cwd = process.cwd();
  const client = chooseClient(parsed.client, cwd);
  const ecosystem = ecosystemOf(client);
  const { specs, passthrough, registry } = splitArgs(parsed.command, client, parsed.args);
  const config = configWithNote(cwd, options);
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

  const ctx = lookupContext(ecosystem, policyFor({ ...options, agent: agentOf() }, config), { cwd, registry, noCache: options.noCache });
  const result = await checkPackages(adapter, requests, ctx);

  if (options.json) {
    out(JSON.stringify(toJson(result), null, 2));
  } else {
    out(renderReport(result, { color: useColor(), now: ctx.now, mode: parsed.command }));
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

/** pkgsniff npx / uvx / pipx ...: check the tool's package, then run it at the version checked. */
async function runTool(parsed: Extract<ParsedArgs, { command: 'run' }>): Promise<number> {
  const { options } = parsed;
  const cwd = process.cwd();
  const { planRun } = await import('./run-tools.js');
  const plan = planRun(parsed.tool, parsed.args, cwd);
  const say = options.json ? err : out;
  if (plan.local) {
    say(`pkgsniff: running the project's own ${plan.local.bin}; it was checked when it was installed.`);
    if (options.dryRun) {
      say(`Would run: ${formatCommand(plan.local.command)}`);
      return 0;
    }
    return runCommands([plan.local.command], options.json);
  }
  const config = configWithNote(cwd, options);
  const adapter = await adapterFor(plan.client, cwd);
  const requests = plan.specs.map((spec) => adapter.parseSpec(spec));
  const ctx = lookupContext(adapter.ecosystem, policyFor({ ...options, agent: agentOf() }, config), { cwd, noCache: options.noCache });
  const result = await checkPackages(adapter, requests, ctx);
  if (options.json) out(JSON.stringify(toJson(result), null, 2));
  else out(renderReport(result, { color: useColor(), now: ctx.now, mode: 'install' }));
  if (result.verdict === 'block') return 1;
  const cmd = plan.build(result.reports.map((r) => r.installSpec!));
  if (cmd.note) say(`pkgsniff: ${cmd.note}`);
  if (options.dryRun) {
    say(`Would run: ${formatCommand(cmd)}`);
    return 0;
  }
  say(`Running: ${formatCommand(cmd)}\n`);
  return runCommands([cmd], options.json);
}

/** Runs the commands in order, stopping at the first that fails. */
async function runCommands(cmds: Command[], json: boolean): Promise<number> {
  for (const cmd of cmds) {
    const code = await runCommand(cmd, { stdoutToStderr: json });
    if (code !== 0) return code;
  }
  return 0;
}
