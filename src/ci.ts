// "pkgsniff ci": for pull requests and CI. The dependencies a change adds to package.json,
// pyproject.toml, requirements files, Pipfile, Cargo.toml, a Gemfile or gemspec, pom.xml,
// build.gradle(.kts) or a Gradle version catalog are checked, and so is every package a lockfile now pins that it did
// not pin before (new, or at a new version: the transitive ones too), and every package an MCP server, hook command
// or OpenCode plugin added to an agent's config starts. Every public-registry
// package the lockfiles pin is looked up in OSV.dev's database of known malware. In GitHub
// Actions, problems are also marked on the lines that added them and written to the job summary.

import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Options, ParsedArgs } from './args.js';
import type { AuditJson } from './audit/audit.js';
import { lockfileDefaultsFor, lockfileEcosystem, scanLockfile, type LockedPackage } from './audit/lockfiles.js';
import { findProjectConfig, PROJECT_CONFIG, type ConfigInputs, type LoadedConfig } from './config.js';
import { addedArtifacts, buildFileKind } from './hook/build-files.js';
import { privateGroups } from './hook/edits.js';
import { exactVersion, launchesAdded, launchTargets } from './hook/extensions.js';
import { addedDependencies, manifestKind } from './hook/manifests.js';
import { AGENT_SETTINGS, INSTRUCTION_FILE, MCP_CONFIG } from './hook/prefilter.js';
import { HIDDEN_TEXT, hiddenLinesAdded } from './hidden-text.js';
import { UsageError, type AllowRule, type CheckId, type Client, type Ecosystem, type Finding, type PackageReport, type PackageRequest, type Policy, type Verdict } from './types.js';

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
  /** Pinned in a lockfile (`raw` names the exact version), not declared in a manifest. */
  locked?: true;
  /** Started by what an agent's config adds ('MCP server "github"'), at every session: it must name an exact version. */
  launch?: string;
  /** Why pkgsniff can't check what the launch starts (a git or URL source, options it can't read): blocked unlooked-up. */
  problem?: string;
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

/** An allow entry a change adds or changes in .pkgsniff.json: an accepted risk, for the reviewer. */
export interface AcceptedRisk {
  package: string;
  checks: CheckId[];
  reason: string | null;
  expires: string | null;
  versions: string[] | null;
  file: string;
  line: number;
}

export interface CiResult {
  verdict: Verdict;
  base: string | null;
  dependencies: Array<AddedDependency & { verdict: Verdict | 'skipped'; version: string | null; findings: Finding[]; skipped?: string }>;
  audit: AuditOutcome;
  /** Allow entries the change adds or changes. They apply once it is merged: ci judges it with the base's file. */
  acceptedRisks: AcceptedRisk[];
  /** Allow entries that don't apply (expired, or missing what acceptedRisks asks for), and a .pkgsniff.json the change breaks. */
  policyNotes: string[];
  /** Lines added to agents' instruction files with characters people can't see (hidden-text.ts). */
  hiddenText: Array<{ file: string; line: number; codes: string[] }>;
}

interface Io {
  out(text: string): void;
  err(text: string): void;
  color: boolean;
}

const CLIENT: Record<Ecosystem, Client> = { npm: 'npm', pypi: 'pip', crates: 'cargo', maven: 'maven', rubygems: 'gem', go: 'go' };
const lf = (s: string) => s.replace(/\r\n/g, '\n');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** git on the project, started from the home folder: on Windows a bare name is looked up in the current folder first, and a pull request could add a git.exe. */
function runGit(args: string[], cwd: string): { ok: boolean; out: string } {
  const r = spawnSync('git', ['-C', path.resolve(cwd), ...args], { cwd: os.homedir(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new UsageError('pkgsniff ci needs git on the PATH.');
  return { ok: r.status === 0, out: r.stdout };
}

/** The line that names `name` (case-insensitive, as a whole name), a line in quotes first and comment lines last; 1 when none does. */
export function lineOf(text: string, name: string): number {
  const re = new RegExp(`(?:^|[^A-Za-z0-9_.@/-])${escapeRe(name)}(?:$|[^A-Za-z0-9_.-])`, 'i');
  const quoted = new RegExp(`['"]${escapeRe(name)}['"@=<>~!:\\[ ]`, 'i');
  const lines = text.split('\n');
  const comment = (l: string) => /^\s*(?:#|\/\/)/.test(l);
  const i = [(l: string) => quoted.test(l) && !comment(l), (l: string) => re.test(l) && !comment(l), (l: string) => re.test(l)]
    .map((test) => lines.findIndex(test))
    .find((k) => k !== -1);
  return i === undefined ? 1 : i + 1;
}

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
    // "--": a revision, never a path ("<rev>:../.." can read as a folder on Windows).
    const shown = git(['show', file, '--'], cwd);
    if (shown.ok) return { file, text: shown.out };
  }
  return null;
}

/**
 * What a change does to the .pkgsniff.json that applies in `dir`, as it will be once merged (ci judges the change with
 * the base commit's file, `before`): the allow entries that newly apply (added, changed, or let through by a looser
 * acceptedRisks), the checks it turns off and the thresholds it lowers, the entries that don't apply, and a note when
 * it leaves the file unreadable. `load` reads the config with a given project file; `top` is the repository's root.
 */
export function reviewProjectFile(
  dir: string,
  cwd: string,
  top: string,
  before: LoadedConfig,
  load: (project: { file: string; text: string }) => LoadedConfig,
): { risks: AcceptedRisk[]; notes: string[]; broken?: string } {
  const notApplied = (config: LoadedConfig, file = '', shown = '') => config.notApplied.map((n) => `Allow entry not applied: ${file ? n.split(file).join(shown) : n}.`);
  const file = findProjectConfig(dir);
  // A file above the repository isn't the change's: the base commit can't have it, and ci doesn't read it there.
  const real = (p: string) => realpathSync.native(p);
  if (!file || path.relative(real(top), real(file)).startsWith('..')) return { risks: [], notes: notApplied(before) };
  const text = readFileSync(file, 'utf8');
  const shown = (path.relative(cwd, file) || PROJECT_CONFIG).split(path.sep).join('/');
  let after: LoadedConfig;
  try {
    after = load({ file, text });
  } catch (e) {
    return { risks: [], notes: [], broken: `This change leaves ${shown} unreadable, which stops every pkgsniff run that reads it: ${(e as Error).message}` };
  }
  const sig = (r: AllowRule) => JSON.stringify([r.ecosystem, r.name.toLowerCase(), [...r.checks].sort(), [...(r.versions ?? [])].sort(), r.reason ?? null, r.expires ?? null]);
  const had = new Set(before.allow.map(sig));
  const risks = after.allow
    .filter((r) => r.from === file && !had.has(sig(r)))
    .map((r) => {
      const key = `${r.ecosystem}:${r.name}`;
      return { package: key, checks: [...r.checks], reason: r.reason ?? null, expires: r.expires ?? null, versions: r.versions ? [...r.versions] : null, file: shown, line: lineOf(text, key) };
    });
  const off = [...before.checks].filter((id) => !after.checks.has(id));
  const lowered = (Object.keys(after.thresholds) as Array<keyof typeof after.thresholds>).filter((k) => after.thresholds[k] < before.thresholds[k]);
  return {
    risks,
    notes: [
      ...(off.length > 0 ? [`${shown} turns off ${off.join(', ')} for every package once this change is merged.`] : []),
      ...lowered.map((k) => `${shown} lowers ${k} from ${before.thresholds[k]} to ${after.thresholds[k]} once this change is merged.`),
      ...notApplied(after, file, shown),
    ],
  };
}

/** "age, install-scripts off; for 1.3.0; until 2027-06-30: reviewed by security". */
const riskText = (r: AcceptedRisk): string =>
  [`${r.checks.join(', ')} off`, r.versions ? `for ${r.versions.join(', ')}` : 'for every version', r.expires ? `until ${r.expires}` : 'no expiry'].join('; ') +
  (r.reason ? `: ${r.reason}` : ': no reason given');

/** What checks the exact version a lockfile pins. A PyPI local label (torch 2.5.1+cu124 from PyTorch's index) is the PyPI release. */
const EXACT: Record<LockedPackage['ecosystem'], (p: LockedPackage) => string> = {
  npm: (p) => `${p.name}@${p.version}`,
  pypi: (p) => `${p.name}==${p.version.replace(/\+.*$/, '')}`,
  crates: (p) => `${p.name}@=${p.version}`,
  rubygems: (p) => `${p.name}:${p.version}`,
  go: (p) => `${p.name}@${p.version}`,
};

/** The line of a package's entry in a lockfile, found with one scan per name rather than one per line (lineOf). */
function lockLines(text: string): (p: LockedPackage) => number {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  const lineAt = (offset: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  // package-lock, Cargo.lock/uv.lock/poetry.lock, pnpm/yarn/bun, requirements.txt, Pipfile.lock, Gemfile.lock.
  const needles = (p: LockedPackage) => [`node_modules/${p.name}"`, `name = "${p.name}"`, `${p.name}@${p.version}`, `\n${p.name}@`, `\n"${p.name}@`, `\n${p.name}==`, `"${p.name}": {`, `\n    ${p.name} (`];
  return (p) => {
    for (const needle of needles(p)) {
      const at = text.indexOf(needle);
      if (at !== -1) return lineAt(at + (needle.startsWith('\n') ? 1 : 0));
    }
    return 1;
  };
}

/** The packages `after` pins that `before` did not: new ones, and new versions of old ones. */
function newPins(file: string, before: string, after: string, cwd: string): LockedPackage[] {
  const defaults = lockfileDefaultsFor(path.dirname(path.join(cwd, file)));
  const pins = (text: string) => (text === '' ? [] : scanLockfile(file, text, defaults).packages);
  let old: Set<string>;
  try {
    old = new Set(pins(before).map((p) => `${p.name}\0${p.version}`));
  } catch {
    old = new Set();
  }
  return pins(after).filter((p) => !old.has(`${p.name}\0${p.version}`));
}

/** The files changed since `base` (every tracked file without one), and new ones git doesn't track yet, under `cwd`. */
function changedFiles(base: string | undefined, cwd: string, git: CiDeps['git']): string[] {
  const listed = base
    ? git(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', '--relative', base, '--'], cwd)
    : git(['ls-files', '-z'], cwd);
  if (!listed.ok) throw new UsageError(base ? `git could not compare with ${base}.` : 'git could not list the files.');
  // New files git doesn't track yet (run locally before committing); ignored files are left out.
  const untracked = git(['ls-files', '-z', '--others', '--exclude-standard'], cwd);
  return [...new Set([...listed.out.split('\0'), ...(untracked.ok ? untracked.out.split('\0') : [])].filter(Boolean))].sort();
}

/** A file as the base commit had it; '' without a base, or when it is new. */
function atBase(base: string | undefined, file: string, cwd: string, git: CiDeps['git']): string {
  const old = base ? git(['show', `${base}:./${file}`], cwd) : undefined;
  return old?.ok ? lf(old.out) : '';
}

/** The lines the files add to agents' instruction files (CLAUDE.md, AGENTS.md, Cursor rules) with hidden characters. */
export function hiddenTextSince(base: string | undefined, cwd: string, git: CiDeps['git'], read: (file: string) => string): CiResult['hiddenText'] {
  return changedFiles(base, cwd, git)
    .filter((file) => INSTRUCTION_FILE.test(file))
    .flatMap((file) => {
      let after: string;
      try {
        after = lf(read(path.join(cwd, file)));
      } catch {
        return [];
      }
      return hiddenLinesAdded(atBase(base, file, cwd, git), after).map((h) => ({ file, ...h }));
    });
}

/**
 * The dependencies the files add: since `base`, or every one they declare. With a base, also
 * every package a lockfile pins that it did not pin at the base.
 */
export function addedSince(base: string | undefined, cwd: string, git: CiDeps['git'], read: (file: string) => string): AddedDependency[] {
  const groups = privateGroups();
  const added: AddedDependency[] = [];
  for (const file of changedFiles(base, cwd, git)) {
    const manifest = manifestKind(file);
    const build = buildFileKind(file);
    // The files the hook checks launches in (edits.ts): MCP configs, and agents' JSON and TOML settings.
    const config = !manifest && !build && (MCP_CONFIG.test(file) || (AGENT_SETTINGS.test(file) && /\.(?:jsonc?|toml)$/i.test(file)));
    const lock = base && !manifest && !build && !config ? lockfileEcosystem(file) : undefined;
    if (!manifest && !build && !lock && !config) continue;
    let after: string;
    try {
      after = lf(read(path.join(cwd, file)));
    } catch {
      continue;
    }
    const before = atBase(base, file, cwd, git);
    if (config) {
      added.push(...launchedBy(file, before, after, cwd));
    } else if (lock) {
      let pins: LockedPackage[];
      try {
        pins = newPins(file, before, after, cwd);
      } catch (e) {
        throw new UsageError(`${file} could not be read (${(e as Error).message}), so the packages it pins can't be checked.`);
      }
      const lineOfPin = lockLines(after);
      for (const p of pins) added.push({ file, line: lineOfPin(p), ecosystem: p.ecosystem, name: p.name, raw: EXACT[p.ecosystem](p), locked: true });
    } else if (build) {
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

/** The packages the MCP servers, hook commands and plugins a config adds would start, and the launches pkgsniff can't check. */
function launchedBy(file: string, before: string, after: string, cwd: string): AddedDependency[] {
  const launches = launchesAdded(before, after, file);
  const blocked = (label: string, problem: string, line: number): AddedDependency => ({ file, line, ecosystem: 'npm', name: label, raw: label, launch: label, problem });
  if (typeof launches === 'string') return [blocked(path.basename(file), `${launches}.`, 1)];
  return launches.flatMap((l) => launchTargets(l, cwd)).flatMap((t) => {
    const server = /"(.+)"/.exec(t.label)?.[1];
    if ('problem' in t) return [blocked(t.label, t.problem, server ? lineOf(after, server) : 1)];
    const ecosystem: Ecosystem = t.client === 'npm' ? 'npm' : 'pypi';
    return t.specs.map((raw) => ({ file, line: lineOf(after, raw), ecosystem, name: raw, raw, launch: t.label }));
  });
}

/** Why a launch is blocked whatever its checks say: pkgsniff can't check it, or it names no exact version (extensions.ts). */
function launchFindings(d: AddedDependency, report: PackageReport | undefined): Finding[] {
  const block = (message: string): Finding[] => [{ check: 'hook-extensions', severity: 'block', message }];
  if (d.problem !== undefined) return block(d.problem);
  if (d.launch === undefined) return [];
  // Only a spec the registry's parser refuses comes back unchecked.
  if (!report) return block(`${d.launch} runs ${d.raw}, which pkgsniff can't check (not a registry package).`);
  if (exactVersion(d.ecosystem === 'npm' ? 'npm' : 'pip', report.request.range)) return [];
  return block(`${d.launch} runs ${d.raw} with no exact version, so each start fetches whatever is newest, a release nobody checked. Pin ${report.installSpec ?? report.request.raw}.`);
}

const defaultDeps: CiDeps = {
  async check(ecosystem, deps, cwd, policy, noCache) {
    const [{ adapterFor, lookupContext }, { checkPackages }, { createPypiAdapter }] = await Promise.all([
      import('./setup.js'),
      import('./guard.js'),
      import('./adapters/pypi.js'),
    ]);
    // A lockfile pins packages for every platform and Python it supports, not just this runner's.
    const adapter =
      ecosystem === 'pypi' && deps.every((d) => d.locked)
        ? createPypiAdapter({ python: 'python', platform: 'any', arch: process.arch })
        : await adapterFor(CLIENT[ecosystem], cwd);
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

  const result = await sniff(parsed, cwd, top.out.trim(), deps);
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

async function sniff(parsed: Extract<ParsedArgs, { command: 'ci' }>, cwd: string, top: string, deps: CiDeps): Promise<CiResult> {
  const { options } = parsed;
  const read = (f: string) => readFileSync(f, 'utf8');
  const found = parsed.base || parsed.all ? addedSince(parsed.base, cwd, deps.git, read) : [];
  const { configFor, policyFor } = await import('./setup.js');
  const project = parsed.base ? baseProjectConfig(parsed.base, cwd, deps.git) : undefined;
  const config = configFor(cwd, options, project);
  const base = policyFor(options, config);
  const hiddenText = (parsed.base || parsed.all) && base.checks.has('hook-hidden-text') ? hiddenTextSince(parsed.base, cwd, deps.git, read) : [];
  // What agents' configs start follows the hook's check of it.
  const added = base.checks.has('hook-extensions') ? found : found.filter((d) => d.launch === undefined);
  // The .pkgsniff.json files the change edits, each as it will be once merged: the one that applies here, and any in subfolders.
  const reviews = parsed.base
    ? [...new Set([cwd, ...changedFiles(parsed.base, cwd, deps.git).filter((f) => path.basename(f) === PROJECT_CONFIG).map((f) => path.join(cwd, path.dirname(f)))])].map(
        (dir) => reviewProjectFile(dir, cwd, top, dir === cwd ? config : configFor(dir, options, baseProjectConfig(parsed.base!, dir, deps.git)), (p) => configFor(dir, options, p)),
      )
    : [{ risks: [], notes: config.notApplied.map((n) => `Allow entry not applied: ${n}.`) }];
  const risks = reviews.flatMap((r) => r.risks);
  const broken = reviews.flatMap((r) => (r.broken ? [r.broken] : []));
  const policyNotes = [...new Set([...broken, ...reviews.flatMap((r) => r.notes)])];
  const without = (...ids: CheckId[]): Policy => ({ ...base, checks: new Set([...base.checks].filter((id) => !ids.includes(id))) });
  // A manifest names a range: the package manager installs the newest matching version, however new. Check that one.
  const declared = without('cooldown');
  // A lockfile names the exact version (so a brand-new one warns), and lists its dependencies itself. So must a launch.
  const locked = without('dependencies');

  const groups = new Map<string, number[]>();
  added.forEach((d, i) => {
    if (d.problem !== undefined) return;
    const key = `${d.ecosystem}${d.locked ? ' locked' : d.launch !== undefined ? ' launch' : ''}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  const answers: Checked[] = added.map(() => ({}));
  const audit = parsed.audit ? deps.audit(cwd, options, project) : Promise.resolve<AuditOutcome>({ note: 'Not audited (--no-audit).' });
  await Promise.all(
    [...groups.values()].map(async (slots) => {
      const first = added[slots[0]!]!;
      const got = await deps.check(first.ecosystem, slots.map((i) => added[i]!), cwd, first.locked || first.launch !== undefined ? locked : declared, options.noCache);
      slots.forEach((i, k) => (answers[i] = got[k] ?? { skipped: 'not checked' }));
    }),
  );
  const dependencies = added.map((d, i) => {
    const { report, skipped } = answers[i]!;
    const launch = launchFindings(d, report);
    return {
      ...d,
      verdict: launch.length > 0 ? ('block' as const) : (report?.verdict ?? ('skipped' as const)),
      version: report?.facts?.version ?? null,
      findings: [...(report?.findings ?? []), ...launch],
      ...(report || launch.length > 0 ? {} : { skipped: skipped ?? 'not checked' }),
    };
  });
  const audited = await audit;
  const verdicts: Verdict[] = dependencies.map((d) => d.verdict).filter((v): v is Verdict => v !== 'skipped');
  if (audited.data) verdicts.push(audited.data.verdict);
  if (hiddenText.length > 0) verdicts.push('block');
  const verdict: Verdict = verdicts.includes('block') ? 'block' : verdicts.includes('warn') || broken.length > 0 ? 'warn' : 'pass';
  return { verdict, base: parsed.base ?? null, dependencies, audit: audited, acceptedRisks: risks, policyNotes, hiddenText };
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
  const declared = r.dependencies.filter((d) => !d.locked);
  const locked = r.dependencies.filter((d) => d.locked);
  const files = (list: typeof declared) => ` (${[...new Set(list.map((d) => d.file))].join(', ')})`;
  const n = declared.length;
  const lines: string[] = [];
  if (parsed.base) {
    lines.push(`pkgsniff ci: ${n === 0 ? 'no dependencies' : `${n} dependenc${n === 1 ? 'y' : 'ies'}`} added since ${parsed.base}${n > 0 ? files(declared) : ''}`);
    if (locked.length > 0) lines.push(`${locked.length} locked package${locked.length === 1 ? '' : 's'} new or at a new version${files(locked)}`);
  } else if (parsed.all) {
    lines.push(`pkgsniff ci: ${n} dependenc${n === 1 ? 'y' : 'ies'} declared${n > 0 ? files(declared) : ''}`);
  } else {
    lines.push('pkgsniff ci: no --base commit, so only the lockfiles are audited. Add --base <commit> to check the dependencies a change adds.');
  }
  lines.push('');
  // Locked packages can number hundreds after an update: only the ones with something to say.
  const listed = r.dependencies.filter((d) => !d.locked || d.verdict !== 'pass');
  for (const d of listed) {
    lines.push(`${badge[d.verdict]}  ${shown(d)}  ${dim(where(d))}`);
    if (d.skipped) lines.push(`       ${dim(`not checked: ${d.skipped}`)}`);
    for (const f of d.findings) {
      if (f.severity === 'info') continue;
      lines.push(`       ${f.severity === 'block' ? red('x') : yellow('!')} ${f.message}`);
    }
  }
  if (listed.length > 0) lines.push('');
  for (const h of r.hiddenText) lines.push(`${badge.block}  ${h.file}:${h.line}  ${HIDDEN_TEXT}: ${h.codes.join(', ')}`);
  if (r.hiddenText.length > 0) lines.push('');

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
  if (r.acceptedRisks.length > 0) {
    lines.push(`Accepted risks this change adds (they apply once it is merged):`);
    for (const k of r.acceptedRisks) lines.push(`  ${k.package}  ${riskText(k)}  ${dim(`${k.file}:${k.line}`)}`);
    lines.push('');
  }
  for (const note of r.policyNotes) lines.push(yellow(note));
  if (r.policyNotes.length > 0) lines.push('');
  if (r.verdict === 'block') {
    lines.push(red('Blocked. Replace or remove what is marked BLOCK: it fails the checks.'));
  } else if (r.verdict === 'warn') {
    lines.push(yellow('Allowed, with warnings.'));
  } else {
    lines.push(green('All clear.'));
  }
  // One line each, whatever a registry or a pull request put in a message: stdout is read for workflow commands (::...).
  return lines.map((l) => l.replace(/[\r\n]+/g, ' ')).join('\n');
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
  for (const h of r.hiddenText) {
    const message = `This line has ${HIDDEN_TEXT} (${h.codes.join(', ')}). AI agents follow this file, so hidden text gives them orders nobody reviewing it sees.`;
    lines.push(`::error file=${escapeProperty(rel(h.file))},line=${h.line},title=${escapeProperty(`pkgsniff: hidden text in ${path.basename(h.file)}`)}::${escapeData(message)}`);
  }
  if (r.audit.error) lines.push(`::warning title=pkgsniff::${escapeData(`Lockfiles not audited: could not ask OSV.dev (${r.audit.error}).`)}`);
  for (const k of r.acceptedRisks) {
    lines.push(`::notice file=${escapeProperty(rel(k.file))},line=${k.line},title=${escapeProperty(`pkgsniff: accepted risk for ${k.package}`)}::${escapeData(`${riskText(k)}. It applies once this change is merged.`)}`);
  }
  for (const note of r.policyNotes) lines.push(`::warning title=pkgsniff::${escapeData(note)}`);
  return lines;
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');

/** The job summary, in Markdown. */
export function summary(r: CiResult, parsed: Extract<ParsedArgs, { command: 'ci' }>): string {
  const label = { pass: 'PASS', warn: '**WARN**', block: '**BLOCK**', skipped: 'not checked' };
  const lines = [`### pkgsniff: ${r.verdict === 'block' ? 'blocked' : r.verdict === 'warn' ? 'allowed, with warnings' : 'all clear'}`, ''];
  const listed = r.dependencies.filter((d) => !d.locked || d.verdict !== 'pass');
  const locked = r.dependencies.filter((d) => d.locked).length;
  if (listed.length > 0) {
    lines.push(
      parsed.base ? `Dependencies added since \`${parsed.base.slice(0, 12)}\`:` : 'Dependencies declared:',
      '',
      '| Verdict | Package | Where | Why |',
      '| --- | --- | --- | --- |',
    );
    for (const d of listed) {
      const why = d.skipped ?? d.findings.filter((f) => f.severity !== 'info').map((f) => f.message).join(' ');
      lines.push(`| ${label[d.verdict]} | \`${cell(d.raw)}\`${d.version ? ` (${cell(d.version)})` : ''} | \`${cell(where(d))}\` | ${cell(why)} |`);
    }
    lines.push('');
  } else if ((parsed.base || parsed.all) && locked === 0) {
    lines.push('No dependencies added.', '');
  }
  if (r.hiddenText.length > 0) {
    lines.push(`Hidden text in agents' instruction files (${HIDDEN_TEXT}):`, '', ...r.hiddenText.map((h) => `- **BLOCK** \`${cell(h.file)}:${h.line}\`: ${cell(h.codes.join(', '))}`), '');
  }
  if (locked > 0) lines.push(`Lockfiles: ${locked} package${locked === 1 ? '' : 's'} new or at a new version, checked like added dependencies${listed.some((d) => d.locked) ? '' : ': all passed'}.`, '');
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
  if (r.acceptedRisks.length > 0) {
    lines.push('', 'Accepted risks this change adds (they apply once it is merged):', '', '| Package | Checks off | Versions | Until | Reason |', '| --- | --- | --- | --- | --- |');
    for (const k of r.acceptedRisks) {
      lines.push(`| \`${cell(k.package)}\` | ${cell(k.checks.join(', '))} | ${cell(k.versions?.join(', ') ?? 'every version')} | ${cell(k.expires ?? 'no expiry')} | ${cell(k.reason ?? '**none given**')} |`);
    }
  }
  if (r.policyNotes.length > 0) lines.push('', ...r.policyNotes.map((n) => `- ${cell(n)}`));
  lines.push('', '<sub>Checked by [pkgsniff](https://github.com/Djain912/pkgsniff)</sub>', '');
  return `${lines.join('\n')}\n`;
}
