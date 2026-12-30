// PyPI part of the collector. Index pages and Requires-Dist come from pypi.org. PyPI deletes
// malware outright, but its journal (XML-RPC changelog) keeps every upload and removal, so the
// releases it deleted are rebuilt from there: file names, upload times, when they went away.
// The journal is also the frame of new projects and releases. Download counts come from
// ClickHouse's public copy of PyPI's download log.
import { setTimeout as sleep } from 'node:timers/promises';
import { compareVersions, isPrerelease, parseVersion, versionKey } from '../../src/adapters/pep440.js';
import { normalizePypiName, previousPypiVersion, slimSimpleIndex } from '../../src/adapters/pypi.js';
import { DEFAULT_THRESHOLDS } from '../../src/types.js';
import { dayOf, weekBefore, type CaseSet } from '../replay.js';
import { get, getJson, mapLimit, sample } from './http.js';
import { MALICIOUS_WINDOW, type Attrition, type Collector, type Draft, type Labels } from './types.js';

const SIMPLE_RE = /^https:\/\/pypi\.org\/simple\/([^/]+)\/$/;
const JSON_RE = /^https:\/\/pypi\.org\/pypi\/([^/]+)\/([^/]+)\/json$/;
const SIMPLE_JSON = 'application/vnd.pypi.simple.v1+json';
const ECO = 'https://packages.ecosyste.ms/api/v1/registries/pypi.org/packages/';
const CLICKHOUSE = 'https://sql-clickhouse.clickhouse.com/?user=demo';
const XMLRPC = 'https://pypi.org/pypi';
/** hugovk/top-pypi-packages as of 2026-09-01 (the 2026-10-01 commit is empty). */
const TOP_PYPI_PIN = 'https://raw.githubusercontent.com/hugovk/top-pypi-packages/6becf8c3beba9593b55d0c312fcc3a113c822968/top-pypi-packages.min.json';
/** Flagged projects' journal is read from here on: a quarter before the malware window, for the history labels need. */
const JOURNAL_FROM = '2024-10-01T00:00:00Z';
// Without mirrors, as pypistats.org counts them (what pkgsniff reads): installer set and not a mirror.
const DOWNLOADS_FROM = "pypi.pypi_downloads_per_day_by_version_by_installer_by_type WHERE installer NOT IN ('', 'bandersnatch', 'z3c.pypimirror', 'Artifactory', 'devpi')";
const DOWNLOADS = 'clickhouse pypi_downloads_per_day_by_version_by_installer_by_type, mirrors left out as pypistats does';
const DAY = 86_400_000;

interface SimpleFile {
  filename?: string;
  'upload-time'?: string;
  'requires-python'?: string | null;
  yanked?: boolean | string;
  provenance?: string | null;
  size?: number;
  /** A rebuilt file: when it stopped being installable (for the replay to cut). */
  _removed?: string;
}
/** A PEP 691 page reduced to what slimSimpleIndex reads, plus version -> first upload (for cutPypi). */
interface SimpleDoc {
  name: string;
  versions: string[];
  files: SimpleFile[];
  _uploaded: Record<string, string>;
}
interface History {
  doc: SimpleDoc | null;
  /** versionKey of each version rebuilt from the journal -> when it stopped being installable, where known. */
  restored: Map<string, string | undefined>;
  /** Removals of releases uploaded before JOURNAL_FROM: until then they were live, but the doc lacks them. */
  lost: Event[];
  /** Gone or quarantined today and first uploaded before JOURNAL_FROM: its early releases are missing. */
  predates: boolean;
}
interface Event {
  name: string;
  version?: string;
  at: string;
  action: string;
}

const KEEP = ['filename', 'upload-time', 'requires-python', 'yanked', 'provenance', 'size'] as const;
const sql = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const iso = (t: string): string => new Date(t).toISOString();
const inWindow = (t: string, w: { from: string; to?: string }): boolean => Date.parse(t) >= Date.parse(w.from) && (w.to === undefined || Date.parse(t) < Date.parse(w.to));
const memo = <T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
  let p = cache.get(key);
  if (!p) cache.set(key, (p = load()));
  return p;
};

async function clickhouse<T>(query: string, fresh = false): Promise<T[]> {
  const got = await get(CLICKHOUSE, { post: `${query} FORMAT JSONCompact`, fresh });
  if (got.status !== 200) throw new Error(`ClickHouse: ${got.body.slice(0, 200)}`);
  return (JSON.parse(got.body) as { data: T[] }).data;
}

/** Downloads in the week before each day, summed from ClickHouse's daily counts (names are stored normalised). */
async function downloads(asks: Array<{ name: string; day: string }>): Promise<Array<number | null>> {
  if (asks.length === 0) return [];
  // The newest day may still be loading: only days before it count.
  const [[newest] = ['']] = await clickhouse<[string]>(`SELECT toString(max(date)) FROM ${DOWNLOADS_FROM} AND project = 'pip'`, true);
  const days = (day: string) => {
    const t = Date.parse(`${weekBefore(day).from}T00:00:00Z`);
    return Array.from({ length: 7 }, (_, i) => dayOf(new Date(t + i * DAY)));
  };
  const sums = new Map<string, number>();
  for (let i = 0; i < asks.length; i += 200) {
    const tuples = new Set(asks.slice(i, i + 200).flatMap((a) => days(a.day).map((d) => `(${sql(normalizePypiName(a.name))},'${d}')`)));
    const rows = await clickhouse<[string, string, string]>(
      `SELECT project, toString(date), sum(count) FROM ${DOWNLOADS_FROM} AND (project, date) IN (${[...tuples].join(',')}) GROUP BY project, date`,
    );
    for (const [p, d, n] of rows) sums.set(`${p} ${d}`, Number(n));
  }
  return asks.map((a) =>
    weekBefore(a.day).to >= newest ? null : days(a.day).reduce((s, d) => s + (sums.get(`${normalizePypiName(a.name)} ${d}`) ?? 0), 0),
  );
}

const PAGE = 50_000;
const EVENT_RE =
  /<value><array><data>\s*<value><string>([^<]*)<\/string><\/value>\s*<value>(?:<string>([^<]*)<\/string>|<nil\/>)<\/value>\s*<value><int>(\d+)<\/int><\/value>\s*<value><string>([^<]*)<\/string><\/value>\s*<value><int>(\d+)<\/int><\/value>/g;
const rpc = (method: string, params = '', fresh = method === 'changelog_last_serial') =>
  get(XMLRPC, {
    post: `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${params}</params></methodCall>`,
    accept: 'text/xml',
    headers: { 'content-type': 'text/xml' },
    fresh,
  });

const bounds = new Map<number, { first: number; last: number }>();
/**
 * Journal entries with serials in (k * PAGE, (k + 1) * PAGE] that `keep` wants: changelog_since_serial
 * answers 50,000 at a time. Pages are parsed again for each reader (from the disk cache): all of them
 * would not fit in memory.
 */
async function readPage(k: number, keep: (e: Event) => boolean): Promise<Event[]> {
  const call = (fresh?: boolean) => rpc('changelog_since_serial', `<param><value><int>${k * PAGE}</int></value></param>`, fresh);
  let { body } = await call();
  // A fault comes with HTTP 200 (and so is cached): ask again, fresh. PyPI allows 50 XML-RPC calls a minute.
  for (let tries = 1; body.includes('<fault>'); tries++) {
    if (tries > 3) throw new Error(`PyPI changelog: ${body.slice(0, 300)}`);
    await sleep(body.includes('TooManyRequests') ? 61_000 : 5_000);
    ({ body } = await call(true));
  }
  const events: Event[] = [];
  let first = Infinity;
  let last = Infinity;
  for (const [, name = '', version, ts = '', action = '', serial] of body.matchAll(EVENT_RE)) {
    if (Number(serial) > (k + 1) * PAGE) break; // the next page has these
    const t = Number(ts) * 1000;
    if (first === Infinity) first = t;
    last = t;
    const e: Event = { name, at: new Date(t).toISOString(), action, ...(version === undefined ? {} : { version }) };
    // A copy: matched substrings would keep the whole 14 MB page alive.
    if (keep(e)) events.push(structuredClone(e));
  }
  // Pages read are all complete: an empty one means the answer changed shape, not that nothing happened.
  if (first === Infinity) throw new Error(`PyPI changelog page ${k}: no entries parsed`);
  bounds.set(k, { first, last });
  return events;
}

const ends = new Map<string, Promise<number>>();
/** The newest complete page (the last one still grows). */
const lastPage = () =>
  memo(ends, 'end', async () => {
    const { body } = await rpc('changelog_last_serial');
    const serial = Number(/<int>(\d+)<\/int>/.exec(body)?.[1]);
    if (!Number.isInteger(serial)) throw new Error(`PyPI changelog_last_serial: ${body.slice(0, 300)}`);
    return Math.floor(serial / PAGE) - 1;
  });

/** The first page with entries at or after t. */
async function pageAt(t: string): Promise<number> {
  let lo = 0;
  let hi = await lastPage();
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (!bounds.has(mid)) await readPage(mid, () => false);
    if (bounds.get(mid)!.last < Date.parse(t)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The journal's entries from `from` (to `to`, or the newest complete page) that `keep` wants. */
async function journal(w: { from: string; to?: string }, keep: (e: Event) => boolean): Promise<{ events: Event[]; serials: string }> {
  const start = await pageAt(w.from);
  const end = w.to === undefined ? await lastPage() : await pageAt(w.to);
  const ks = Array.from({ length: end - start + 1 }, (_, i) => start + i);
  const events = (await mapLimit(ks, 1, (k) => readPage(k, (e) => inWindow(e.at, w) && keep(e)))).flat();
  return { events, serials: `${start * PAGE}..${(end + 1) * PAGE}` };
}

const flaggedJournals = new Map<string, Promise<Map<string, Event[]>>>();
/** Every journal entry about a flagged project since JOURNAL_FROM, by normalised name. */
const flaggedJournal = (labels: Labels) =>
  memo(flaggedJournals, 'flagged', async () => {
    const { events } = await journal({ from: JOURNAL_FROM }, (e) => labels.flagged('pypi', normalizePypiName(e.name)));
    const byName = new Map<string, Event[]>();
    for (const e of events) {
      const key = normalizePypiName(e.name);
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key)!.push(e);
    }
    return byName;
  });

const histories = new Map<string, Promise<History>>();
/** The project's index page; for a flagged project, with the releases PyPI deleted put back from the journal. */
const history = (name: string, labels: Labels): Promise<History> =>
  memo(histories, name, async () => {
    const raw = await getJson<{
      name?: string;
      versions?: string[];
      files?: Array<Record<string, unknown>>;
      'project-status'?: { status?: string };
    }>(`https://pypi.org/simple/${name}/`, {
      accept: SIMPLE_JSON,
    });
    const versions = [...(raw?.versions ?? [])];
    const files = (raw?.files ?? []).map((f) => Object.fromEntries(KEEP.filter((k) => k in f).map((k) => [k, f[k]])) as SimpleFile);
    // Versions with files today: a quarantined project lists versions without files.
    const live = new Set(Object.keys(slimSimpleIndex({ versions, files }).releases).map(versionKey));
    const listed = new Set(versions.map(versionKey));
    const rebuilt: Array<{ file: SimpleFile; key: string }> = [];
    const events = labels.flagged('pypi', name) ? ((await flaggedJournal(labels)).get(name) ?? []) : [];
    for (const [i, e] of events.entries()) {
      const file = /^add \S+ file (\S+)$/.exec(e.action)?.[1];
      if (file === undefined || e.version === undefined || live.has(versionKey(e.version))) continue;
      const key = versionKey(e.version);
      if (!listed.has(key)) versions.push(e.version);
      listed.add(key);
      // A rebuilt file stopped being installable when it, its release or the whole project was removed or quarantined.
      const gone = (x: Event, j: number) =>
        j > i &&
        (x.action === `remove file ${file}` ||
          x.action === 'remove project' ||
          x.action === 'project quarantined' ||
          (x.action === 'remove release' && x.version !== undefined && versionKey(x.version) === key));
      const removed = events.find(gone)?.at;
      rebuilt.push({ file: { filename: file, 'upload-time': e.at, ...(removed ? { _removed: removed } : {}) }, key });
    }
    // A release is gone once its last file is.
    const restored = new Map<string, string | undefined>();
    for (const { key } of rebuilt) {
      const stops = rebuilt.filter((r) => r.key === key).map((r) => r.file._removed);
      restored.set(key, stops.every((s) => s !== undefined) ? stops.sort().at(-1) : undefined);
    }
    // Uploads before JOURNAL_FROM aren't in the journal read (a project's first upload is its 'create').
    const have = new Set([...live, ...rebuilt.map((r) => r.key)]);
    const lost = events.filter((e) => e.action === 'remove release' && e.version !== undefined && !have.has(versionKey(e.version)));
    const predates = (raw === null || raw['project-status']?.status === 'quarantined') && !events.some((e) => e.action === 'create');
    if (raw === null && restored.size === 0) return { doc: null, restored, lost, predates };
    // Rebuilt files can't say whether they had attestations: without the key on any file, pkgsniff compares none (no invented "provenance lost").
    const kept = restored.size > 0 ? files.map(({ provenance: _, ...f }) => f) : files;
    const doc = { name: raw?.name ?? name, versions, files: [...kept, ...rebuilt.map((r) => r.file)] };
    const _uploaded: Record<string, string> = {};
    for (const [v, r] of Object.entries(slimSimpleIndex(doc).releases)) if (r.uploadedAt) _uploaded[v] = r.uploadedAt;
    return { doc: { ...doc, _uploaded }, restored, lost, predates };
  });

/**
 * Whether releases the doc lacks (uploaded before JOURNAL_FROM, removed after `version` came out) could change what
 * pkgsniff saw of it: the project's age, how long it had been quiet, the release before it, or a newer pick.
 */
function hides(doc: SimpleDoc, lost: Event[], version: string): boolean {
  const t = Date.parse(doc._uploaded[version]!);
  const missing = lost.filter((e) => Date.parse(e.at) > t);
  if (missing.length === 0) return false;
  const releases = Object.fromEntries(Object.entries(slimSimpleIndex(doc).releases).filter(([, r]) => r.uploadedAt !== undefined && Date.parse(r.uploadedAt) <= t));
  const others = Object.entries(releases).flatMap(([v, r]) => (v === version ? [] : [Date.parse(r.uploadedAt!)]));
  const previous = parseVersion(previousPypiVersion({ name: doc.name, releases }, version) ?? '');
  return (
    Math.min(...others) > t - DEFAULT_THRESHOLDS.establishedAgeDays * DAY ||
    Math.max(...others) < Date.parse(JOURNAL_FROM) ||
    missing.some((e) => {
      const v = parseVersion(e.version!);
      return !previous || !v || compareVersions(v, previous) >= 0;
    })
  );
}

/** /pypi/<name>/<version>/json reduced to Requires-Dist; a removed flagged release's from ecosyste.ms where it kept it. */
async function requiresDist(url: string, labels: Labels): Promise<{ doc: unknown; source: string }> {
  const [, name = '', version = ''] = JSON_RE.exec(url) ?? [];
  const live = await getJson<{ info?: { requires_dist?: unknown } }>(url);
  if (live) return { doc: { info: { requires_dist: live.info?.requires_dist ?? null } }, source: 'pypi' };
  const eco = labels.flagged('pypi', name)
    ? await getJson<{ metadata?: { packagetype?: string }; dependencies?: Array<{ package_name: string; requirements: string; kind: string }> }>(
        `${ECO}${name}/versions/${version}`,
      )
    : null;
  // A record ecosyste.ms never enriched (metadata holds only download_url) lists no dependencies whether or not it had any.
  if (!eco?.dependencies || (eco.dependencies.length === 0 && !eco.metadata?.packagetype)) return { doc: null, source: 'missing' };
  // ecosyste.ms splits a Requires-Dist line into name, specifier ('*' for none) and marker ('runtime' for none), except
  // that a marker of only extra == '<x>' (single quotes) comes back as the bare extra name (pyotp 2.9.0: 'test').
  const marker = (kind: string) => (kind === 'runtime' ? '' : /[=<>!~]|\sin\s/.test(kind) ? `; ${kind}` : `; extra == "${kind}"`);
  const lines = eco.dependencies.map((d) => `${d.package_name}${d.requirements === '*' ? '' : d.requirements}${marker(d.kind)}`);
  return { doc: { info: { requires_dist: lines } }, source: 'ecosyste.ms' };
}

const changelogs = new Map<string, Promise<{ events: Event[]; serials: string }>>();
/** Projects created and releases made in the window, from the journal (it lists removed ones too). */
const changelog = (w: { from: string; to: string }, action: 'create' | 'new release') =>
  memo(changelogs, `${action} ${w.from} ${w.to}`, () => journal(w, (e) => e.action === action));

/** Confirms candidates in order (a few at a time) until n are taken; a string is why one was dropped. */
async function pick<T>(items: T[], n: number, set: CaseSet, drop: Attrition, confirm: (item: T) => Promise<Draft | string>): Promise<Draft[]> {
  const out: Draft[] = [];
  for (let i = 0; i < items.length && out.length < n; i += 16) {
    for (const r of await mapLimit(items.slice(i, i + 16), 8, confirm)) {
      if (out.length >= n) break;
      if (typeof r === 'string') drop(set, r);
      else out.push(r);
    }
  }
  return out;
}

const legit = (set: CaseSet, name: string, version: string, at: string, frame: string): Draft => ({
  set,
  ecosystem: 'pypi',
  name,
  version,
  publishedAt: iso(at),
  sources: { frame, time: 'pypi upload-time', files: 'pypi', requires_dist: 'pypi', downloads: DOWNLOADS },
});

export const pypiCollector: Collector = {
  ecosystem: 'pypi',
  owns: (url) => SIMPLE_RE.test(url) || JSON_RE.test(url),
  nameOf: (url) => {
    const m = SIMPLE_RE.exec(url) ?? JSON_RE.exec(url);
    return m ? decodeURIComponent(m[1]!) : undefined;
  },

  async doc(url, labels) {
    const simple = SIMPLE_RE.exec(url);
    if (simple) return (await history(decodeURIComponent(simple[1]!), labels)).doc;
    return (await requiresDist(url, labels)).doc;
  },

  downloads,

  async malicious(entries, labels, drop) {
    const rows = (
      await mapLimit(entries, 4, async (e) => {
        const name = normalizePypiName(e.name);
        const { doc, restored, lost, predates } = await history(name, labels);
        if (!doc) return void drop('malicious', 'not on PyPI, and no uploads in its journal since 2024-10');
        const at = doc._uploaded;
        const byKey = new Map(Object.keys(at).map((v) => [versionKey(v), v]));
        const bad = (e.allVersions ? Object.keys(at) : e.versions.flatMap((v) => byKey.get(versionKey(v)) ?? [])).sort((a, b) => Date.parse(at[a]!) - Date.parse(at[b]!));
        const first = bad[0];
        if (first === undefined) return void drop('malicious', 'no publish time for any bad version');
        if (!e.incident && !inWindow(at[first]!, MALICIOUS_WINDOW)) return void drop('malicious', 'first bad version outside the window');
        // It would look younger than it was: a free age signal.
        if (predates) return void drop('malicious', 'gone or quarantined today and first uploaded before 2024-10: its early releases are missing');
        const badKeys = new Set([...bad, ...e.versions].map(versionKey));
        // A release the doc lacks (uploaded before JOURNAL_FROM, removed after the first bad one) was clean history then.
        const clean =
          Object.keys(at).find((v) => !badKeys.has(versionKey(v)) && Date.parse(at[v]!) <= Date.parse(at[first]!) - 30 * DAY) ??
          lost.find((l) => Date.parse(l.at) > Date.parse(at[first]!) && !badKeys.has(versionKey(l.version!)))?.version;
        return { e, name, doc, byKey, restored, lost, bad, first, clean };
      })
    ).filter((r) => r !== undefined);

    // As npm: a compromise needs a compromised label, a clean release 30+ days earlier and an audience.
    const asked = rows.filter((r) => r.clean !== undefined && !r.e.spam && r.e.hint === 'compromised');
    const counts = await downloads(asked.map((r) => ({ name: r.name, day: dayOf(new Date(r.doc._uploaded[r.first]!)) })));
    const weekly = new Map(asked.map((r, i) => [r, counts[i]]));

    const drafts: Draft[] = [];
    for (const r of rows) {
      const { e, name, doc, byKey, restored, lost, bad, first, clean } = r;
      const at = doc._uploaded;
      const dl = weekly.get(r);
      let set: CaseSet;
      if (e.spam) set = 'spam';
      // DataDog's "created" means every version is malicious: earlier ones are no clean history.
      else if (clean === undefined || e.hint === 'created') set = 'attacker-created';
      else if (e.hint !== 'compromised') {
        drop('malicious', 'unknown kind (clean release 30+ days before, no compromised label)');
        continue;
      } else if (dl === null || dl === undefined || dl < 100) {
        drop('compromised', 'under 100 weekly downloads before the first bad version');
        continue;
      } else set = 'compromised';
      const incident = e.incident ? byKey.get(versionKey(e.incident.version)) : undefined;
      if (e.incident && !incident) drop(set, `incident version not recoverable (${e.incident.title})`);
      const cleanAt = clean === undefined ? '' : (at[clean] ?? 'before 2024-10, removed since');
      const kind = `${e.hint ?? 'no label'}; ${clean ? `clean ${clean} at ${cleanAt}` : 'no clean release 30+ days before'}${dl === undefined ? '' : `; ${dl} downloads the week before`}`;
      const versions = new Set([...(set === 'compromised' ? bad.slice(0, 3) : [first]), ...(incident ? [incident] : [])]);
      for (const version of versions) {
        if (hides(doc, lost, version)) {
          drop(set, 'releases from before 2024-10 that were live then are missing and could change what pkgsniff saw');
          continue;
        }
        const requires = await requiresDist(`https://pypi.org/pypi/${name}/${encodeURIComponent(version)}/json`, labels);
        const gone = restored.has(versionKey(version));
        const removedAt = restored.get(versionKey(version));
        drafts.push({
          set,
          ecosystem: 'pypi',
          name,
          version,
          // In PyPI's spelling, as the picked version is: the report may say 1.0 for PyPI's 1.0.0.
          badVersions: e.allVersions ? Object.keys(at) : e.versions.map((v) => byKey.get(versionKey(v)) ?? v),
          publishedAt: iso(at[version]!),
          ...(removedAt ? { removedAt: iso(removedAt) } : {}),
          ...(version === incident ? { incident: e.incident!.title } : {}),
          sources: {
            time: gone ? 'pypi changelog' : 'pypi upload-time',
            files: gone ? 'pypi changelog (names and upload times; size missing)' : 'pypi',
            requires_dist: requires.source,
            ...(restored.size > 0 ? { provenance: 'missing: left out for the whole project (rebuilt releases carry none)' } : {}),
            removedAt: removedAt ? 'pypi changelog' : gone ? 'unknown' : 'still on pypi',
            kind,
            downloads: DOWNLOADS,
            // Kept and tagged, as npm and crates do: the score can leave them out.
            ...(e.probe ? { probe: 'dependency-confusion probe or pentest package (labels)' } : {}),
          },
        });
      }
    }
    return drafts;
  },

  async legitPopular(opts, labels, drop) {
    const list = await getJson<{ rows: Array<{ project: string; download_count: number }> }>(TOP_PYPI_PIN);
    if (!list?.rows?.length) throw new Error(`${TOP_PYPI_PIN}: no rows`);
    const top = new Set(list.rows.sort((a, b) => b.download_count - a.download_count).slice(0, 1000).map((r) => normalizePypiName(r.project)));
    const { events, serials } = await changelog(opts.window, 'new release');
    const seen = new Set<string>();
    const candidates: Array<{ name: string; version: string }> = [];
    for (const e of events) {
      const name = normalizePypiName(e.name);
      if (e.version === undefined || !top.has(name) || seen.has(`${name} ${versionKey(e.version)}`)) continue;
      seen.add(`${name} ${versionKey(e.version)}`);
      const v = parseVersion(e.version);
      if (!v) drop('legit-popular', 'not a PEP 440 version');
      else if (isPrerelease(v)) drop('legit-popular', 'pre-release');
      else candidates.push({ name, version: e.version });
    }
    const perPackage = new Map<string, number>();
    const capped = sample(candidates, candidates.length, opts.seed).filter((c) => {
      perPackage.set(c.name, (perPackage.get(c.name) ?? 0) + 1);
      return perPackage.get(c.name)! <= 2;
    });
    const frame = `top 1000 of ${TOP_PYPI_PIN}; releases from the pypi changelog, serials ${serials}`;
    return pick(capped, opts.n, 'legit-popular', drop, async ({ name, version }) => {
      if (labels.flagged('pypi', name)) return 'has a malware report: rebuilding its deleted releases strips provenance from every file, so its releases cannot be judged fairly';
      const { doc } = await history(name, labels);
      const release = doc ? Object.keys(doc._uploaded).find((v) => versionKey(v) === versionKey(version)) : undefined;
      if (!doc || release === undefined) return 'release gone from PyPI';
      if (!inWindow(doc._uploaded[release]!, opts.window)) return 'first upload outside the window';
      return legit('legit-popular', name, release, doc._uploaded[release]!, frame);
    });
  },

  async legitNew(opts, labels, drop) {
    const { events, serials } = await changelog(opts.window, 'create');
    // A project is created by its first upload, seconds before the upload's own time.
    const created = new Map<string, string>();
    for (const e of events) if (!created.has(normalizePypiName(e.name))) created.set(normalizePypiName(e.name), e.at);
    const names = [...created.keys()];
    const frame = `projects created in the window, from the pypi changelog, serials ${serials}`;
    return pick(sample(names, names.length, opts.seed), opts.n, 'legit-new', drop, async (name) => {
      if (labels.flagged('pypi', name)) return 'flagged';
      const { doc } = await history(name, labels);
      if (!doc) return 'gone from PyPI';
      const [first] = Object.entries(doc._uploaded).sort((a, b) => Date.parse(a[1]) - Date.parse(b[1]));
      if (!first) return 'no files';
      if (!inWindow(first[1], opts.window)) return 'first upload outside the window';
      // Removed since: the doc would show it younger than it was.
      if (Date.parse(first[1]) - Date.parse(created.get(name)!) > 3_600_000) return 'first release gone from PyPI';
      return legit('legit-new', name, first[0], first[1], frame);
    });
  },
};
