// "pkgsniff ci": for pull requests and CI. The dependencies a change adds to package.json,
// pyproject.toml, requirements files, Pipfile, Cargo.toml, pom.xml, build.gradle(.kts) or a
// Gradle version catalog are checked, and every public-registry package the lockfiles pin is
// looked up in OSV.dev's database of known malware. In GitHub Actions, problems are also
// marked on the lines that added them and written to the job summary.

import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Options, ParsedArgs } from './args.js';
import type { AuditJson } from './audit/audit.js';
import { PROJECT_CONFIG, type ConfigInputs } from './config.js';
import { addedArtifacts, buildFileKind } from './hook/build-files.js';
import { privateGroups } from './hook/edits.js';
import { addedDependencies, manifestKind } from './hook/manifests.js';
import { UsageError, type Client, type Ecosystem, type Finding, type PackageReport, type PackageRequest, type Policy, type Verdict } from './types.js';

/** A dependency the change adds, and where. */
export interface AddedDependency {
  /** Relative to the folder pkgsniff runs in, with forward slashes. */
  file: string;
  line: number;
  ecosystem: Ecosystem;
  name: string;
  /** What is checked: a spec pkgsniff's parser accepts ("zod@^4", "requests>=2", "com.acme:lib:1.0"). */
  raw: string;
  /** Maven: the version as written, '' when it is managed elsewhere. */
  range?: string;
}

/** One dependency's result: a report, or why it wasn't checked. */
export interface Checked {
  report?: PackageReport;
  skipped?: string;
}

export interface AuditOutcome {
  data?: AuditJson;
  /** Why nothing was audited (no lockfile, checks off). */
  note?: string;
  /** OSV.dev could not be asked. */
  error?: string;
}

export interface CiDeps {
  /** Checks dependencies of one ecosystem; one answer per dependency, in order. */
  check(ecosystem: Ecosystem, deps: AddedDependency[], cwd: string, policy: Policy, noCache: boolean): Promise<Checked[]>;
  audit(cwd: string, options: Options, project?: ConfigInputs['project']): Promise<AuditOutcome>;
  git(args: string[], cwd: string): { ok: boolean; out: string };
}

export interface CiResult {
  verdict: Verdict;
  base: string | null;
  dependencies: Array<AddedDependency & { verdict: Verdict | 'skipped'; version: string | null; findings: Finding[]; skipped?: string }>;
  audit: AuditOutcome;
}

interface Io {
  out(text: string): void;
  err(text: string): void;
  color: boolean;
}

const CLIENT: Record<Ecosystem, Client> = { npm: 'npm', pypi: 'pip', crates: 'cargo', maven: 'maven' };
const lf = (s: string) => s.replace(/\r\n/g, '\n');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function runGit(args: string[], cwd: string): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new UsageError('pkgsniff ci needs git on the PATH.');
  return { ok: r.status === 0, out: r.stdout };
}

/** The line that names `name` (case-insensitive, as a whole name); 1 when none does. */
export function lineOf(text: string, name: string): number {
  const re = new RegExp(`(?:^|[^A-Za-z0-9_.@/-])${escapeRe(name)}(?:$|[^A-Za-z0-9_.-])`, 'i');
  const i = text.split('\n').findIndex((l) => re.test(l));
  return i === -1 ? 1 : i + 1;
}

/** The dependencies the files add: since `base`, or every one they declare. */
/**
 * The .pkgsniff.json nearest to `cwd` as the base commit had it, or null when it had none. A
 * pull request mustn't pick the checks that judge it, so its own changes to that file don't count.
 */
export function baseProjectConfig(base: string, cwd: string, git: CiDeps['git']): { file: string; text: string } | null {
  const cdup = git(['rev-parse', '--show-cdup'], cwd);
  if (!cdup.ok) return null;
  const levels = cdup.out.trim().split('/').filter(Boolean).length;
  for (let up = 0; up <= levels; up++) {
    // "<rev>:./x" and "<rev>:../x" are read relative to cwd.
    const file = `${base}:${up === 0 ? './' : '../'.repeat(up)}${PROJECT_CONFIG}`;
    const shown = git(['show', file], cwd);
    if (shown.ok) return { file, text: shown.out };
  }
  return null;
}

export function addedSince(base: string | undefined, cwd: string, git: CiDeps['git'], read: (file: string) => string): AddedDependency[] {
  const listed = base
    ? git(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', '--relative', base, '--'], cwd)
    : git(['ls-files', '-z'], cwd);
  if (!listed.ok) throw new UsageError(base ? `git could not compare with ${base}.` : 'git could not list the files.');
  // New files git doesn't track yet (run locally before committing); ignored files are left out.
  const untracked = git(['ls-files', '-z', '--others', '--exclude-standard'], cwd);
  const files = new Set([...listed.out.split('\0'), ...(untracked.ok ? untracked.out.split('\0') : [])].filter(Boolean));
  const groups = privateGroups();
  const added: AddedDependency[] = [];
  for (const file of [...files].sort()) {
    const manifest = manifestKind(file);
    const build = buildFileKind(file);
    if (!manifest && !build) continue;
    let after: string;
    try {
      after = lf(read(path.join(cwd, file)));
    } catch {
      continue;
    }
    let before = '';
    if (base) {
      const old = git(['show', `${base}:./${file}`], cwd);
      if (old.ok) before = lf(old.out);
    }
    if (build) {
      for (const d of addedArtifacts(before, after, build, groups)) {
        const name = `${d.group}:${d.artifact}`;
        added.push({ file, line: lineOf(after, d.artifact), ecosystem: 'maven', name, raw: `${name}${d.version ? `:${d.version}` : ''}`, range: d.version ?? '' });
      }
    } else {
      for (const d of addedDependencies(before, after, manifest!)) {
        added.push({ file, line: lineOf(after, d.name), ecosystem: d.ecosystem, name: d.name, raw: d.raw });
      }
    }
  }
  return added;
}

const defaultDeps: CiDeps = {
  async check(ecosystem, deps, cwd, policy, noCache) {
    const [{ adapterFor, lookupContext }, { checkPackages }] = await Promise.all([import('./setup.js'), import('./guard.js')]);
    const adapter = await adapterFor(CLIENT[ecosystem], cwd);
    const answers: Checked[] = deps.map(() => ({}));
    const requests: PackageRequest[] = [];
    const slots: number[] = [];
    deps.forEach((d, i) => {
      try {
        requests.push(ecosystem === 'maven' ? { raw: d.raw, name: d.name, range: d.range ?? '' } : adapter.parseSpec(d.raw));
        slots.push(i);
      } catch (e) {
        answers[i] = { skipped: e instanceof Error ? e.message : String(e) };
      }
    });
    if (requests.length > 0) {
      const result = await checkPackages(adapter, requests, lookupContext(ecosystem, policy, { cwd, noCache }));
      result.reports.forEach((r, k) => (answers[slots[k]!] = { report: r }));
    }
    return answers;
  },
  async audit(cwd, options, project) {
    const { runAudit } = await import('./audit/audit.js');
    let json = '';
    const errors: string[] = [];
    try {
      await runAudit({ command: 'audit', paths: [], options: { ...options, json: true } }, cwd, {
        out: (t) => (json += t),
        err: (t) => errors.push(t),
        color: false,
      }, project);
    } catch (e) {
      if (e instanceof UsageError) return { note: e.message };
      throw e;
    }
    return json === '' ? { error: errors.join(' ') || 'OSV.dev did not answer.' } : { data: JSON.parse(json) as AuditJson };
  },
  git: runGit,
};

export async function runCi(
  parsed: Extract<ParsedArgs, { command: 'ci' }>,
  cwd: string,
  io: Io,
  env: NodeJS.ProcessEnv = process.env,
  deps: CiDeps = defaultDeps,
): Promise<number> {
  const { options } = parsed;
  const top = deps.git(['rev-parse', '--show-toplevel'], cwd);
  if (!top.ok) throw new UsageError('pkgsniff ci runs in a git repository: it compares the files with a commit.');
  if (parsed.base && !deps.git(['rev-parse', '--verify', '--quiet', `${parsed.base}^{commit}`], cwd).ok) {
    throw new UsageError(`${parsed.base} is not a commit in this repository. In a shallow clone, fetch it first: git fetch --depth=1 origin ${parsed.base}`);
  }

  const result = await sniff(parsed, cwd, deps);
  if (options.json) io.out(JSON.stringify(result, null, 2));
  else io.out(render(result, parsed, io.color));

  if (env.GITHUB_ACTIONS === 'true') {
    // Workflow commands are read from stdout, which --json keeps for the report.
    // Annotations name files from the repository root. git gives this folder's place in it, which avoids comparing
    // paths that differ only by a symlink (macOS /var -> /private/var) or a Windows short name.
    const prefix = deps.git(['rev-parse', '--show-prefix'], cwd);
    if (!options.json) for (const line of annotations(result, prefix.ok ? prefix.out.trim() : '')) io.out(line);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary(result, parsed));
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `verdict=${result.verdict}\n`);
  }
  return result.verdict === 'block' ? 1 : 0;
}

async function sniff(parsed: Extract<ParsedArgs, { command: 'ci' }>, cwd: string, deps: CiDeps): Promise<CiResult> {
  const { options } = parsed;
  const added = parsed.base || parsed.all ? addedSince(parsed.base, cwd, deps.git, (f) => readFileSync(f, 'utf8')) : [];
  const { configFor, policyFor } = await import('./setup.js');
  const project = parsed.base ? baseProjectConfig(parsed.base, cwd, deps.git) : undefined;
  const base = policyFor(options, configFor(cwd, options, project));
  // A manifest names a range: the package manager installs the newest matching version, however new. Check that one.
  const checks = new Set(base.checks);
  checks.delete('cooldown');
  const policy = { ...base, checks };

  const byEcosystem = new Map<Ecosystem, number[]>();
  added.forEach((d, i) => byEcosystem.set(d.ecosystem, [...(byEcosystem.get(d.ecosystem) ?? []), i]));
  const answers: Checked[] = added.map(() => ({}));
  const audit = parsed.audit ? deps.audit(cwd, options, project) : Promise.resolve<AuditOutcome>({ note: 'Not audited (--no-audit).' });
  await Promise.all(
    [...byEcosystem].map(async ([ecosystem, slots]) => {
      const got = await deps.check(ecosystem, slots.map((i) => added[i]!), cwd, policy, options.noCache);
      slots.forEach((i, k) => (answers[i] = got[k] ?? { skipped: 'not checked' }));
    }),
  );
  const dependencies = added.map((d, i) => {
    const { report, skipped } = answers[i]!;
    return {
      ...d,
      verdict: report?.verdict ?? ('skipped' as const),
      version: report?.facts?.version ?? null,
      findings: report?.findings ?? [],
      ...(report ? {} : { skipped: skipped ?? 'not checked' }),
    };
  });
  const audited = await audit;
  const verdicts: Verdict[] = dependencies.map((d) => d.verdict).filter((v): v is Verdict => v !== 'skipped');
  if (audited.data) verdicts.push(audited.data.verdict);
  const verdict: Verdict = verdicts.includes('block') ? 'block' : verdicts.includes('warn') ? 'warn' : 'pass';
  return { verdict, base: parsed.base ?? null, dependencies, audit: audited };
}

const where = (d: AddedDependency) => `${d.file}:${d.line}`;
const shown = (d: CiResult['dependencies'][number]) => (d.version ? `${d.raw} (checked ${d.version})` : d.raw);

function render(r: CiResult, parsed: Extract<ParsedArgs, { command: 'ci' }>, color: boolean): string {
  const paint = (code: number) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const red = paint(31);
  const yellow = paint(33);
  const green = paint(32);
  const dim = paint(2);
  const badge = { pass: green('PASS '), warn: yellow('WARN '), block: red('BLOCK'), skipped: dim('SKIP ') };
  const files = [...new Set(r.dependencies.map((d) => d.file))];
  const n = r.dependencies.length;
  const lines: string[] = [];
  if (parsed.base) {
    lines.push(`pkgsniff ci: ${n === 0 ? 'no dependencies' : `${n} dependenc${n === 1 ? 'y' : 'ies'}`} added since ${parsed.base}${n > 0 ? ` (${files.join(', ')})` : ''}`);
  } else if (parsed.all) {
    lines.push(`pkgsniff ci: ${n} dependenc${n === 1 ? 'y' : 'ies'} declared${n > 0 ? ` (${files.join(', ')})` : ''}`);
  } else {
    lines.push('pkgsniff ci: no --base commit, so only the lockfiles are audited. Add --base <commit> to check the dependencies a change adds.');
  }
  lines.push('');
  for (const d of r.dependencies) {
    lines.push(`${badge[d.verdict]}  ${shown(d)}  ${dim(where(d))}`);
    if (d.skipped) lines.push(`       ${dim(`not checked: ${d.skipped}`)}`);
    for (const f of d.findings) {
      if (f.severity === 'info') continue;
      lines.push(`       ${f.severity === 'block' ? red('x') : yellow('!')} ${f.message}`);
    }
  }
  if (n > 0) lines.push('');

  const a = r.audit;
  if (a.data) {
    const malware = a.data.findings.filter((f) => f.malware.length > 0);
    const vulnerable = a.data.findings.filter((f) => f.vulnerabilities.length > 0);
    lines.push(`Lockfiles: ${a.data.packages} locked packages looked up in OSV.dev (${a.data.files.map((f) => f.file).join(', ')}).`);
    for (const f of malware) lines.push(`${red('BLOCK')}  ${f.name}@${f.version} (${f.file}): reported as malware: ${f.malware.join(', ')}`);
    for (const f of vulnerable) lines.push(`${parsed.options.strict ? red('BLOCK') : yellow('WARN ')}  ${f.name}@${f.version} (${f.file}): ${f.vulnerabilities.join(', ')}`);
    if (malware.length === 0) lines.push(green('No known malware in the lockfiles.'));
  } else if (a.error) {
    lines.push(yellow(`Lockfiles not audited: could not ask OSV.dev (${a.error}).`));
  } else if (a.note) {
    lines.push(dim(`Lockfiles: ${a.note}`));
  }
  lines.push('');
  if (r.verdict === 'block') {
    lines.push(red('Blocked. Replace or remove the blocked packages: they fail the checks.'));
  } else if (r.verdict === 'warn') {
    lines.push(yellow('Allowed, with warnings.'));
  } else {
    lines.push(green('All clear.'));
  }
  return lines.join('\n');
}

/** Values in workflow commands: % and line breaks are escaped, and in properties also : and ,. */
export const escapeData = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
export const escapeProperty = (s: string) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/**
 * GitHub annotations: one per blocked or warned dependency, on the line that added it; one per locked package that is malware.
 * `prefix` is the current folder relative to the repository root (`git rev-parse --show-prefix`, e.g. "api/").
 */
export function annotations(r: CiResult, prefix: string): string[] {
  const rel = (file: string) => path.posix.normalize(prefix + file.split(path.sep).join('/'));
  const lines: string[] = [];
  for (const d of r.dependencies) {
    if (d.verdict !== 'block' && d.verdict !== 'warn') continue;
    const level = d.verdict === 'block' ? 'error' : 'warning';
    const why = d.findings.filter((f) => f.severity === (d.verdict === 'block' ? 'block' : 'warn')).map((f) => f.message);
    const title = `pkgsniff ${d.verdict === 'block' ? 'blocked' : 'warns about'} ${d.name}`;
    lines.push(`::${level} file=${escapeProperty(rel(d.file))},line=${d.line},title=${escapeProperty(title)}::${escapeData(why.join(' ') || `${d.name} fails the checks.`)}`);
  }
  for (const f of r.audit.data?.findings ?? []) {
    if (f.malware.length === 0) continue;
    const message = `${f.name}@${f.version} is reported as malware (${f.malware.join(', ')}). Remove it, then check the machines that installed it: malware runs when it is installed.`;
    lines.push(`::error file=${escapeProperty(rel(f.file))},title=${escapeProperty(`pkgsniff: ${f.name} is known malware`)}::${escapeData(message)}`);
  }
  if (r.audit.error) lines.push(`::warning title=pkgsniff::${escapeData(`Lockfiles not audited: could not ask OSV.dev (${r.audit.error}).`)}`);
  return lines;
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');

/** The job summary, in Markdown. */
export function summary(r: CiResult, parsed: Extract<ParsedArgs, { command: 'ci' }>): string {
  const label = { pass: 'PASS', warn: '**WARN**', block: '**BLOCK**', skipped: 'not checked' };
  const lines = [`### pkgsniff: ${r.verdict === 'block' ? 'blocked' : r.verdict === 'warn' ? 'allowed, with warnings' : 'all clear'}`, ''];
  if (r.dependencies.length > 0) {
    lines.push(
      parsed.base ? `Dependencies added since \`${parsed.base.slice(0, 12)}\`:` : 'Dependencies declared:',
      '',
      '| Verdict | Package | Where | Why |',
      '| --- | --- | --- | --- |',
    );
    for (const d of r.dependencies) {
      const why = d.skipped ?? d.findings.filter((f) => f.severity !== 'info').map((f) => f.message).join(' ');
      lines.push(`| ${label[d.verdict]} | \`${cell(d.raw)}\`${d.version ? ` (${cell(d.version)})` : ''} | \`${cell(where(d))}\` | ${cell(why)} |`);
    }
    lines.push('');
  } else if (parsed.base || parsed.all) {
    lines.push('No dependencies added.', '');
  }
  const a = r.audit;
  if (a.data) {
    const malware = a.data.findings.filter((f) => f.malware.length > 0);
    lines.push(`Lockfiles: ${a.data.packages} locked packages looked up in OSV.dev's malware database: ${malware.length === 0 ? 'none is known malware.' : `**${malware.length} known malware**.`}`);
    for (const f of malware) lines.push(`- **${cell(f.name)}@${cell(f.version)}** in \`${cell(f.file)}\`: ${f.malware.join(', ')}`);
  } else if (a.error) {
    lines.push(`Lockfiles not audited: could not ask OSV.dev (${cell(a.error)}).`);
  } else if (a.note) {
    lines.push(`Lockfiles: ${cell(a.note)}`);
  }
  lines.push('', '<sub>Checked by [pkgsniff](https://github.com/Djain912/pkgsniff)</sub>', '');
  return `${lines.join('\n')}\n`;
}
