// The tools "pkgsniff mcp" offers. Each one runs the same code as the matching command, with
// the settings of the project it checks (.pkgsniff.json, the user config). There is no option
// to turn checks off, but the tools are advice: the agent hooks are what enforce.

import { statSync } from 'node:fs';
import path from 'node:path';
import { defaultOptions } from '../args.js';
import type { AuditJson } from '../audit/audit.js';
import { UsageError, type Client, type Ecosystem } from '../types.js';
import { McpServer, type Tool, type ToolResult } from './server.js';

const CLIENT_FOR: Record<Ecosystem, Client> = { npm: 'npm', pypi: 'pip', crates: 'cargo', maven: 'maven', rubygems: 'gem', go: 'go' };
const ECOSYSTEMS = Object.keys(CLIENT_FOR) as Ecosystem[];
const MAX_PACKAGES = 100;

export const INSTRUCTIONS =
  'pkgsniff checks packages before they are installed: AI agents often ask for packages that do not exist, and ' +
  'attackers register those names. Before you add a dependency (with a package manager or by editing package.json, ' +
  'pyproject.toml, requirements files, Cargo.toml, the Gemfile, go.mod, pom.xml or build.gradle) or run a package with npx, uvx or pipx, ' +
  'call check_packages. If a package is blocked, do not install it another way: pick a well-known alternative you are ' +
  'sure exists, or ask the user. Install exactly the version pkgsniff checked.';

const PROJECT_DIR = {
  type: 'string',
  description: "The project folder: its .pkgsniff.json settings and private package names apply. Default: the folder the server was started in.",
};

/** The project folder named in the arguments, or the server's own. */
function projectDir(args: Record<string, unknown>): string {
  const dir = args.projectDir;
  if (dir === undefined) return process.cwd();
  if (typeof dir !== 'string' || dir.trim() === '') throw new UsageError('projectDir must be the path of a folder.');
  const full = path.resolve(dir);
  if (!statSync(full, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`projectDir "${dir}" is not a folder.`);
  return full;
}

function stringList(value: unknown, name: string, required: boolean): string[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.trim() === '')) {
    throw new UsageError(`${name} must be a list of strings${required ? ', with at least one' : ''}.`);
  }
  if (required && value.length === 0) throw new UsageError(`${name} must name at least one package.`);
  return (value as string[]).map((v) => v.trim());
}

const checkPackagesTool: Tool = {
  name: 'check_packages',
  title: 'Check packages before installing them',
  description:
    'Check packages before you install, add or run them: npm (also for pnpm, yarn and bun), PyPI (pip, uv, poetry), ' +
    'crates.io (cargo), Maven Central (Maven, Gradle), rubygems.org (gem, bundle) and Go modules (go get, go install, go run). For each package pkgsniff looks up whether it exists (agents ' +
    'often make up names), how old it is, its downloads, code that runs at install time, names that imitate a popular ' +
    'package, known malware on OSV.dev and signs of a hijacked release. Returns pass or block for each package (warnings block: an agent is choosing) and ' +
    'the exact version it checked. Nothing is installed. Call it before adding any dependency.',
  inputSchema: {
    type: 'object',
    properties: {
      ecosystem: {
        type: 'string',
        enum: ECOSYSTEMS,
        description: 'npm (npm, pnpm, yarn, bun), pypi (pip, uv, poetry, pipenv), crates (cargo), maven (Maven, Gradle), rubygems (gem, bundle) or go (Go modules).',
      },
      packages: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_PACKAGES,
        description:
          'Packages as you would install them, with an optional version: "zod", "zod@^3", "@scope/name@1.2.3", ' +
          '"requests==2.32.3", "serde@1", "com.google.guava:guava:33.0.0-jre", "rails:8.1.4", "github.com/google/uuid@v1.6.0".',
      },
      projectDir: PROJECT_DIR,
    },
    required: ['ecosystem', 'packages'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
  async run(args) {
    const ecosystem = args.ecosystem;
    if (typeof ecosystem !== 'string' || !(ECOSYSTEMS as string[]).includes(ecosystem)) {
      throw new UsageError(`ecosystem must be one of: ${ECOSYSTEMS.join(', ')}.`);
    }
    const specs = stringList(args.packages, 'packages', true);
    if (specs.length > MAX_PACKAGES) throw new UsageError(`Check at most ${MAX_PACKAGES} packages at once.`);
    const cwd = projectDir(args);
    const [{ adapterFor, configFor, lookupContext, policyFor }, { checkPackages }, { renderReport, toJson }] = await Promise.all([
      import('../setup.js'),
      import('../guard.js'),
      import('../report.js'),
    ]);
    const config = configFor(cwd, { enable: [], disable: [], deep: false });
    const adapter = await adapterFor(CLIENT_FOR[ecosystem as Ecosystem], cwd);
    const requests = specs.map((spec) => {
      try {
        return adapter.parseSpec(spec);
      } catch (e) {
        throw new UsageError(`"${spec}": ${e instanceof Error ? e.message : String(e)}`);
      }
    });
    const ctx = lookupContext(adapter.ecosystem, policyFor({ strict: false, relaxed: false, agent: 'the AI agent' }, config), { cwd });
    const result = await checkPackages(adapter, requests, ctx);
    const { allowNote, untrustedNote } = await import('../config.js');
    const notes = [untrustedNote(config.untrusted, config.ignored), allowNote(config.notApplied)].filter((n): n is string => n !== undefined);
    const lines = [renderReport(result, { color: false, now: ctx.now, mode: 'check' }), ...notes];
    const allowed = result.reports.filter((r) => r.verdict !== 'block' && r.installSpec);
    if (result.verdict !== 'block' && allowed.length > 0) {
      lines.push(`Install exactly the version${allowed.length === 1 ? '' : 's'} checked: ${allowed.map((r) => r.installSpec).join(' ')}`);
    }
    return { text: lines.join('\n'), structured: toJson(result) };
  },
};

const auditTool: Tool = {
  name: 'audit_lockfiles',
  title: 'Audit lockfiles for known malware',
  description:
    'Look up every package pinned in the project\'s lockfiles (package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml, ' +
    'yarn.lock, bun.lock, poetry.lock, uv.lock, Pipfile.lock, pinned requirements.txt, Cargo.lock, Gemfile.lock) in OSV.dev\'s database of known ' +
    'malware, and known vulnerabilities when that check is on. One request per 1,000 packages. Use it on a project you ' +
    'just cloned, or after its dependencies change.',
  inputSchema: {
    type: 'object',
    properties: {
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Lockfiles, or folders to look in. Default: the lockfiles in projectDir.',
      },
      projectDir: PROJECT_DIR,
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
  async run(args) {
    const cwd = projectDir(args);
    const paths = stringList(args.paths, 'paths', false);
    const { runAudit } = await import('../audit/audit.js');
    let json = '';
    const errors: string[] = [];
    await runAudit({ command: 'audit', paths, options: { ...defaultOptions(), json: true } }, cwd, {
      out: (t) => (json += t),
      err: (t) => errors.push(t),
      color: false,
    });
    if (json === '') return { text: errors.join('\n') || 'pkgsniff audit: no answer from OSV.dev.', isError: true };
    const data = JSON.parse(json) as AuditJson;
    return { text: auditText(data), structured: data as unknown as Record<string, unknown> };
  },
};

function auditText(a: AuditJson): string {
  const lines = [`pkgsniff audit: ${a.packages} locked packages checked (${a.files.map((f) => `${f.file}: ${f.packages}`).join(', ')})`];
  if (a.privateSkipped > 0) lines.push(`${a.privateSkipped} private packages skipped (not sent to OSV.dev)`);
  if (a.sourceSkipped > 0) {
    lines.push(`${a.sourceSkipped} packages from non-public or unrecorded sources skipped (not sent to OSV.dev)`);
  }
  lines.push('');
  for (const f of a.findings) {
    if (f.malware.length > 0) lines.push(`BLOCK  ${f.name}@${f.version} (${f.ecosystem}, ${f.file}): reported as malware: ${f.malware.join(', ')}`);
    if (f.vulnerabilities.length > 0) lines.push(`WARN   ${f.name}@${f.version} (${f.ecosystem}): known vulnerabilities: ${f.vulnerabilities.join(', ')}`);
  }
  const malware = a.findings.filter((f) => f.malware.length > 0).length;
  if (malware > 0) {
    lines.push(
      '',
      `${malware} package${malware === 1 ? ' is' : 's are'} known malware. Tell the user: remove ${malware === 1 ? 'it' : 'them'} and check the ` +
        'machine, because malware runs when it is installed.',
    );
  } else {
    lines.push(`No known malware in ${a.packages} packages.`);
  }
  if (!a.checks.vulnerabilities) lines.push('Known vulnerabilities were not looked up (the vulnerabilities check is off).');
  return lines.join('\n');
}

const listChecksTool: Tool = {
  name: 'list_checks',
  title: 'List pkgsniff checks',
  description: "List pkgsniff's checks, which ones are on for this project, and where each setting comes from.",
  inputSchema: { type: 'object', properties: { projectDir: PROJECT_DIR }, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args): Promise<ToolResult> {
    const cwd = projectDir(args);
    const { runChecksCommand } = await import('../checks-command.js');
    let text = '';
    let json = '';
    const parsed = { command: 'checks' as const, action: 'list' as const, ids: [], global: false };
    runChecksCommand({ ...parsed, options: defaultOptions() }, cwd, { out: (t) => (text += t), color: false });
    runChecksCommand({ ...parsed, options: { ...defaultOptions(), json: true } }, cwd, { out: (t) => (json += t), color: false });
    return { text, structured: JSON.parse(json) as Record<string, unknown> };
  },
};

export const TOOLS: readonly Tool[] = [checkPackagesTool, auditTool, listChecksTool];

export const createServer = (): McpServer => new McpServer(TOOLS, INSTRUCTIONS);
