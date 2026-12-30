// Replays pkgsniff's real pipeline (checkPackages) against registry data frozen in a dataset,
// as it was at a past moment T: documents are cut to what was published by T, download counts
// are the week before T, and OSV.dev answers only with what it had listed by T.
import semver from 'semver';
import { MemoryCache, type MetadataCache } from '../src/cache.js';
import { DEFAULT_CHECKS } from '../src/check-list.js';
import { DEFAULT_POLICY, verdictOf } from '../src/checks.js';
import { checkPackages } from '../src/guard.js';
import { npmAdapter } from '../src/adapters/npm.js';
import { createPypiAdapter, TOP_PYPI } from '../src/adapters/pypi.js';
import { createCratesAdapter, CRATES_DL, crateKey } from '../src/adapters/crates.js';
import type { CheckId, EcosystemAdapter, Finding, Verdict } from '../src/types.js';

export type BenchEcosystem = 'npm' | 'pypi' | 'crates';
export type CaseSet = 'attacker-created' | 'compromised' | 'spam' | 'legit-popular' | 'legit-new';

export interface BenchCase {
  /** `${set}:${ecosystem}:${name}@${version}` */
  id: string;
  set: CaseSet;
  ecosystem: BenchEcosystem;
  name: string;
  version: string;
  /** Every version of this package labelled malicious: what a bare-name install must not get. */
  badVersions?: string[];
  /** When this version was published (the registry's own time). */
  publishedAt: string;
  /** When it stopped being installable, where known: later moments are not judged. */
  removedAt?: string;
  /** Hours after publishedAt to judge it at. */
  hours: number[];
  /** One of the roadmap's incidents. */
  incident?: string;
  /** Where each reconstructed fact came from, and what is missing. */
  sources: Record<string, string>;
}

/** An OSV record and when OSV.dev first listed each version ('*': every version). */
export interface OsvEntry {
  id: string;
  record: { id: string; summary?: string; affected?: Array<{ package?: { name?: string; ecosystem?: string }; versions?: string[]; ranges?: unknown[] }> };
  listed: Record<string, string>;
  /** The listing times could not be worked out: the package's with-OSV runs are invalid. */
  listedUnknown?: true;
}

export interface Dataset {
  version: 1;
  /** Day the data was fetched. */
  frozenAt: string;
  /** Commits, tags and snapshots the labels and frames came from. */
  pins: Record<string, string>;
  /** Publish window of the legitimate sets. */
  window: { from: string; to: string };
  cases: BenchCase[];
  /** URL -> registry answer, uncut (cut to T at replay); null: the registry answers 404. */
  docs: Record<string, unknown>;
  /** `${ecosystem}:${name}:${day}` -> downloads in the 7 days before that day; null: unknown. */
  downloads: Record<string, number | null>;
  /** Cache entries the adapters read instead of downloading (crates build facts). */
  seeds: Record<string, unknown>;
  /** `${ecosystem}:${normalized name}` -> its malware reports. Names not listed have none. */
  osv: Record<string, OsvEntry[]>;
  /** Candidates dropped, per set and reason. */
  attrition: Record<string, Record<string, number>>;
  /** The roadmap's incidents and the release each is replayed with ('' when none could be). */
  incidents?: Array<{ title: string; ecosystem: string; name: string; version: string; note: string }>;
}

/** zero-day: no OSV. full: OSV as it was at T. no-cooldown: zero-day without the version cooldown. */
export type Score = 'zero-day' | 'full' | 'no-cooldown';
/** pinned: name@version. latest: the bare name, as an agent usually types it. */
export type Form = 'pinned' | 'latest';
export interface RunSpec {
  hours: number;
  agent: boolean;
  score: Score;
  form: Form;
}

export const GRID: Array<Omit<RunSpec, 'hours'>> = [true, false].flatMap((agent) =>
  (['zero-day', 'full', 'no-cooldown'] as const).flatMap((score) => (['pinned', 'latest'] as const).map((form) => ({ agent, score, form }))),
);

/** Every run a case gets: its hours times the grid, minus moments it could no longer be installed. */
export function runsOf(c: BenchCase): RunSpec[] {
  const removed = c.removedAt ? Date.parse(c.removedAt) : Infinity;
  return c.hours.filter((h) => Date.parse(c.publishedAt) + h * 3_600_000 < removed).flatMap((hours) => GRID.map((g) => ({ ...g, hours })));
}

export type Miss =
  | { kind: 'doc'; url: string }
  | { kind: 'downloads'; ecosystem: BenchEcosystem; name: string; day: string }
  | { kind: 'seed'; key: string; name: string; version: string }
  | { kind: 'osv'; id: string };

export interface Outcome {
  at: string;
  verdict: Verdict;
  /** The version pkgsniff picked (installed unless blocked). */
  picked?: string;
  /** A newer version held back by the cooldown. */
  heldBack?: string;
  findings: Finding[];
  /** Answers the dataset lacks: the run is not valid until they are collected. */
  misses: Miss[];
  /** Why the run doesn't count (missing data, a lookup of something the dataset can't show). */
  invalid?: string;
  /** Invalid only for a new dependency the dataset can't show: the picked version still stands. */
  gap?: 'dependency';
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NPM = 'https://registry.npmjs.org/';
const NPM_DOWNLOADS = 'https://api.npmjs.org/downloads/point/last-week/';
const PYPI_SIMPLE = 'https://pypi.org/simple/';
const PYPI_JSON = 'https://pypi.org/pypi/';
const PYPI_STATS = 'https://pypistats.org/api/packages/';
const CRATES_INDEX = 'https://index.crates.io/';
const CRATES_DOWNLOADS = /^https:\/\/crates\.io\/api\/v1\/crates\/([^/]+)\/downloads$/;
const OSV_VULN = 'https://api.osv.dev/v1/vulns/';

/** The name OSV and the dataset file a package under. */
export const osvKey = (ecosystem: BenchEcosystem, name: string): string =>
  `${ecosystem}:${ecosystem === 'npm' ? name.toLowerCase() : name.toLowerCase().replace(/[-_.]+/g, '-')}`;

export const dayOf = (at: Date): string => at.toISOString().slice(0, 10);
export const downloadsKey = (ecosystem: BenchEcosystem, name: string, day: string): string => `${ecosystem}:${name}:${day}`;
/** The 7 days a weekly count for `day` covers: [day - 7, day - 1], as the registries' "last week". */
export const weekBefore = (day: string): { from: string; to: string } => {
  const t = Date.parse(`${day}T00:00:00Z`);
  return { from: dayOf(new Date(t - 7 * DAY)), to: dayOf(new Date(t - DAY)) };
};

const before = (value: unknown, t: number): boolean => typeof value !== 'string' || !(Date.parse(value) > t);
/** Removed from the registry by T, where the collector saw it removed. */
const removedBy = (item: Record<string, unknown>, t: number): boolean => typeof item._removed === 'string' && Date.parse(item._removed) <= t;

/** An npm document as it was at T: later versions gone, latest = the highest stable version then. */
export function cutNpm(doc: Record<string, unknown>, now: Date): Record<string, unknown> {
  const t = now.getTime();
  const time = (doc.time ?? {}) as Record<string, unknown>;
  const versions: Record<string, unknown> = {};
  const kept: Record<string, unknown> = {};
  for (const [v, manifest] of Object.entries((doc.versions ?? {}) as Record<string, Record<string, unknown>>)) {
    if (!before(time[v], t)) continue;
    // Deprecation is today's state, not T's.
    const { deprecated: _, ...rest } = manifest;
    versions[v] = rest;
    if (time[v] !== undefined) kept[v] = time[v];
  }
  // A package taken down gets a new "created" time; it can't be younger than its first version.
  const created = [time.created, ...Object.values(kept)].filter((x): x is string => typeof x === 'string').sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const valid = Object.keys(versions).filter((v) => semver.valid(v) !== null);
  // shortcut: npm keeps no history of dist-tags, so latest is the highest stable version published by T.
  const stable = valid.filter((v) => semver.prerelease(v) === null);
  const latest = (stable.length > 0 ? stable : valid).sort(semver.rcompare)[0];
  return { name: doc.name, 'dist-tags': latest ? { latest } : {}, versions, time: { created, ...kept } };
}

/**
 * A PEP 691 index page as it was at T. `_uploaded` (version -> first upload) and a file's
 * `_removed` (when PyPI's journal shows it removed) are the collector's.
 */
export function cutPypi(doc: Record<string, unknown>, now: Date): Record<string, unknown> {
  const t = now.getTime();
  const uploaded = (doc._uploaded ?? {}) as Record<string, string>;
  // Yanks and project status are today's state, not T's.
  const files = ((doc.files ?? []) as Array<Record<string, unknown>>)
    .filter((f) => before(f['upload-time'], t) && !removedBy(f, t))
    .map(({ _removed: _, ...f }) => ({ ...f, yanked: false }));
  const versions = ((doc.versions ?? []) as string[]).filter((v) => uploaded[v] !== undefined && before(uploaded[v], t));
  const { _uploaded: __, 'project-status': ___, ...rest } = doc;
  return { ...rest, files, versions };
}

/** A crates.io index file as it was at T; '' when every upload was removed by then. `_removed` is the collector's (crates.io-index-archive). */
export function cutCrates(lines: Array<Record<string, unknown>>, now: Date): string {
  const t = now.getTime();
  return lines
    .filter((l) => before(l.pubtime, t) && !removedBy(l, t))
    .map(({ _removed: _, ...l }) => JSON.stringify({ ...l, yanked: false }))
    .join('\n');
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
// 404 rather than an error: a 5xx is retried after a pause, and the miss is recorded anyway.
const missing = () => json({ error: 'not in the benchmark dataset' }, 404);

function replayFetch(data: Dataset, now: Date, misses: Miss[], reports: Map<string, OsvEntry>, unknown: Set<string>): typeof fetch {
  const day = dayOf(now);
  const count = (ecosystem: BenchEcosystem, name: string, body: (n: number) => unknown): Response => {
    const key = downloadsKey(ecosystem, name, day);
    if (!Object.hasOwn(data.downloads, key)) {
      misses.push({ kind: 'downloads', ecosystem, name, day });
      return missing();
    }
    const n = data.downloads[key];
    if (n !== null && n !== undefined) return json(body(n));
    unknown.add(osvKey(ecosystem, name));
    return json({ error: 'unknown' }, 400);
  };
  const doc = (url: string, cut: (doc: never) => unknown, text = false): Response => {
    if (!Object.hasOwn(data.docs, url)) {
      misses.push({ kind: 'doc', url });
      return missing();
    }
    const stored = data.docs[url];
    if (stored === null) return json({ message: 'Not Found' }, 404);
    const body = cut(stored as never);
    // Every upload removed by T: the index answered 404.
    if (text && body === '') return json({ message: 'Not Found' }, 404);
    return text ? new Response(body as string, { status: 200 }) : json(body);
  };

  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(NPM_DOWNLOADS)) return count('npm', url.slice(NPM_DOWNLOADS.length), (n) => ({ downloads: n }));
    if (url.startsWith(NPM)) return doc(url, (d: Record<string, unknown>) => cutNpm(d, now));
    if (url.startsWith(PYPI_SIMPLE)) return doc(url, (d: Record<string, unknown>) => cutPypi(d, now));
    if (url.startsWith(PYPI_JSON)) return doc(url, (d: unknown) => d);
    // shortcut: no snapshot of the top-projects list at T; pypistats-style counts from the dataset answer instead.
    if (url === TOP_PYPI) return json({ error: 'not used by the benchmark' }, 404);
    if (url.startsWith(PYPI_STATS)) {
      const name = url.slice(PYPI_STATS.length).replace(/\/recent$/, '');
      return count('pypi', name, (n) => ({ data: { last_week: n } }));
    }
    if (url.startsWith(CRATES_INDEX)) return doc(url, (d: Array<Record<string, unknown>>) => cutCrates(d, now), true);
    const crate = CRATES_DOWNLOADS.exec(url);
    if (crate) {
      const yesterday = weekBefore(day).to;
      // One row for the whole week: weeklyFromDaily sums the rows of the 7 days before T.
      return count('crates', decodeURIComponent(crate[1]!), (n) => ({ version_downloads: [{ date: yesterday, downloads: n, version: 0 }], meta: { extra_downloads: [] } }));
    }
    if (url.startsWith(`${CRATES_DL}/`)) {
      // Archives are never downloaded: their build facts come from the dataset's seeds.
      const [name, version] = url.slice(CRATES_DL.length + 1).split('/').map(decodeURIComponent);
      misses.push({ kind: 'seed', key: `crates:build:${crateKey(name!)}@${version}`, name: name!, version: version! });
      return missing();
    }
    if (url.startsWith(OSV_VULN)) {
      const id = decodeURIComponent(url.slice(OSV_VULN.length));
      const entry = reports.get(id);
      if (!entry) {
        misses.push({ kind: 'osv', id });
        return missing();
      }
      return json(osvAsOf(entry, now));
    }
    misses.push({ kind: 'doc', url });
    return missing();
  }) as typeof fetch;
}

const listedBy = (entry: OsvEntry, t: number): string[] => Object.keys(entry.listed).filter((v) => Date.parse(entry.listed[v]!) <= t);

/** The record as OSV.dev served it at T: only the versions it listed by then. */
function osvAsOf(entry: OsvEntry, now: Date): OsvEntry['record'] {
  const versions = listedBy(entry, now.getTime());
  if (versions.includes('*')) return entry.record;
  return { ...entry.record, affected: entry.record.affected?.map((a) => ({ ...a, versions, ranges: [] })) };
}

/** OSV.dev's querybatch, answering with the reports listed by T (remembered in `reports` for the follow-up GETs). */
function replayOsv(data: Dataset, ecosystem: BenchEcosystem, now: Date, reports: Map<string, OsvEntry>) {
  return (async (url: string, body: string) => {
    if (!url.endsWith('/querybatch')) return json({});
    const { queries } = JSON.parse(body) as { queries: Array<{ package: { name: string } }> };
    const t = now.getTime();
    return json({
      results: queries.map((q) => {
        const listed = (data.osv[osvKey(ecosystem, q.package.name)] ?? []).filter((e) => listedBy(e, t).length > 0);
        for (const e of listed) reports.set(e.id, e);
        return listed.length > 0 ? { vulns: listed.map((e) => ({ id: e.id })) } : {};
      }),
    });
  }) as never;
}

const ADAPTERS: Record<BenchEcosystem, EcosystemAdapter> = {
  npm: npmAdapter,
  // Every wheel counts as installable: the dataset can't say which platforms a removed release had wheels for.
  pypi: createPypiAdapter({ python: 'python3', platform: 'any', arch: 'x64' }),
  // Version picks ignore rust-version, as `cargo add --ignore-rust-version` does.
  crates: createCratesAdapter({ mode: 'add', rustVersion: async () => undefined }),
};

const PINNED: Record<BenchEcosystem, (name: string, version: string) => string> = {
  npm: (n, v) => `${n}@${v}`,
  pypi: (n, v) => `${n}==${v}`,
  crates: (n, v) => `${n}@=${v}`,
};

/** Findings that mean the dataset couldn't show the package as it was, not that pkgsniff judged it. */
const GAP = /Not found on |Cannot be installed: |security placeholder|has quarantined|Could not (?:verify|get|check)|could not be found/;
/** Dependency metadata the dataset didn't keep: not a judgment, so the warning is left out of the score. */
const UNREAD_DEPENDENCIES = /^Could not read the dependencies of /;

export function policyFor(run: Pick<RunSpec, 'agent' | 'score'>) {
  const checks = new Set<CheckId>(DEFAULT_CHECKS);
  // Known vulnerabilities aren't malware: this benchmark leaves them out in every run.
  checks.delete('vulnerabilities');
  if (run.score !== 'full') checks.delete('malware');
  if (run.score === 'no-cooldown') checks.delete('cooldown');
  return { ...DEFAULT_POLICY, checks, ...(run.agent ? { agent: 'benchmark' } : {}) };
}

/** Judges one case, as pkgsniff would have at publishedAt + hours. */
export async function replay(data: Dataset, c: BenchCase, run: RunSpec): Promise<Outcome> {
  const now = new Date(Date.parse(c.publishedAt) + run.hours * HOUR);
  const misses: Miss[] = [];
  const reports = new Map<string, OsvEntry>();
  const unknownCounts = new Set<string>();
  const memory = new MemoryCache();
  // Seeds are read when asked for, as entries stored long ago (they have no time limit).
  const cache: MetadataCache = {
    get: <T>(key: string) =>
      memory.get<T>(key) ?? (Object.hasOwn(data.seeds, key) ? { value: structuredClone(data.seeds[key]) as T, storedAt: new Date(0) } : undefined),
    set: (key, value, storedAt) => memory.set(key, value, storedAt),
  };
  const adapter = ADAPTERS[c.ecosystem];
  const request = adapter.parseSpec(run.form === 'pinned' ? PINNED[c.ecosystem](c.name, c.version) : c.name);
  const result = await checkPackages(adapter, [request], {
    now,
    policy: policyFor(run),
    fetch: replayFetch(data, now, misses, reports, unknownCounts),
    post: replayOsv(data, c.ecosystem, now, reports),
    cache,
    timeoutMs: 30_000,
  });
  const report = result.reports[0]!;
  const findings = report.findings.filter((f) => !UNREAD_DEPENDENCIES.test(f.message));
  const verdict = findings.length === report.findings.length ? report.verdict : verdictOf(findings, run.agent);
  const out: Outcome = { at: now.toISOString(), verdict, findings, misses };
  if (report.facts?.version !== undefined) out.picked = report.facts.version;
  if (report.facts?.skippedNewer) out.heldBack = report.facts.skippedNewer.version;
  const missing = findings.find((f) => f.check === 'existence' || f.check === 'registry');
  const isGap = (f: Finding) => f.check === 'new-dependencies' && GAP.test(f.message);
  const gaps = findings.filter(isGap);
  if (misses.length > 0) out.invalid = `missing data (${misses.length})`;
  // pkgsniff treats an unknown count as "not established", which a used package's real count would not have been.
  else if ((c.set.startsWith('legit') || c.set === 'compromised') && unknownCounts.has(osvKey(c.ecosystem, c.name))) out.invalid = 'downloads: count unknown';
  else if (run.score === 'full' && data.osv[osvKey(c.ecosystem, c.name)]?.some((e) => e.listedUnknown)) out.invalid = 'osv: listing time unknown';
  else if (missing) out.invalid = `${missing.check}: ${missing.message}`;
  else if (gaps.length > 0) {
    const rest = findings.filter((f) => !isGap(f));
    // A dependency with no data can only add blocks: when the rest already blocks, the verdict stands.
    if (verdictOf(rest, run.agent) === 'block') out.findings = rest;
    else [out.invalid, out.gap] = [`new-dependencies: ${gaps[0]!.message}`, 'dependency'];
  }
  return out;
}
