// npm: packuments from the registry (removed malicious releases rebuilt from ecosyste.ms), weekly
// downloads from api.npmjs.org, and the npm cases of every set. Metadata only: never a tarball.
import semver from 'semver';
import { releaseHistory, resolveNpmVersion, slimPackument, type Packument } from '../../src/adapters/npm.js';
import { cooldownOf } from '../../src/adapters/shared.js';
import { cutNpm, dayOf, policyFor, weekBefore, type CaseSet } from '../replay.js';
import { get, getJson, mapLimit, sample } from './http.js';
import { HOURS, MALICIOUS_WINDOW, type Attrition, type Collector, type Draft, type Labels, type LegitOptions, type MaliciousEntry } from './types.js';

type Manifest = NonNullable<Packument['versions']>[string];
type Window = { from: string; to: string };

interface EcoVersion {
  number: string;
  published_at: string | null;
  metadata?: Manifest | null;
  dependencies?: Array<{ package_name: string; requirements: string; kind: string }>;
}
interface EcoPackage {
  name: string;
  first_release_published_at: string | null;
}

interface Loaded {
  doc: Packument | null;
  /** Where the publish times came from: npm's time map, or ecosyste.ms when npm kept none. */
  timesFrom: 'registry time map' | 'ecosyste.ms published_at';
  /** Versions whose manifest isn't the registry's. */
  rebuilt: Record<string, 'ecosyste.ms' | 'ecosyste.ms (dependencies only)' | 'missing'>;
  /** When npm took the package down: its security placeholder, or the unpublish. */
  removedAt?: string;
  removedFrom?: string;
}

const REGISTRY = 'https://registry.npmjs.org/';
const DOWNLOADS = 'https://api.npmjs.org/downloads/point/';
const ECOSYSTEMS = 'https://packages.ecosyste.ms/api/v1/registries/npmjs.org/packages';
// npm-high-impact 1.13.0 (2026-06-08) predates the window: no survivorship from later popularity.
const FRAME = 'https://raw.githubusercontent.com/wooorm/npm-high-impact/1.13.0/lib/top-download.js';
const FRAME_SIZE = 1000;
const NEW_PAGES = 30;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const META = new Set(['created', 'modified', 'unpublished']);
const UNRECORDED = 'not recorded (benchmark stand-in)';
const PLACEHOLDER = /^0\.0\.1-security/;
// npm's staged publishing reserves a new name with this version first: not a release anyone installs.
const STAGED = '0.0.0-stage';
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const DEP_MAPS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;
// ecosyste.ms dependency kinds (it keeps no peer dependencies, and no gypfile).
const KINDS: Record<string, (typeof DEP_MAPS)[number]> = { runtime: 'dependencies', optional: 'optionalDependencies' };

const urlOf = (name: string) => REGISTRY + name.replace('/', '%2F');
const nameOf = (url: string) => (url.startsWith(REGISTRY) ? decodeURIComponent(url.slice(REGISTRY.length)) : undefined);
const inside = (at: unknown, w: Window) => typeof at === 'string' && Date.parse(at) >= Date.parse(w.from) && Date.parse(at) < Date.parse(w.to);
const scopeOf = (name: string) => (name.startsWith('@') ? name.split('/')[0] : undefined);

/** version -> publish time, without created/modified/unpublished. */
const versionTimes = (time: Record<string, unknown> = {}): Record<string, string> =>
  Object.fromEntries(Object.entries(time).filter((e): e is [string, string] => !META.has(e[0]) && typeof e[1] === 'string'));

/** A manifest cut to what src/adapters/npm.ts reads, in the registry's shape (slimPackument's output isn't its input). */
function reduce(m: Manifest): Manifest {
  const out: Manifest = {};
  const scripts: Record<string, string> = {};
  for (const key of INSTALL_SCRIPTS) {
    const script = m.scripts?.[key];
    if (typeof script === 'string') scripts[key] = script;
  }
  if (Object.keys(scripts).length > 0) out.scripts = scripts;
  if (m.gypfile === true) out.gypfile = true;
  if (/security holding package/i.test(String(m.description ?? ''))) out.description = 'security holding package';
  if (typeof m._npmUser?.name === 'string') out._npmUser = { name: m._npmUser.name };
  const dist: NonNullable<Manifest['dist']> = {};
  if (m.dist?.attestations) dist.attestations = { url: (m.dist.attestations as { url?: unknown }).url };
  if (typeof m.dist?.unpackedSize === 'number') dist.unpackedSize = m.dist.unpackedSize;
  if (Object.keys(dist).length > 0) out.dist = dist;
  for (const key of DEP_MAPS) {
    const deps = m[key];
    if (deps && Object.keys(deps).length > 0) out[key] = deps;
  }
  return out;
}

function fromEcosystems(r: EcoVersion): Manifest {
  const m: Manifest = { ...r.metadata };
  for (const d of r.dependencies ?? []) {
    const key = KINDS[d.kind.toLowerCase()];
    if (key) (m[key] ??= {})[d.package_name] = d.requirements;
  }
  return reduce(m);
}

const ecoUrl = (name: string, rest = '') => `${ECOSYSTEMS}/${encodeURIComponent(name)}${rest}`;

/** Publish times of every version ecosyste.ms recorded, for a package npm deleted outright. */
async function ecosystemsTimes(name: string): Promise<Record<string, string>> {
  const times: Record<string, string> = {};
  for (let page = 1; ; page++) {
    const list = await getJson<EcoVersion[]>(ecoUrl(name, `/versions?per_page=100&page=${page}`));
    for (const r of list ?? []) if (r.published_at) times[r.number] = new Date(r.published_at).toISOString();
    if (!list || list.length < 100) return times;
  }
}

async function fetchPackument(name: string, labels: Labels): Promise<Loaded> {
  const raw = await getJson<Packument>(urlOf(name));
  const versions: Record<string, Manifest> = {};
  for (const [v, m] of Object.entries(raw?.versions ?? {})) versions[v] = reduce(m);
  let times = versionTimes(raw?.time);
  let timesFrom: Loaded['timesFrom'] = 'registry time map';
  const rebuilt: Loaded['rebuilt'] = {};
  if (labels.flagged('npm', name)) {
    // npm keeps the times of removed releases but drops their manifests; a deleted package keeps nothing.
    if (Object.keys(times).length === 0) {
      times = await ecosystemsTimes(name);
      timesFrom = 'ecosyste.ms published_at';
    }
    const entry = await labels.entry('npm', name);
    // In a package that is still up, other missing versions were unpublished for their own reasons,
    // maybe years before (nx 9999.0.1): only the reported ones were there at T.
    const live = Object.keys(versions).some((v) => !PLACEHOLDER.test(v));
    const lost = Object.keys(times).filter(
      (v) => !versions[v] && !PLACEHOLDER.test(v) && v !== STAGED && (!live || entry?.allVersions === true || entry?.versions.includes(v) === true),
    );
    const records = await mapLimit(lost, 2, (v) => getJson<EcoVersion>(ecoUrl(name, `/versions/${encodeURIComponent(v)}`)));
    lost.forEach((v, i) => {
      const r = records[i];
      const m = r ? fromEcosystems(r) : {};
      rebuilt[v] = !r ? 'missing' : r.metadata?.dist ? 'ecosyste.ms' : 'ecosyste.ms (dependencies only)';
      // Unrecorded provenance must not read as "provenance dropped" (a catch from missing data):
      // marked attested, the provenance check stays silent and the release can only be missed.
      versions[v] = rebuilt[v] === 'ecosyste.ms' ? m : { ...m, dist: { ...m.dist, attestations: { url: UNRECORDED } } };
    });
  }
  if (raw === null && Object.keys(versions).length === 0) return { doc: null, timesFrom, rebuilt };
  const created = raw?.time?.created;
  const doc: Packument = { name, 'dist-tags': raw?.['dist-tags'] ?? {}, versions, time: { ...(typeof created === 'string' && { created }), ...times } };
  const placeholder = Object.keys(times).filter((v) => PLACEHOLDER.test(v)).map((v) => times[v]!).sort()[0];
  const removedAt = placeholder ?? (raw?.time?.unpublished as { time?: string } | undefined)?.time;
  const removedFrom = placeholder ? 'registry time map (first 0.0.1-security placeholder)' : 'registry time.unpublished';
  return { doc, timesFrom, rebuilt, ...(removedAt && { removedAt, removedFrom }) };
}

const loaded = new Map<string, Promise<Loaded>>();
function load(name: string, labels: Labels): Promise<Loaded> {
  let p = loaded.get(name);
  if (!p) loaded.set(name, (p = fetchPackument(name, labels)));
  return p;
}

/** Whether a version's manifest is the registry's or a full ecosyste.ms record (undefined: no version). */
const recordedIn = (rebuilt: Loaded['rebuilt']) => (v: string | undefined) => v === undefined || rebuilt[v] === undefined || rebuilt[v] === 'ecosyste.ms';

/** The release v is compared with at each judged moment (the takeover checks diff the two). */
function previousAt(doc: Packument, v: string, hours: number[]): Array<string | undefined> {
  const at = Date.parse(String(doc.time?.[v]));
  return hours.map((h) => releaseHistory(slimPackument(cutNpm({ ...doc }, new Date(at + h * HOUR)) as Packument), v).previous?.version);
}

const COOLDOWN = cooldownOf(policyFor({ agent: true, score: 'zero-day' }));
/** What a bare-name install picks at each judged moment of v under the cooldown: an older release while v is fresh. */
function fallbackAt(doc: Packument, v: string, hours: number[]): Array<string | undefined> {
  const at = Date.parse(String(doc.time?.[v]));
  return hours.map((h) => {
    const now = new Date(at + h * HOUR);
    return resolveNpmVersion(slimPackument(cutNpm({ ...doc }, now) as Packument), 'latest', now, COOLDOWN).version;
  });
}

/**
 * Downloads in the week before each day. A name npm's counter doesn't know reads 0 when it is a
 * flagged package (it existed; npm counts nothing for a deleted one), otherwise null.
 */
async function downloads(asks: Array<{ name: string; day: string }>, labels?: Labels): Promise<Array<number | null>> {
  const jobs: Array<{ day: string; names: string[] }> = [];
  for (const day of new Set(asks.map((a) => a.day))) {
    const names = [...new Set(asks.filter((a) => a.day === day).map((a) => a.name))].sort();
    // Bulk lookups take up to 128 unscoped names; scoped ones must be asked alone.
    const plain = names.filter((n) => !n.startsWith('@'));
    for (let i = 0; i < plain.length; i += 128) jobs.push({ day, names: plain.slice(i, i + 128) });
    for (const n of names.filter((n) => n.startsWith('@'))) jobs.push({ day, names: [n] });
  }
  const counts = new Map<string, number>();
  await mapLimit(jobs, 4, async ({ day, names }) => {
    const { from, to } = weekBefore(day);
    const body = await getJson<Record<string, unknown>>(`${DOWNLOADS}${from}:${to}/${names.join(',')}`);
    for (const name of names) {
      const hit = (names.length === 1 ? body : body?.[name]) as { downloads?: unknown } | null | undefined;
      if (typeof hit?.downloads === 'number') counts.set(`${day} ${name}`, hit.downloads);
    }
  });
  return asks.map(({ name, day }) => counts.get(`${day} ${name}`) ?? (labels?.flagged('npm', name) ? 0 : null));
}

async function casesOf(e: MaliciousEntry, labels: Labels, drop: Attrition): Promise<Draft[]> {
  const { doc, timesFrom, rebuilt, removedAt, removedFrom } = await load(e.name, labels);
  if (!doc) return (drop('malicious', 'npm: gone from the registry and ecosyste.ms'), []);
  const time = versionTimes(doc.time);
  const versions = Object.keys(time).filter((v) => !PLACEHOLDER.test(v) && v !== STAGED);
  const named = e.allVersions ? [...new Set([...versions, ...e.versions])] : e.versions;
  const at = (v: string) => Date.parse(time[v]!);
  // Never time.created: npm resets it on takedown.
  const bad = named.filter((v) => time[v] !== undefined).sort((a, b) => at(a) - at(b));
  const first = bad[0];
  if (first === undefined) return (drop('malicious', 'npm: no publish time for any bad version'), []);
  if (!e.incident && !inside(time[first], MALICIOUS_WINDOW)) return (drop('malicious', 'npm: first bad version outside the window'), []);

  // DataDog's "created" means every version is malicious: earlier ones are no clean history.
  const history = e.hint !== 'created' && versions.some((v) => !named.includes(v) && at(v) <= at(first) - 30 * DAY);
  let set: CaseSet;
  let weekly: number | null | undefined;
  if (e.spam) set = 'spam';
  else if (!history) set = 'attacker-created';
  else if (e.hint !== 'compromised') return (drop('malicious', 'npm: unknown kind (clean releases 30+ days before, no compromised label)'), []);
  else {
    [weekly] = await downloads([{ name: e.name, day: dayOf(new Date(at(first))) }], labels);
    if (weekly === null || weekly === undefined || weekly < 100) return (drop('compromised', 'npm: under 100 weekly downloads before the first bad version'), []);
    set = 'compromised';
  }

  const recorded = recordedIn(rebuilt);
  // An unrecorded manifest before the release would invent signals (new install script, new dependencies).
  const comparable = (v: string) => previousAt(doc, v, HOURS.malicious).every(recorded);
  const unfair = 'npm: the release before it has no recorded manifest';
  const picked: string[] = [];
  for (const v of bad) {
    if (picked.length === (set === 'compromised' ? 3 : 1)) break;
    if (comparable(v)) picked.push(v);
    else drop(set, unfair);
  }
  if (e.incident && !picked.includes(e.incident.version)) {
    if (time[e.incident.version] === undefined) drop(set, 'npm: incident version has no publish time');
    else if (!comparable(e.incident.version)) drop(set, `${unfair} (incident)`);
    else picked.push(e.incident.version);
  }
  const deleted = timesFrom === 'ecosyste.ms published_at';
  for (const v of picked) if (rebuilt[v] === 'missing') drop(set, 'npm gap (case kept): manifest not recoverable, judged with an empty one');
  // shortcut: a pulled release with no removal time is judged at its first moment only, upgrade if a source of per-version unpublish times turns up.
  const pulledUnknown = (v: string) => rebuilt[v] !== undefined && !removedAt;
  return picked.map((v) => ({
    set,
    ecosystem: 'npm',
    name: e.name,
    version: v,
    badVersions: named,
    publishedAt: time[v]!,
    ...(removedAt && { removedAt }),
    ...(pulledUnknown(v) && { hours: HOURS.malicious.slice(0, 1) }),
    ...(e.incident?.version === v && { incident: e.incident.title }),
    sources: {
      time: timesFrom,
      manifest: rebuilt[v] ?? 'registry',
      removedAt: removedFrom ?? (pulledUnknown(v) ? 'unknown (npm keeps no unpublish time for single versions)' : 'still on npm'),
      ...(!recorded(v) && { provenance: 'not recorded: marked attested so the provenance check stays silent' }),
      downloads: weekly !== undefined ? `api.npmjs.org (${weekly} in the week before the first bad version)` : deleted ? 'api.npmjs.org (keeps no counts for a deleted package)' : 'api.npmjs.org',
      ...(e.probe && { probe: 'yes' }),
    },
  }));
}

/** Keeps at most 2 releases per package and 5 per scope, in the given order. */
function capped<T extends { name: string }>(items: T[], set: CaseSet, drop: Attrition): T[] {
  const per = new Map<string, number>();
  const bump = (key: string) => per.set(key, (per.get(key) ?? 0) + 1);
  return items.filter((r) => {
    const scope = scopeOf(r.name);
    if ((per.get(r.name) ?? 0) >= 2) return (drop(set, 'npm: over 2 releases per package'), false);
    if (scope && (per.get(scope) ?? 0) >= 5) return (drop(set, 'npm: over 5 releases per scope'), false);
    bump(r.name);
    if (scope) bump(scope);
    return true;
  });
}

async function legitPopular(opts: LegitOptions, labels: Labels, drop: Attrition): Promise<Draft[]> {
  const set = 'legit-popular';
  const frame = await get(FRAME);
  if (frame.status !== 200) throw new Error(`${FRAME}: HTTP ${frame.status}`);
  // A JS module exporting an array of quoted names: read, never evaluated.
  const names = [...frame.body.matchAll(/^\s*'([^'\\]+)',?$/gm)].map((m) => m[1]!).slice(0, FRAME_SIZE);
  if (names.length < FRAME_SIZE) throw new Error(`${FRAME}: only ${names.length} names parsed`);
  const releases = (
    await mapLimit(names, 8, async (name) => {
      const entry = labels.flagged('npm', name) ? await labels.entry('npm', name) : undefined;
      if (entry?.allVersions) return (drop(set, 'npm: package flagged (every version)'), []);
      const { doc, rebuilt } = await load(name, labels);
      if (!doc) return (drop(set, 'npm: package gone from the registry'), []);
      const recorded = recordedIn(rebuilt);
      // A reported release before it may or may not have been pulled by T: not a history pkgsniff surely saw.
      const fair = (v: string | undefined) => recorded(v) && (v === undefined || entry?.versions.includes(v) !== true);
      const found: Array<{ name: string; version: string; publishedAt: string }> = [];
      for (const [version, publishedAt] of Object.entries(versionTimes(doc.time))) {
        if (!inside(publishedAt, opts.window)) continue;
        if (entry?.versions.includes(version)) drop(set, 'npm: release reported malicious');
        else if (!doc.versions?.[version] || rebuilt[version]) drop(set, 'npm: release unpublished since');
        else if (semver.valid(version) === null || semver.prerelease(version) !== null) drop(set, 'npm: prerelease');
        else if (!previousAt(doc, version, HOURS[set]).every(fair)) drop(set, 'npm: release before it reported malicious or unrecorded');
        // A bare-name install falls back to an older release under the cooldown, and the score counts a block there as a false alarm on this one.
        else if (!fallbackAt(doc, version, HOURS[set]).every(fair)) drop(set, 'npm: cooldown falls back to a release reported malicious or unrecorded');
        else found.push({ name, version, publishedAt });
      }
      if (found.length === 0) drop(set, 'npm: package with no stable release in the window');
      return found;
    })
  ).flat();
  const kept = capped(sample(releases, releases.length, opts.seed), set, drop);
  if (kept.length > opts.n) drop(set, 'npm: not sampled', kept.length - opts.n);
  return kept.slice(0, opts.n).map((r) => ({
    set,
    ecosystem: 'npm',
    ...r,
    sources: { time: 'registry time map', manifest: 'registry', frame: `npm-high-impact@1.13.0 top-download, first ${FRAME_SIZE}` },
  }));
}

/** A brand-new package as the registry shows it today: its first version, or why it doesn't qualify. */
async function firstRelease(name: string, w: Window, labels: Labels, drop: Attrition): Promise<Draft | undefined> {
  const set = 'legit-new';
  const { doc } = await load(name, labels);
  if (!doc) return void drop(set, 'npm: gone from the registry');
  const all = Object.entries(versionTimes(doc.time));
  if (all.some(([v]) => PLACEHOLDER.test(v))) return void drop(set, 'npm: security placeholder');
  const times = all.filter(([v]) => v !== STAGED).sort((a, b) => Date.parse(a[1]) - Date.parse(b[1]));
  const [version, publishedAt] = times[0] ?? [];
  if (version === undefined || publishedAt === undefined) return void drop(set, 'npm: no versions besides a staged placeholder');
  if (!inside(publishedAt, w)) return void drop(set, 'npm: first version outside the window (registry)');
  if (!doc.versions?.[version]) return void drop(set, 'npm: first version unpublished');
  return { set, ecosystem: 'npm', name, version, publishedAt, sources: { time: 'registry time map', manifest: 'registry', frame: 'ecosyste.ms npm packages by ingestion time' } };
}

async function legitNew(opts: LegitOptions, labels: Labels, drop: Attrition): Promise<Draft[]> {
  const set = 'legit-new';
  const { from, to } = opts.window;
  const page = (n: number) => getJson<EcoPackage[]>(`${ECOSYSTEMS}?created_after=${from}&created_before=${to}&sort=created_at&order=asc&per_page=100&page=${n}`);
  // ~35 pages a day: find the last page (double, then bisect) and read a seeded sample of pages.
  let lo = 1;
  let hi = 2;
  while ((await page(hi))?.length) [lo, hi] = [hi, hi * 2];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((await page(mid))?.length) lo = mid;
    else hi = mid;
  }
  const pages = sample(Array.from({ length: lo }, (_, i) => i + 1), NEW_PAGES, opts.seed).sort((a, b) => a - b);
  const listed = (await mapLimit(pages, 2, page)).flatMap((p) => p ?? []);
  // created_at is when ecosyste.ms ingested it: the first release must be in the window too.
  const candidates = listed.filter((p) => {
    if (!inside(p.first_release_published_at, opts.window)) return (drop(set, 'npm: first release outside the window (ecosyste.ms)'), false);
    if (labels.flagged('npm', p.name)) return (drop(set, 'npm: package flagged'), false);
    return true;
  });
  const order = sample(candidates, candidates.length, opts.seed);
  const out: Draft[] = [];
  let checked = 0;
  while (checked < order.length && out.length < opts.n) {
    const batch = order.slice(checked, checked + 16);
    checked += batch.length;
    for (const d of await mapLimit(batch, 8, (p) => firstRelease(p.name, opts.window, labels, drop))) if (d) out.push(d);
  }
  const unused = order.length - checked + Math.max(0, out.length - opts.n);
  if (unused > 0) drop(set, 'npm: not sampled', unused);
  return out.slice(0, opts.n);
}

export const npmCollector: Collector = {
  ecosystem: 'npm',
  owns: (url) => url.startsWith(REGISTRY),
  nameOf,
  doc: async (url, labels) => (await load(nameOf(url)!, labels)).doc,
  downloads,
  malicious: async (entries, labels, drop) => (await mapLimit(entries, 4, (e) => casesOf(e, labels, drop))).flat(),
  legitPopular,
  legitNew,
};
