// crates.io: the sparse index (live, or rebuilt from rust-lang/crates.io-index-archive for removed
// releases), daily download counts, and build facts from crates.io's version metadata instead of
// the .crate archive. Never downloads an archive.
import { execFileSync } from 'node:child_process';
import { CRATES_API, CRATES_INDEX, cargoRange, crateKey, indexPath, type BuildInfo } from '../../src/adapters/crates.js';
import { cratesExtended } from '../../src/data/crates-extended.js';
import { prerelease, satisfies, valid } from '../../src/semver.js';
import { dayOf, weekBefore, type CaseSet } from '../replay.js';
import { get, getJson, mapLimit, sample } from './http.js';
import { MALICIOUS_WINDOW, type Attrition, type Collector, type Draft, type Labels, type MaliciousEntry } from './types.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ARCHIVE = 'rust-lang/crates.io-index-archive';
/** crates.io's /downloads answers for the last 90 days; the oldest is only whole if fetched today. */
const API_DAYS = 89;
const YOUNG = Date.parse('2026-06-01T00:00:00Z');
const FROM_API = 'crates.io API version metadata (notable_files, lib_links, crate_size)';
const API_DOWNLOADS = 'crates.io daily downloads API (its 90 days), static.crates.io version-downloads archive for days before them';

interface IndexDep {
  name: string;
  req: string;
  kind?: string;
  package?: string;
  registry?: string;
}
/** An index line with the fields pkgsniff's adapter reads, plus links (for build facts) and when the archive saw it removed. */
interface IndexLine {
  name: string;
  vers: string;
  deps: IndexDep[];
  yanked: boolean;
  cksum?: string;
  rust_version?: string;
  pubtime?: string;
  links?: string;
  _removed?: string;
}

interface ApiVersion {
  id: number;
  num: string;
  crate_size?: number | null;
  lib_links?: string | null;
  notable_files?: { build?: { path?: string }; lib?: { is_proc_macro?: boolean } } | null;
  audit_actions?: Array<{ action: string; time: string }>;
}
interface Row {
  date: string;
  downloads: number;
}

const once = <T>(cache: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> => {
  let p = cache.get(key);
  if (!p) cache.set(key, (p = make()));
  return p;
};
const str = (x: unknown): x is string => typeof x === 'string';
const time = (l: IndexLine): number => (l.pubtime ? Date.parse(l.pubtime) : Number.NaN);
const within = (t: number, w: { from: string; to: string }): boolean => t >= Date.parse(w.from) && t < Date.parse(w.to);
/** The spellings pkgsniff asks the index for. */
const variants = (name: string): string[] => {
  const n = name.toLowerCase();
  return [...new Set([n, n.replace(/-/g, '_'), n.replace(/_/g, '-')])];
};

function parseIndex(text: string): IndexLine[] {
  return text
    .split('\n')
    .filter((raw) => raw.trim() !== '')
    .map((raw) => {
      const e = JSON.parse(raw) as Record<string, unknown>;
      const line: IndexLine = { name: String(e.name), vers: String(e.vers), deps: [], yanked: e.yanked === true };
      for (const d of (Array.isArray(e.deps) ? e.deps : []) as Array<Record<string, unknown>>) {
        const dep: IndexDep = { name: String(d.name), req: String(d.req) };
        if (str(d.kind)) dep.kind = d.kind;
        if (str(d.package)) dep.package = d.package;
        if (str(d.registry)) dep.registry = d.registry;
        line.deps.push(dep);
      }
      if (str(e.cksum)) line.cksum = e.cksum;
      if (str(e.rust_version)) line.rust_version = e.rust_version;
      if (str(e.pubtime)) line.pubtime = e.pubtime;
      if (str(e.links)) line.links = e.links;
      return line;
    });
}

const lives = new Map<string, Promise<IndexLine[] | null>>();
/** Today's index file for one spelling; null when that spelling isn't registered. */
const liveIndex = (name: string) =>
  once(lives, indexPath(name), async () => {
    const got = await get(`${CRATES_INDEX}/${indexPath(name)}`, { accept: 'text/plain' });
    return got.status === 200 ? parseIndex(got.body) : null;
  });

const apis = new Map<string, Promise<{ crate?: { created_at?: string }; versions: ApiVersion[] } | null>>();
const crateApi = (name: string) => once(apis, name.toLowerCase(), () => getJson(`${CRATES_API}/${encodeURIComponent(name)}`));

const counts = new Map<string, Promise<{ version_downloads: Row[]; meta?: { extra_downloads?: Row[] } } | null>>();
const dailyApi = (name: string) => once(counts, name.toLowerCase(), () => getJson(`${CRATES_API}/${encodeURIComponent(name)}/downloads`));

let token: string | undefined;
function github<T>(path: string): Promise<T | null> {
  // Authenticated: the anonymous limit (60 an hour) is far too low to walk the archive.
  token ??=
    process.env.GITHUB_TOKEN ??
    (() => {
      try {
        return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
      } catch {
        return '';
      }
    })();
  return getJson<T>(`https://api.github.com/${path}`, {
    accept: 'application/vnd.github+json',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

let branches: Promise<string[]> | undefined;
/** Archive branches newest first, back to the first that can hold a release from the malicious window. */
const snapshots = () =>
  (branches ??= github<Array<{ name: string }>>(`repos/${ARCHIVE}/branches?per_page=100`).then((list) =>
    (list ?? [])
      .map((b) => b.name)
      .filter((n) => /^snapshot-\d{4}-\d{2}-\d{2}$/.test(n) && n.slice(9) >= MALICIOUS_WINDOW.from.slice(0, 10))
      .sort()
      .reverse(),
  ));

/** One upload: crates.io lets a version number be reused once the first upload is removed. */
const uploadOf = (l: IndexLine): string => `${l.vers}|${l.cksum ?? ''}`;

interface Archived {
  /** By upload. */
  lines: Map<string, IndexLine>;
  /** When each upload left the index, and the commit that removed it. */
  removed: Map<string, { at: string; commit: string }>;
  /** Uploads dated by the commit that added them: the index had no pubtime then. */
  dated: Set<string>;
  branches: string[];
}

/**
 * The index file's history from the archive: each snapshot branch holds the commits between two
 * squashes of the index, its root holding the whole file. Walks branches newest first, until
 * the lines seen are `enough`.
 */
async function archive(names: string[], enough: (lines: IndexLine[]) => boolean): Promise<Archived | undefined> {
  const states: Array<{ at: string; commit: string; root: boolean; lines: IndexLine[] }> = [];
  const walked: string[] = [];
  let paths = names.map(indexPath);
  for (const branch of await snapshots()) {
    for (const path of paths) {
      // shortcut: one page (100 commits) per branch, plenty for one crate between two squashes.
      const commits = (await github<Array<{ sha: string; parents: unknown[]; commit: { committer: { date: string } } }>>(`repos/${ARCHIVE}/commits?sha=${branch}&path=${path}&per_page=100`)) ?? [];
      if (commits.length === 0) continue;
      paths = [path]; // the registered spelling
      walked.push(branch);
      states.push(
        // Oldest first, so commits made in the same second keep their order through the sort below.
        ...(await mapLimit(commits.reverse(), 8, async (c) => {
          // A deletion commit has no file: nothing is left in the index.
          const got = await get(`https://raw.githubusercontent.com/${ARCHIVE}/${c.sha}/${path}`, { accept: 'text/plain' });
          return { at: c.commit.committer.date, commit: c.sha, root: c.parents.length === 0, lines: got.status === 200 ? parseIndex(got.body) : [] };
        })),
      );
      break;
    }
    if (states.length > 0 && enough(states.flatMap((s) => s.lines))) break;
  }
  if (states.length === 0) return undefined;
  states.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const lines = new Map<string, IndexLine>();
  const removed: Archived['removed'] = new Map();
  const dated = new Set<string>();
  let present = new Set<string>();
  for (const s of states) {
    const now = new Set(s.lines.map(uploadOf));
    for (const l of s.lines) {
      const u = uploadOf(l);
      if (lines.has(u)) continue;
      // Older lines have no pubtime: the commit that added one is its publish (a squash root is not).
      const date = l.pubtime === undefined && !s.root;
      lines.set(u, date ? { ...l, pubtime: s.at } : l);
      if (date) dated.add(u);
    }
    for (const u of present) if (!now.has(u) && !removed.has(u)) removed.set(u, { at: s.at, commit: s.commit });
    present = now;
  }
  return { lines, removed, dated, branches: walked };
}

interface History {
  /** The registered spelling. */
  name: string;
  /** Oldest first. Lines the archive saw removed carry `_removed`. */
  lines: IndexLine[];
  live: boolean;
  /** Uploads only the archive has. */
  archived: ReadonlySet<string>;
  removed: Archived['removed'];
  dated: ReadonlySet<string>;
  source: string;
}

const histories = new Map<string, Promise<History | undefined>>();
/**
 * Every upload a crate has had: today's index, plus what the archive has of a deleted crate or of
 * `want` versions not in today's index as published by `until`.
 */
const history = (name: string, want: readonly string[] = [], until = Infinity) =>
  once(histories, `${crateKey(name)}|${want.join(',')}|${until}`, async (): Promise<History | undefined> => {
    const spellings = variants(name);
    const found = await Promise.all(spellings.map(liveIndex));
    const at = found.findIndex((l) => l !== null);
    const live = found[at] ?? null;
    const enough = (more: IndexLine[]) => {
      const all = [...(live ?? []), ...more];
      return want.length === 0 ? all.length > 0 : want.every((v) => all.some((l) => l.vers === v && !(time(l) > until)));
    };
    const old = enough([]) ? undefined : await archive(live ? [spellings[at]!] : spellings, enough);
    if (!live && !old) return undefined;
    const lines = new Map((live ?? []).map((l) => [uploadOf(l), l]));
    const archived = new Set<string>();
    for (const [u, l] of old?.lines ?? []) {
      if (lines.has(u)) continue;
      const gone = old!.removed.get(u);
      lines.set(u, gone ? { ...l, _removed: gone.at } : l);
      archived.add(u);
    }
    const all = [...lines.values()].sort((a, b) => time(a) - time(b));
    return {
      name: all.at(-1)!.name,
      lines: all,
      live: live !== null,
      archived,
      removed: old?.removed ?? new Map(),
      dated: old?.dated ?? new Set(),
      source: old ? `${live ? 'index.crates.io + ' : ''}${ARCHIVE} ${old.branches.join(', ')}` : 'index.crates.io',
    };
  });

/** pkgsniff's BuildInfo from crates.io's own reading of the archive (matched inspectCrate on 47 of 47 legit releases). */
function buildFromApi(v: ApiVersion): BuildInfo {
  if (!v.notable_files) throw new Error(`crates.io has no file facts for ${v.num}`);
  const info: BuildInfo = { procMacro: v.notable_files.lib?.is_proc_macro === true };
  if (v.notable_files.build?.path) info.buildScript = v.notable_files.build.path;
  if (v.lib_links) info.links = v.lib_links;
  if (typeof v.crate_size === 'number') info.size = v.crate_size;
  return info;
}

/** A removed release has only its index line: a build script is inferred (Cargo requires one for links); proc-macro and size are unknown. */
function buildFromIndex(l: IndexLine): BuildInfo {
  const info: BuildInfo = { procMacro: false };
  if (l.links !== undefined) {
    info.buildScript = 'build.rs (inferred from links)';
    info.links = l.links;
  } else if (l.deps.some((d) => d.kind === 'build')) info.buildScript = 'build.rs (inferred from build-dependencies)';
  return info;
}

const apiFrom = () => dayOf(new Date(Date.now() - API_DAYS * DAY));
const daysOf = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); dayOf(new Date(t)) <= to; t += DAY) out.push(dayOf(new Date(t)));
  return out;
};

/** A removed crate's counts are gone: 0 for a week that ended before its first release, else unknown. */
async function deletedWeekly(name: string, to: string): Promise<number | null> {
  const first = (await history(name))?.lines[0]?.pubtime;
  return first !== undefined && to < first.slice(0, 10) ? 0 : null;
}

let warned = false;
/**
 * Downloads in the week before each day, day by day: crates.io's API where its answer covers the
 * day, the daily version-downloads archive before that (live versions only: removed versions have
 * no id left). A day in neither is unknown.
 */
async function weekly(asks: ReadonlyArray<{ name: string; day: string }>, labels?: Labels): Promise<Array<number | null>> {
  const today = dayOf(new Date());
  const out: Array<number | null> = asks.map(() => null);
  const old: Array<{ i: number; ids: Set<number>; days: string[]; legit: boolean }> = [];
  await mapLimit(asks, 4, async ({ name, day }, i) => {
    const { from, to } = weekBefore(day);
    if (to >= today) return;
    const body = await dailyApi(name);
    if (!body) {
      out[i] = await deletedWeekly(name, to);
      return;
    }
    const rows = [...body.version_downloads, ...(body.meta?.extra_downloads ?? [])];
    // A cached answer covers the 90 days before it was fetched, which can start before today's 90.
    const start = rows.reduce((d, r) => (r.date < d ? r.date : d), apiFrom());
    // shortcut: days after a cached answer was fetched count as 0, upgrade (fetch time from http.ts) if an asked week can end after the cache was filled.
    out[i] = rows.reduce((n, r) => (r.date >= from && r.date <= to ? n + r.downloads : n), 0);
    if (from >= start) return;
    const api = await crateApi(name);
    // A new crate has no rows before its first download, but nothing to count before it existed either.
    const born = api?.crate?.created_at?.slice(0, 10) ?? '';
    const days = daysOf(from, to).filter((d) => d < start && d >= born);
    if (!api) out[i] = await deletedWeekly(name, to);
    else if (days.length > 0) old.push({ i, ids: new Set(api.versions.map((v) => v.id)), days, legit: labels?.flagged('crates', name) === false });
  });
  // One pass over each day's file (~4 MB) for every count that needs it.
  for (const day of [...new Set(old.flatMap((a) => a.days))].sort()) {
    const need = old.filter((a) => a.days.includes(day));
    const got = await get(`https://static.crates.io/archive/version-downloads/${day}.csv`, { accept: 'text/csv' });
    if (got.status !== 200) {
      for (const a of need) out[a.i] = null;
      if (!warned && need.some((a) => a.legit)) {
        warned = true;
        console.warn(`crates downloads: ${day} is in neither crates.io's API answers nor static.crates.io's archive; weeks of unflagged crates over it are unknown (pkgsniff fails closed on them)`);
      }
      continue;
    }
    for (const row of got.body.split('\n')) {
      const comma = row.indexOf(',');
      const id = Number(row.slice(0, comma));
      for (const a of need) {
        const n = out[a.i];
        if (n != null && a.ids.has(id)) out[a.i] = n + Number(row.slice(comma + 1));
      }
    }
  }
  return out;
}

/** A day past the first OSV listing (reports are often dated to the day): the reported uploads were published by then. */
const untilOf = (e: MaliciousEntry): number => Math.min(...e.osv.flatMap((o) => Object.values(o.listed).map(Date.parse)).filter(Number.isFinite)) + DAY;
/** A flagged crate's history as its report names it. */
const reported = (e: MaliciousEntry) => history(e.name, e.allVersions ? [] : e.versions, untilOf(e));

/** The crates.io dependencies a line builds with (not dev, not other registries), as pkgsniff's adapter reads them. */
const buildDeps = (l: IndexLine | undefined): IndexDep[] => (l?.deps ?? []).filter((d) => d.kind !== 'dev' && !d.registry);
const depKey = (d: IndexDep): string => crateKey(d.package ?? d.name);

/** When the last upload matching a dependency's requirement left the index, where the archive shows it. */
async function leftIndex(dep: IndexDep): Promise<{ name: string; at: string; commit: string } | undefined> {
  const range = cargoRange(dep.req, 'add');
  const h = range === undefined ? undefined : await history(dep.package ?? dep.name);
  const matching = h?.lines.filter((l) => satisfies(l.vers, range!)) ?? [];
  const gone = matching.map((l) => h!.removed.get(uploadOf(l))).filter((g) => g !== undefined);
  // One still in the index, or removed after the last archive snapshot: no known removal.
  // shortcut: a live crate's removed uploads aren't looked up in the archive, upgrade if a new dependency is a removed release of a crate still on crates.io.
  if (matching.length === 0 || gone.length < matching.length) return undefined;
  return { name: h!.name, ...gone.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]! };
}

async function casesOf(e: MaliciousEntry, drop: Attrition): Promise<Draft[]> {
  const skip = (set: string, reason: string): Draft[] => (drop(set, reason), []);
  // A report always comes after the release it names.
  if (!e.incident && untilOf(e) - DAY < Date.parse(MALICIOUS_WINDOW.from)) return skip('malicious', 'reported before the window');
  const h = await reported(e);
  if (!h) return skip('malicious', 'no index history (live or archived)');
  // The first upload of each number: a reuse after a removal is a later release.
  const at = new Map<string, IndexLine>();
  for (const l of h.lines) if (!at.has(l.vers)) at.set(l.vers, l);
  const bad = (e.allVersions ? [...at.keys()] : e.versions.filter((v) => at.has(v))).sort((a, b) => time(at.get(a)!) - time(at.get(b)!));
  const first = at.get(bad[0] ?? '');
  if (!first) return skip('malicious', 'reported versions not in the index history');
  const t = time(first);
  if (Number.isNaN(t)) return skip('malicious', 'no publish time');
  if (!e.incident && !within(t, MALICIOUS_WINDOW)) return skip('malicious', 'first malicious release outside the window');

  const clean = h.lines.filter((l) => !bad.includes(l.vers) && time(l) <= t - 30 * DAY).at(-1);
  let set: CaseSet;
  let kind: string;
  if (e.spam) [set, kind] = ['spam', 'labels: spam'];
  else if (e.hint === 'compromised' && clean) {
    const [n] = await weekly([{ name: h.name, day: dayOf(new Date(t)) }]);
    if (n == null) return skip('compromised', 'downloads before the attack unknown');
    // As npm and PyPI: a compromised label on a package nobody used is neither set.
    if (n < 100) return skip('compromised', 'under 100 weekly downloads before the first bad version');
    set = 'compromised';
    kind = `compromised hint; clean ${clean.vers} published ${clean.pubtime}; ${n} downloads in the week before`;
  } else if (e.hint === undefined && clean) return skip('malicious', 'unknown kind');
  else [set, kind] = ['attacker-created', e.hint === 'created' ? 'labels: every version malicious' : 'no clean release 30+ days older'];

  const versions = bad.slice(0, set === 'compromised' ? 3 : 1);
  if (e.incident && !versions.includes(e.incident.version)) {
    if (at.has(e.incident.version)) versions.push(e.incident.version);
    else drop(set, 'incident version not in the index history');
  }
  const api = h.live ? await crateApi(h.name) : null;
  const unseen = e.versions.filter((v) => !at.has(v));
  return Promise.all(versions.map(async (v) => {
    const line = at.get(v)!;
    const gone = h.removed.get(uploadOf(line));
    const archived = h.archived.has(uploadOf(line));
    // shortcut: only this version's own yank is dated (as its removal); other releases replay unyanked, upgrade if a yanked clean release changes a bare-name verdict.
    const yank = archived ? undefined : api?.versions.find((x) => x.num === v)?.audit_actions?.find((a) => a.action === 'yank')?.time;
    // Cargo can't resolve a release once a dependency it adds over the clean one has nothing left in the index.
    const had = new Set(buildDeps(h.lines.filter((l) => !bad.includes(l.vers) && time(l) < time(line)).at(-1)).map(depKey));
    const dep = (await Promise.all(buildDeps(line).filter((d) => !had.has(depKey(d))).map(leftIndex)))
      .filter((x) => x !== undefined)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
    const removedAt = [gone?.at, yank, dep?.at].filter(str).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    const sources: Record<string, string> = {
      index: h.source,
      publishedAt: h.dated.has(uploadOf(line)) ? `time of the ${ARCHIVE} commit that added it (no pubtime in the index then)` : `index pubtime (${archived ? ARCHIVE : 'index.crates.io'})`,
      removedAt:
        dep && removedAt === dep.at
          ? `new dependency ${dep.name} left the index at ${dep.at} (${ARCHIVE} commit ${dep.commit.slice(0, 12)})`
          : gone
            ? `left the index in ${ARCHIVE} commit ${gone.commit.slice(0, 12)}`
            : yank
              ? 'yanked (crates.io API audit_actions)'
              : archived || !h.live
                ? 'unknown (removed after the last archive snapshot)'
                : 'still on crates.io',
      build: archived ? 'missing: build script inferred from the archived index line (build-dependencies, links); proc-macro unknown (taken as false); size unknown' : FROM_API,
      downloads: !h.live
        ? 'deleted crate: 0 for a week that ended before its first release, else unknown'
        : weekBefore(dayOf(new Date(t + HOUR))).from >= apiFrom()
          ? API_DOWNLOADS
          : `static.crates.io version-downloads archive${h.archived.size > 0 ? ' (removed versions not counted)' : ''}`,
      kind,
    };
    if (e.probe) sources.probe = 'dependency-confusion probe or pentest package (labels)';
    if (unseen.length > 0) sources.versions = `reported but not in the index history: ${unseen.join(', ')}`;
    const d: Draft = { set, ecosystem: 'crates', name: h.name, version: v, badVersions: bad, publishedAt: line.pubtime!, sources };
    if (removedAt) d.removedAt = removedAt;
    if (e.incident?.version === v) d.incident = e.incident.title;
    return d;
  }));
}

const legit = (set: 'legit-popular' | 'legit-new', l: IndexLine, frame: string): Draft => ({
  set,
  ecosystem: 'crates',
  name: l.name,
  version: l.vers,
  publishedAt: l.pubtime!,
  sources: { index: 'index.crates.io', publishedAt: 'index pubtime', build: FROM_API, downloads: API_DOWNLOADS, frame },
});

export const cratesCollector: Collector = {
  ecosystem: 'crates',
  owns: (url) => url.startsWith(`${CRATES_INDEX}/`),
  nameOf: (url) => (url.startsWith(`${CRATES_INDEX}/`) ? url.slice(url.lastIndexOf('/') + 1) : undefined),

  async doc(url, labels) {
    const name = url.slice(url.lastIndexOf('/') + 1);
    const live = await liveIndex(name);
    if (!labels.flagged('crates', name)) return live;
    const entry = await labels.entry('crates', name);
    const h = entry ? await reported(entry) : undefined;
    // Other spellings of a flagged crate stay unregistered.
    return h && h.name.toLowerCase() === name.toLowerCase() ? h.lines : live;
  },

  downloads: weekly,

  async seed(name, version, labels) {
    const v = (await crateApi(name))?.versions.find((x) => x.num === version);
    const entry = labels.flagged('crates', name) ? await labels.entry('crates', name) : undefined;
    const uploads = (entry ? await reported(entry) : undefined)?.lines.filter((l) => l.vers === version) ?? [];
    // A number reused after a removal: the facts are the removed (reported) upload's. shortcut: one seed per version, so later replays of the reuse get them too.
    if (v && uploads.length < 2) return buildFromApi(v);
    const line = uploads[0] ?? (await history(name, [version]))?.lines.find((l) => l.vers === version);
    if (!line) throw new Error(`no build facts for ${name} ${version}: not in the crates.io API or the index archive`);
    return buildFromIndex(line);
  },

  async malicious(entries, _labels, drop) {
    const drafts: Draft[] = [];
    for (const e of entries) drafts.push(...(await casesOf(e, drop)));
    return drafts;
  },

  async legitPopular(opts, labels, drop) {
    const names = [...cratesExtended()];
    const indexes = await mapLimit(names, 8, liveIndex);
    const pool: Draft[] = [];
    for (const [i, name] of names.entries()) {
      const lines = indexes[i];
      if (!lines) drop('legit-popular', 'not on crates.io');
      else if (labels.flagged('crates', name)) drop('legit-popular', 'has a malware report');
      else if (Math.min(...lines.map(time)) > YOUNG) drop('legit-popular', 'first published after 2026-06-01');
      else {
        const fresh = lines.filter((l) => within(time(l), opts.window));
        const stable = fresh.filter((l) => valid(l.vers) !== null && prerelease(l.vers) === null);
        if (stable.length < fresh.length) drop('legit-popular', 'prerelease', fresh.length - stable.length);
        if (stable.length > 2) drop('legit-popular', 'over 2 releases per crate', stable.length - 2);
        for (const l of sample(stable, 2, opts.seed + i)) pool.push(legit('legit-popular', l, 'src/data/crates-extended.ts (crates.io all-time downloads, 2026-12-11)'));
      }
    }
    return sample(pool, opts.n, opts.seed);
  },

  async legitNew(opts, labels, drop) {
    const from = Date.parse(opts.window.from);
    const names: string[] = [];
    // Newest first; an (undocumented) seek token, base64 of [created_at µs, id], starts at the window's end.
    let seek = Buffer.from(JSON.stringify([Date.parse(opts.window.to) * 1000, 99_999_999])).toString('base64url');
    for (;;) {
      const page = await getJson<{ crates: Array<{ name: string; created_at: string }>; meta: { next_page?: string | null } }>(`${CRATES_API}?sort=new&per_page=100&seek=${seek}`);
      const crates = page?.crates ?? [];
      names.push(...crates.filter((c) => Date.parse(c.created_at) >= from).map((c) => c.name));
      const next = page?.meta.next_page ? new URLSearchParams(page.meta.next_page.slice(1)).get('seek') : null;
      if (!next || crates.length === 0 || Date.parse(crates.at(-1)!.created_at) < from) break;
      seek = next;
    }
    const drafts: Draft[] = [];
    for (const name of sample(names, names.length, opts.seed)) {
      if (drafts.length === opts.n) break;
      if (labels.flagged('crates', name)) {
        drop('legit-new', 'has a malware report');
        continue;
      }
      const first = (await liveIndex(name))?.reduce<IndexLine | undefined>((a, b) => (a && time(a) <= time(b) ? a : b), undefined);
      if (!first) drop('legit-new', 'gone from crates.io');
      else if (!within(time(first), opts.window)) drop('legit-new', 'first release outside the window');
      else drafts.push(legit('legit-new', first, 'crates.io /api/v1/crates?sort=new, first version'));
    }
    return drafts;
  },
};
