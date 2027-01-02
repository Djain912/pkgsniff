// Known malware and vulnerabilities, from OSV.dev (which includes OpenSSF's malicious-packages
// list, GitHub advisories, PyPA and RustSec). Two steps, so most checks cost one small request
// sent alongside the registry's:
//   1. querybatch by name: the advisory ids for any version (ids only; cached 6 hours)
//   2. only when step 1 found something that matters: the advisories for the exact version (cached 24 hours)
// OSV.dev being slow or down blocks an AI agent's install (and any with --strict); a person's install goes ahead, with a note.

import semver from 'semver';
import { httpPost } from './http.js';
import { compareMavenVersions } from './adapters/maven-version.js';
import { compareVersions, parseVersion } from './adapters/pep440.js';
import { normalizePypiName } from './adapters/pypi.js';
import { compareGemVersions } from './adapters/rubygems.js';
import { USER_AGENT } from './version.js';
import type { Ecosystem, Finding, LookupContext, PackageFacts, Policy } from './types.js';

export const OSV_API = 'https://api.osv.dev/v1';
const OSV_ECOSYSTEM: Record<Ecosystem, string> = { npm: 'npm', pypi: 'PyPI', crates: 'crates.io', maven: 'Maven', rubygems: 'RubyGems', go: 'Go' };
const HOUR = 3_600_000;
const IDS_TTL_MS = 6 * HOUR;
const DETAILS_TTL_MS = 24 * HOUR;
/**
 * OSV.dev usually answers in under a second, but takes 2-3.5 s for packages with hundreds of
 * advisories (django: 324). Past this the install goes ahead without it. Answers are cached.
 */
export const OSV_TIMEOUT_MS = 6_000;
/** querybatch takes at most this many queries per request. */
const BATCH_LIMIT = 1_000;

export interface Advisory {
  id: string;
  summary?: string;
  aliases?: string[];
  /** CRITICAL, HIGH, MODERATE or LOW, when the database says. */
  severity?: string;
  /** Versions it is fixed in. */
  fixed?: string[];
  malware: boolean;
}

/** Which versions a malware report covers, read from the report itself. */
export interface MalwareReport {
  id: string;
  summary?: string;
  /** Exact versions; undefined with `all`. */
  versions?: string[];
  /** Every version (the whole package is malicious). */
  all?: boolean;
}

/** What the package's advisories mean for this install: undefined ids = OSV.dev couldn't be asked. */
export interface OsvResult {
  ids?: string[];
  /** The malware reports among `ids`, when each could be read and says which versions it covers. */
  malware?: MalwareReport[];
  error?: string;
}

export const osvWanted = (policy: Policy): boolean => policy.checks.has('malware') || policy.checks.has('vulnerabilities');

const isMalwareId = (id: string): boolean => id.startsWith('MAL-');
const osvName = (ecosystem: Ecosystem, name: string): string => (ecosystem === 'pypi' ? normalizePypiName(name) : name);

function fresh(storedAt: Date, now: Date, ttl: number): boolean {
  const age = now.getTime() - storedAt.getTime();
  return age >= 0 && age < ttl;
}

/** OSV's normal 6-second cap, or the caller's explicit override (an audit batch gets longer). */
const timeoutFor = (ctx: LookupContext, override?: number): number => override ?? Math.min(OSV_TIMEOUT_MS, ctx.timeoutMs);

async function post(ctx: LookupContext, path: string, body: unknown, timeoutMs?: number): Promise<unknown> {
  const send = ctx.post ?? httpPost;
  const res = await send(`${OSV_API}/${path}`, JSON.stringify(body), {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(timeoutFor(ctx, timeoutMs)),
  });
  if (!res.ok) throw new Error(`OSV.dev answered ${res.status}`);
  return res.json();
}

const errorOf = (e: unknown): string =>
  e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'no answer in time' : e instanceof Error ? e.message : String(e);

/**
 * Step 1: advisory ids per package, for any version (name -> ids), or per exact version when
 * `version` is given (audit). One request for every package not in the cache.
 */
export async function advisoryIds(
  ctx: LookupContext,
  packages: Array<{ ecosystem: Ecosystem; name: string; version?: string }>,
  timeoutMs?: number,
): Promise<Array<string[] | undefined>> {
  const keys = packages.map((p) => `osv:ids:${p.ecosystem}:${osvName(p.ecosystem, p.name)}${p.version ? `@${p.version}` : ''}`);
  const out: Array<string[] | undefined> = keys.map((key) => {
    const hit = ctx.cache?.get<string[]>(key);
    return hit && fresh(hit.storedAt, ctx.now, IDS_TTL_MS) ? hit.value : undefined;
  });
  const todo = packages.map((_, i) => i).filter((i) => out[i] === undefined);
  for (let start = 0; start < todo.length; start += BATCH_LIMIT) {
    const chunk = todo.slice(start, start + BATCH_LIMIT);
    const queries = chunk.map((i) => {
      const p = packages[i]!;
      const q: Record<string, unknown> = { package: { name: osvName(p.ecosystem, p.name), ecosystem: OSV_ECOSYSTEM[p.ecosystem] } };
      if (p.version) q.version = p.version;
      return q;
    });
    const body = (await post(ctx, 'querybatch', { queries }, timeoutMs)) as { results?: Array<{ vulns?: Array<{ id?: unknown }> } | null> } | null;
    // An error body or a cut-short list must not be remembered as "nothing known" for hours.
    if (!Array.isArray(body?.results) || body.results.length !== chunk.length) throw new Error('OSV.dev sent an incomplete answer');
    const results = body.results;
    chunk.forEach((i, k) => {
      const ids = (results[k]?.vulns ?? []).map((v) => v.id).filter((id): id is string => typeof id === 'string');
      out[i] = ids;
      ctx.cache?.set(keys[i]!, ids, ctx.now);
    });
  }
  return out;
}

interface OsvVuln {
  id?: string;
  summary?: string;
  aliases?: string[];
  severity?: Array<{ type?: unknown; score?: unknown }>;
  database_specific?: { severity?: unknown };
  affected?: Array<{
    package?: { name?: string; ecosystem?: string };
    versions?: string[];
    ranges?: Array<{ events?: Array<{ fixed?: string; introduced?: string }> }>;
    database_specific?: { severity?: unknown };
    ecosystem_specific?: { severity?: unknown };
  }>;
}

/** CVSS v3 base score from its vector string, as the specification defines it. */
export function cvssV3Score(vector: string): number | undefined {
  if (!/CVSS:3\.\d+\//.test(vector)) return undefined;
  const parts = new Map<string, string>();
  for (const piece of vector.split('/')) {
    const at = piece.indexOf(':');
    if (at > 0) parts.set(piece.slice(0, at).toUpperCase(), piece.slice(at + 1).toUpperCase());
  }
  const get = (table: Record<string, number>, key: string): number | undefined => table[parts.get(key) ?? ''];
  const av = get({ N: 0.85, A: 0.62, L: 0.55, P: 0.2 }, 'AV');
  const ac = get({ L: 0.77, H: 0.44 }, 'AC');
  const ui = get({ N: 0.85, R: 0.62 }, 'UI');
  const scope = parts.get('S');
  if (av === undefined || ac === undefined || ui === undefined || (scope !== 'U' && scope !== 'C')) return undefined;
  const pr = get(scope === 'C' ? { N: 0.85, L: 0.68, H: 0.5 } : { N: 0.85, L: 0.62, H: 0.27 }, 'PR');
  const cia = { H: 0.56, L: 0.22, N: 0 };
  const c = get(cia, 'C');
  const i = get(cia, 'I');
  const a = get(cia, 'A');
  if (pr === undefined || c === undefined || i === undefined || a === undefined) return undefined;
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = scope === 'U' ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15);
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * pr * ui;
  const raw = scope === 'U' ? Math.min(impact + exploitability, 10) : Math.min(1.08 * (impact + exploitability), 10);
  return Math.ceil(raw * 10 - 1e-9) / 10;
}

const SEVERITY_RANK: Record<string, number> = { LOW: 1, MODERATE: 2, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };

/** CRITICAL, HIGH, MODERATE or LOW from a CVSS v3 vector, or undefined for other formats. */
export function cvssSeverity(vector: string): string | undefined {
  const score = cvssV3Score(vector);
  if (score === undefined || score <= 0) return undefined;
  if (score >= 9) return 'CRITICAL';
  if (score >= 7) return 'HIGH';
  if (score >= 4) return 'MODERATE';
  return 'LOW';
}

function severityFromVectors(v: OsvVuln): string | undefined {
  let best: string | undefined;
  for (const s of v.severity ?? []) {
    if (typeof s?.score !== 'string') continue;
    const got = cvssSeverity(s.score);
    if (got !== undefined && (SEVERITY_RANK[got] ?? 0) > (SEVERITY_RANK[best ?? ''] ?? 0)) best = got;
  }
  return best;
}

function toAdvisory(v: OsvVuln, ecosystem: Ecosystem, name: string): Advisory | undefined {
  if (typeof v.id !== 'string') return undefined;
  // GitHub files some old backdoors as advisories: "rest-client Gem Contains Malicious Code".
  const a: Advisory = { id: v.id, malware: isMalwareId(v.id) || /^malicious code in |\bcontains malicious code\b|\bmalicious version\b|\bbackdoor/i.test(v.summary ?? '') };
  if (v.summary) a.summary = v.summary;
  if (Array.isArray(v.aliases)) a.aliases = v.aliases.filter((x) => typeof x === 'string');
  const want = osvName(ecosystem, name).toLowerCase();
  const fixed = new Set<string>();
  let severity = typeof v.database_specific?.severity === 'string' ? v.database_specific.severity : undefined;
  for (const affected of v.affected ?? []) {
    if (affected.package?.name && osvName(ecosystem, affected.package.name).toLowerCase() !== want) continue;
    for (const range of affected.ranges ?? []) for (const e of range.events ?? []) if (e.fixed) fixed.add(e.fixed);
    const s = affected.ecosystem_specific?.severity ?? affected.database_specific?.severity;
    if (!severity && typeof s === 'string') severity = s;
  }
  severity ??= severityFromVectors(v);
  if (severity) a.severity = severity.toUpperCase();
  if (fixed.size > 0) a.fixed = [...fixed];
  return a;
}

/** Step 2: the advisories that affect this exact version. */
export async function advisoriesFor(ctx: LookupContext, ecosystem: Ecosystem, name: string, version: string): Promise<Advisory[]> {
  const key = `osv:version:${ecosystem}:${osvName(ecosystem, name)}@${version}`;
  const hit = ctx.cache?.get<Advisory[]>(key);
  if (hit && fresh(hit.storedAt, ctx.now, DETAILS_TTL_MS)) return hit.value;
  const body = (await post(ctx, 'query', {
    package: { name: osvName(ecosystem, name), ecosystem: OSV_ECOSYSTEM[ecosystem] },
    version,
  })) as { vulns?: OsvVuln[] };
  const seen = new Set<string>();
  const out: Advisory[] = [];
  for (const v of body.vulns ?? []) {
    const a = toAdvisory(v, ecosystem, name);
    // GitHub, PyPA and RustSec often publish the same issue: keep one of each.
    if (!a || [a.id, ...(a.aliases ?? [])].some((id) => seen.has(id))) continue;
    for (const id of [a.id, ...(a.aliases ?? [])]) seen.add(id);
    out.push(a);
  }
  ctx.cache?.set(key, out, ctx.now);
  return out;
}

/**
 * One malware report, reduced to the versions it covers for `name`. Undefined when it can't be
 * read or describes versions as ranges (then OSV.dev is asked about the exact version instead).
 */
async function malwareReport(ctx: LookupContext, id: string, ecosystem: Ecosystem, name: string): Promise<MalwareReport | undefined> {
  const key = `osv:vuln:${id}`;
  const hit = ctx.cache?.get<OsvVuln>(key);
  let vuln: OsvVuln;
  if (hit && fresh(hit.storedAt, ctx.now, DETAILS_TTL_MS)) vuln = hit.value;
  else {
    const res = await ctx.fetch(`${OSV_API}/vulns/${encodeURIComponent(id)}`, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(timeoutFor(ctx)),
    });
    if (!res.ok) return undefined;
    const full = (await res.json()) as OsvVuln;
    vuln = { id: full.id, summary: full.summary, affected: full.affected?.map((a) => ({ package: a.package, versions: a.versions, ranges: a.ranges })) };
    ctx.cache?.set(key, vuln, ctx.now);
  }
  const want = osvName(ecosystem, name).toLowerCase();
  const report: MalwareReport = { id };
  if (vuln.summary) report.summary = vuln.summary;
  const versions = new Set<string>();
  for (const a of vuln.affected ?? []) {
    if (a.package?.name && osvName(ecosystem, a.package.name).toLowerCase() !== want) continue;
    for (const v of a.versions ?? []) versions.add(v);
    for (const range of a.ranges ?? []) {
      const events = range.events ?? [];
      const everything = events.length === 1 && events[0]!.introduced === '0';
      if (everything) report.all = true;
      else if (!a.versions || a.versions.length === 0) return undefined; // a real range: let OSV.dev decide
    }
  }
  if (!report.all) {
    if (versions.size === 0) return undefined;
    report.versions = [...versions];
  }
  return report;
}

/** Starts step 1 for these packages (while the registry is being asked), and reads any malware reports it finds. Never rejects. */
export function startOsv(ctx: LookupContext, ecosystem: Ecosystem, names: string[]): Promise<Array<OsvResult>> {
  if (!osvWanted(ctx.policy) || names.length === 0) return Promise.resolve(names.map(() => ({})));
  const readReports = ctx.policy.checks.has('malware') && !ctx.policy.checks.has('vulnerabilities');
  return advisoryIds(ctx, names.map((name) => ({ ecosystem, name }))).then(
    (all) =>
      Promise.all(
        all.map(async (ids, i): Promise<OsvResult> => {
          if (ids === undefined) return { error: 'no answer' };
          const mal = ids.filter(isMalwareId);
          if (!readReports || mal.length === 0) return { ids };
          const reports = await Promise.all(mal.map((id) => malwareReport(ctx, id, ecosystem, names[i]!).catch(() => undefined)));
          return reports.every((r) => r !== undefined) ? { ids, malware: reports as MalwareReport[] } : { ids };
        }),
      ),
    (e: unknown) => names.map(() => ({ error: errorOf(e) })),
  );
}

/** Whether two version spellings mean the same version in the ecosystem (PyPI "2.0" and "2.0.0" are equal). */
function sameVersion(ecosystem: Ecosystem, a: string, b: string): boolean {
  if (a === b) return true;
  if (ecosystem === 'pypi') {
    const [x, y] = [parseVersion(a), parseVersion(b)];
    return x !== undefined && y !== undefined && compareVersions(x, y) === 0;
  }
  if (ecosystem === 'rubygems') return compareGemVersions(a, b) === 0;
  if (ecosystem === 'maven') return compareMavenVersions(a, b) === 0;
  return semver.valid(a) !== null && semver.valid(b) !== null && semver.eq(a, b);
}

/** Whether `fix` comes after `version` in the ecosystem's order; true when either can't be read, so the hole is still reported. */
function newer(ecosystem: Ecosystem, fix: string, version: string): boolean {
  if (ecosystem === 'maven') return compareMavenVersions(fix, version) > 0;
  if (ecosystem === 'rubygems') return compareGemVersions(fix, version) > 0;
  if (ecosystem === 'pypi') {
    const [a, b] = [parseVersion(fix), parseVersion(version)];
    return !a || !b || compareVersions(a, b) > 0;
  }
  return !semver.valid(fix) || !semver.valid(version) || semver.gt(fix, version);
}

/** Step 2, when step 1 found advisories that matter, and the findings. */
export async function osvFindings(ctx: LookupContext, facts: PackageFacts, step1: OsvResult): Promise<Finding[]> {
  const { policy } = ctx;
  if (!osvWanted(policy) || facts.version === undefined) return [];
  if (step1.error !== undefined) {
    const what = policy.checks.has('malware') ? (policy.checks.has('vulnerabilities') ? 'known malware and vulnerabilities' : 'known malware') : 'known vulnerabilities';
    // An agent and --strict fail closed, as they do on warnings; for a person the other checks decide.
    return [{ check: policy.checks.has('malware') ? 'malware' : 'vulnerabilities', severity: policy.strict || policy.agent !== undefined ? 'warn' : 'info', message: `Could not ask OSV.dev about ${what} (${step1.error}).` }];
  }
  const ids = step1.ids ?? [];
  const malwareIds = ids.filter(isMalwareId);
  const vulnerabilities = policy.checks.has('vulnerabilities');
  const matters = vulnerabilities ? ids.length > 0 : malwareIds.length > 0;
  if (!matters) return [];
  let advisories: Advisory[];
  try {
    if (vulnerabilities) {
      // Severity and fixed versions need the full advisories (a big answer for well-known packages).
      advisories = await advisoriesFor(ctx, facts.ecosystem, facts.name, facts.version);
    } else if (step1.malware) {
      // The reports say which versions they cover: no more requests.
      const version = facts.version;
      advisories = step1.malware
        .filter((r) => r.all || r.versions?.some((v) => sameVersion(facts.ecosystem, v, version)))
        .map((r) => ({ id: r.id, malware: true, ...(r.summary ? { summary: r.summary } : {}) }));
    } else {
      // Malware only: the ids for this version are enough, and that answer is ~100 times smaller.
      const [forVersion = []] = await advisoryIds(ctx, [{ ecosystem: facts.ecosystem, name: facts.name, version: facts.version }]);
      advisories = forVersion.filter(isMalwareId).map((id) => ({ id, malware: true }));
    }
  } catch (e) {
    const message = `OSV.dev lists ${malwareIds.length > 0 ? `malware reports (${malwareIds.slice(0, 3).join(', ')})` : 'advisories'} for this package, but could not say which versions (${errorOf(e)}).`;
    // Not knowing about holes the user never asked about isn't a reason to stop an agent.
    const severity = malwareIds.length > 0 ? 'block' : policy.staleVersions ? 'info' : 'warn';
    return [{ check: malwareIds.length > 0 ? 'malware' : 'vulnerabilities', severity, message }];
  }
  // An advisory with several ranges lists fixes older than this version too: only a newer one is a way out.
  const version = facts.version;
  const withNewerFixes = advisories.map(({ fixed, ...a }) => {
    const later = fixed?.filter((f) => newer(facts.ecosystem, f, version));
    return later?.length ? { ...a, fixed: later } : a;
  });
  return advisoryFindings(policy, version, withNewerFixes, malwareIds, facts.skippedNewer?.version);
}

const describeAdvisory = (a: Advisory): string => {
  const bits = [a.severity?.toLowerCase(), a.fixed ? `fixed in ${a.fixed.slice(0, 2).join(', ')}` : undefined].filter(Boolean);
  return `${a.id}${bits.length > 0 ? ` (${bits.join(', ')})` : ''}`;
};

/**
 * `inCooldown`: a newer version pkgsniff passed over for the cooldown. For an agent the hole is then
 * pkgsniff's choice, not the agent's, so a non-critical one is a note.
 */
export function advisoryFindings(policy: Policy, version: string, advisories: Advisory[], malwareIdsAnyVersion: string[] = [], inCooldown?: string): Finding[] {
  const findings: Finding[] = [];
  const malware = advisories.filter((a) => a.malware);
  if (policy.checks.has('malware')) {
    if (malware.length > 0) {
      const first = malware[0]!;
      findings.push({
        check: 'malware',
        severity: 'block',
        message: `Reported as malware on OSV.dev (${malware.map((a) => a.id).join(', ')})${first.summary ? `: ${first.summary}` : ''}.`,
      });
    } else if (malwareIdsAnyVersion.length > 0) {
      findings.push({
        check: 'malware',
        severity: 'info',
        message: `Other versions of this package were reported as malware (${malwareIdsAnyVersion.slice(0, 3).join(', ')}); ${version} is not listed.`,
      });
    }
  }
  // For an agent, only holes a newer release fixes: those mean it asked for an old version (stale-version check).
  const vulns = advisories.filter((a) => !a.malware && (!policy.staleVersions || a.fixed !== undefined));
  if (policy.checks.has('vulnerabilities') && vulns.length > 0) {
    const critical = vulns.filter((a) => a.severity === 'CRITICAL');
    const shown = [...critical, ...vulns.filter((a) => a.severity !== 'CRITICAL')].slice(0, 4).map(describeAdvisory);
    const more = vulns.length > shown.length ? ` and ${vulns.length - shown.length} more` : '';
    const cooling = policy.staleVersions && inCooldown !== undefined;
    findings.push({
      check: 'vulnerabilities',
      severity: critical.length > 0 ? 'block' : cooling ? 'info' : 'warn',
      message:
        `${vulns.length} known vulnerabilit${vulns.length === 1 ? 'y' : 'ies'} in ${version}: ${shown.join(', ')}${more}.` +
        (cooling
          ? ` ${inCooldown} is newer, but still in its cooldown.`
          : policy.staleVersions
            ? ' Ask for a fixed version (the newest is usually best).'
            : critical.length > 0
              ? ' Critical ones block; pick a fixed version.'
              : ''),
    });
  }
  return findings;
}
