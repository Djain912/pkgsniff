// Malware labels: the reports at a pinned ossf/malicious-packages commit, DataDog's
// compromised / attacker-created labels at a pinned commit, and a seeded sample per ecosystem.
// Network: git (trees only, no blobs) and JSON from raw.githubusercontent.com. Never an archive.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { osvKey, type BenchEcosystem, type OsvEntry } from '../replay.js';
import { CACHE_DIR, getJson, githubToken, mapLimit, sample } from './http.js';
import type { Labels, MaliciousEntry } from './types.js';

const OSSF = 'faa6fa7d4e08e7331c7fcc74fb3be5cc685307a1';
const DATADOG = 'c8768edd47d395b07d04abf00476b2850aabe661';
const SEED = 20261225;
const ECOSYSTEMS = new Map<string, BenchEcosystem>([
  ['npm', 'npm'],
  ['pypi', 'pypi'],
  ['crates.io', 'crates'],
]);
const RECENT = /\/MAL-202[56]-\d+\.json$/;
/** npm's security holding versions, not releases anyone published. */
const PLACEHOLDER = /^0\.0\.1-security|^0\.0\.0-stage$/;

export interface Incident {
  title: string;
  ecosystem: BenchEcosystem;
  name: string;
  /** '' when no release can be replayed. */
  version: string;
  note: string;
}

// The roadmap's 14 incidents, one release each: the first malicious version of a package the pinned
// reports name, preferring one whose manifest ecosyste.ms still has (checked 2026-12-25).
export const INCIDENTS: Incident[] = [
  { title: 'nx "s1ngularity" (Aug 2025)', ecosystem: 'npm', name: '@nx/devkit', version: '21.5.0', note: 'First release of the attack (22:31 UTC). ecosyste.ms has its manifest (postinstall telemetry.js, publisher jameshenry); it has none for any malicious nx version.' },
  { title: 'chalk/debug (Sep 2025)', ecosystem: 'npm', name: 'chalk', version: '5.6.1', note: 'Code-only payload, no install script. ecosyste.ms has the manifest (debug 4.4.2, 26 s earlier, too).' },
  { title: 'Shai-Hulud 1 (Sep 2025)', ecosystem: 'npm', name: '@ctrl/tinycolor', version: '4.1.1', note: 'ecosyste.ms has the manifest (postinstall node bundle.js); not 4.1.2.' },
  { title: 'Shai-Hulud 2.0 (Nov 2025)', ecosystem: 'npm', name: '@postman/tunnel-agent', version: '0.6.5', note: 'ecosyste.ms has the manifest (preinstall node setup_bun.js). The roadmap times PostHog, but ecosyste.ms has none of posthog-node 4.18.1/5.11.3/5.13.3.' },
  { title: 'axios (Mar 2026)', ecosystem: 'npm', name: 'axios', version: '1.14.1', note: 'ecosyste.ms has the manifest (new dependency plain-crypto-js ^4.2.1, publisher jasonsaayman, no attestations).' },
  { title: 'LiteLLM, PyPI (Mar 2026)', ecosystem: 'pypi', name: 'litellm', version: '1.82.7', note: 'First of 1.82.7/1.82.8. Gone from PyPI and not on ecosyste.ms (only its files and times can be rebuilt). 1.107.0, which ecosyste.ms has, is a later upload (Oct 2026).' },
  { title: 'Bitwarden CLI (Apr 2026)', ecosystem: 'npm', name: '@bitwarden/cli', version: '2026.4.0', note: 'The only malicious version. ecosyste.ms has no manifest for it: install-script and bin signals cannot be scored.' },
  { title: 'SAP Mini Shai-Hulud (Apr 2026)', ecosystem: 'npm', name: '@cap-js/sqlite', version: '2.2.2', note: 'ecosyste.ms has no manifest for any of the four packages (mbt 1.2.48, @cap-js/sqlite, db-service, postgres): install-script signals cannot be scored. OSV listing is dated by the git history of the report file (2026-04-29T22:36Z, 11 h), before its first origin import (04-30T16:46Z, 29 h).' },
  { title: 'TanStack (May 2026)', ecosystem: 'npm', name: '@tanstack/router-core', version: '1.169.5', note: 'ecosyste.ms has the manifest (git dependency @tanstack/setup github:tanstack/router#79ac49e, trusted publisher with attestations); it has none for @tanstack/react-router.' },
  { title: '@antv (May 2026)', ecosystem: 'npm', name: '@antv/g-base', version: '0.6.16', note: 'ecosyste.ms has the manifest (preinstall, git dependency @antv/setup, publisher atool); it has none for @antv/g2.' },
  { title: 'Red Hat "Miasma" (Jun 2026)', ecosystem: 'npm', name: '@redhat-cloud-services/insights-client', version: '4.0.4', note: 'The only first-wave version of the 32 packages that ecosyste.ms has (preinstall node index.js, with attestations). Its report names the campaign Mini Shai-Hulud. OSV listing is dated by the git history of the hand-written report file (2026-06-02T01:03Z, 14 h); its only origin, a GHSA import, came 2026-07-10.' },
  { title: 'AsyncAPI (Jul 2026)', ecosystem: 'npm', name: '@asyncapi/specs', version: '6.11.2', note: 'Report says "Miasma RAT", 2026-07-14; 6.11.2-alpha.1 came 24 min earlier. ecosyste.ms has no manifest for any of the July versions.' },
  { title: 'keyv "ChainDrop" (Aug 2026)', ecosystem: 'npm', name: 'keyv', version: '6.0.0', note: 'ecosyste.ms has no manifest for it, nor for any first malicious version of the other packages the worm reached.' },
  { title: 'crates.io arrayref (Aug 2026)', ecosystem: 'crates', name: 'arrayref', version: '0.3.10', note: 'ecosyste.ms has the version (new dependency proc-macro1 ^1.0.107).' },
];

interface Range {
  events?: Array<Record<string, string>>;
}
interface Report {
  id: string;
  /** Optional in OSV: some hand-written reports have only modified. */
  published?: string;
  modified: string;
  summary?: string;
  details?: string;
  affected?: Array<{ package?: { name?: string; ecosystem?: string }; versions?: string[]; ranges?: Range[] }>;
  database_specific?: { 'malicious-packages-origins'?: Array<{ import_time?: string; versions?: string[]; ranges?: Range[] }> | null };
}

// Spam, by the report's words, or for reports without text (2025's bulk import has none) by the
// name templates of floods whose reports with text all say tea.xyz, and by SEO page names.
const SPAM_TEXT = /tea\.xyz|tea protocol|token[- ]farming|\bSEO\b/i;
const SPAM_NAME = new RegExp(
  [
    // IndonesianFoods: <name>-<food><n>-<suffix>
    String.raw`^[a-z]+-[a-z-]+\d+-(?:breki|sluey|riris|sukiwir|miaww|ruro|kyuki|kuki|pore|tititugel|wekto|sumpek|remi|crottsekebon|puyeng)$`,
    String.raw`[_-](?:z3n|0xrequest|dumbs|requirement|appteadev|smiletea|notthedevs|devapptea|silentdev|strongdev|apidev|devapp)$`,
    String.raw`^@(?:mipta\w*|akunsansan0|[\w-]*teas?(?:npm\d*)?)/`,
    String.raw`free-?spins|coin-?master|robux|v-?bucks|-mp3-|unlimited-(?:spins|energy|coins|gems)|free-(?:coins|gems|diamonds)`,
  ].join('|'),
);
const PROBE_TEXT = /PROBABLY_PENTEST|dependency[- ]confusion|\bpen(?:etration)?[- ]?test|bug[- ]bounty/i;
/** Malware-scanner test uploads (@malware-test-*\/test-mlw3-*, test-mlw2-*). */
const PROBE_NAME = /^(?:@malware-test-[^/]+\/)?test-mlw\d/;
// The package, its account or its versions were compromised: not the boilerplate "should be considered fully compromised".
const COMPROMISED =
  /\b(?:package|account|maintainer|versions?|release)\b[^.]{0,40}?\b(?:was|were|been|be)\s+(?:compromised|hijacked|trojani[sz]ed)\b|\bmaintainer account\b[^.]{0,60}\b(?:compromised|trojani[sz]ed)\b|\bcompromised the\b[^.]{0,30}\b(?:account|maintainer|token)|\bcompromise of (?:the|legitimate)\b[^.]{0,40}\b(?:account|maintainer|packages?)\b|\btrojani[sz]ed release/i;
const BOILERPLATE = /-{3}\s*_-= Per source details\. Do not edit below this line\.=-_|^## Source: .*$/gm;

/** 99.x, 999.x, 100.x: versions picked to win a dependency confusion. A year (CalVer) is not one. */
const probeVersion = (v: string) => {
  const major = Number.parseInt(v, 10);
  return major >= 99 && !(major >= 1990 && major <= 2100);
};
const raw = (file: string, commit = OSSF) => `https://raw.githubusercontent.com/ossf/malicious-packages/${commit}/${file.split('/').map(encodeURIComponent).join('/')}`;
const everyVersion = (ranges?: Range[]) => ranges?.some((r) => r.events?.some((e) => e.introduced === '0')) ?? false;
const iso = (t: string) => new Date(Date.parse(t)).toISOString();

/** Every report path at the pin, from a blobless fetch of the pinned commit (the GitHub tree API truncates npm). */
function listing(): string[] {
  const file = path.join(CACHE_DIR, `ossf-${OSSF}.txt`);
  if (!existsSync(file)) {
    const cwd = path.join(CACHE_DIR, 'ossf');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
    if (!existsSync(path.join(cwd, '.git'))) {
      mkdirSync(cwd, { recursive: true });
      git('init', '-q');
      git('remote', 'add', 'origin', 'https://github.com/ossf/malicious-packages.git');
    }
    git('fetch', '-q', '--filter=blob:none', '--depth', '1', 'origin', OSSF);
    writeFileSync(file, git('-c', 'core.quotepath=off', 'ls-tree', '-r', '--name-only', OSSF, 'osv/malicious/'));
  }
  return readFileSync(file, 'utf8').split(/\r?\n/);
}

/** npm's bulk-import reports (2025-08-14, 2025-09-05 and a few later): no source, only this sentence. */
const BULK = /^The package \S+ was found to contain malicious code\.$/;
/** What a record lists: its versions, and '*' when a range starts at 0. */
const keysOf = (r: Report) => [...(r.affected ?? []).flatMap((a) => a.versions ?? []), ...((r.affected ?? []).some((a) => everyVersion(a.ranges)) ? ['*'] : [])];

/**
 * When each key first appeared in the file, from its commits at the pin (OSV.dev imports from there).
 * undefined when GitHub can't say (its path history times out on some npm paths): the listing is unknown.
 */
async function history(file: string): Promise<Record<string, string> | undefined> {
  const url = `https://api.github.com/repos/ossf/malicious-packages/commits?sha=${OSSF}&per_page=100&path=${encodeURIComponent(file)}`;
  const token = githubToken();
  try {
    const commits = await getJson<Array<{ sha: string; commit: { committer: { date: string } } }>>(url, token ? { headers: { authorization: `Bearer ${token}` } } : {});
    if (!commits?.length) throw new Error('none at the pin');
    const first: Record<string, string> = {};
    // Oldest first; past 100 commits the oldest seen stands in for the first, which only delays the listing.
    for (const c of [...commits].reverse()) {
      const r = await getJson<Report>(raw(file, c.sha));
      for (const k of r ? keysOf(r) : []) first[k] ??= iso(c.commit.committer.date);
    }
    return first;
  } catch (e) {
    console.warn(`labels: ${file}: listing time unknown, no git history (${e instanceof Error ? e.message : String(e)})`);
    return undefined;
  }
}

/**
 * The record and when OSV.dev first listed each version: the earliest import of a source that
 * names it (records grow: litellm 1.107.0 came in with an import months after `published`), never
 * before the record's `published`. Hand-written reports have no imports, and a stamp set by hand
 * often before the file landed (env_test_guard: 31 h; arrayref: before the release): git history.
 * A file written by hand first and imported later (insights-client: 5 weeks) is dated by the earlier of the two.
 */
async function osvEntry(file: string, r: Report): Promise<OsvEntry> {
  const affected = r.affected ?? [];
  const record = { id: r.id, summary: r.summary, affected: affected.map((a) => ({ package: a.package, versions: a.versions, ranges: a.ranges })) };
  const origins = r.database_specific?.['malicious-packages-origins'] ?? [];
  // shortcut: bulk-import reports are never listed: their stamp predates the commit by days (2025-08-14 -> 08-19), their git history
  // costs an API call each, and few cover packages new enough to judge (2021-2024 takedowns). Upgrade with a GitHub token budget.
  if (origins.length === 0 && BULK.test(r.details?.trim() ?? '')) return { id: r.id, record, listed: {} };
  if (origins.length === 0) {
    const first = await history(file);
    return first ? { id: r.id, record, listed: first } : { id: r.id, record, listed: {}, listedUnknown: true };
  }
  const versions = affected.flatMap((a) => a.versions ?? []);
  const listed: Record<string, string> = {};
  for (const o of origins) {
    if (!o.import_time) continue;
    const keys = everyVersion(o.ranges) || (!o.versions?.length && !o.ranges?.length) ? ['*'] : (o.versions ?? []).filter((v) => versions.includes(v));
    for (const k of keys) if (listed[k] === undefined || Date.parse(o.import_time) < Date.parse(listed[k])) listed[k] = o.import_time;
  }
  const floor = r.published ?? r.modified;
  // Versions no source names (edited in by hand): by the record's last change or import, whichever is later
  // (`modified` is often the source's own, older than the import).
  const last = [r.modified, ...origins.flatMap((o) => o.import_time ?? [])].reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
  if (listed['*'] === undefined) for (const k of keysOf(r).includes('*') ? ['*'] : versions) listed[k] ??= last;
  const dated = Object.fromEntries(Object.entries(listed).map(([k, t]) => [k, iso(Date.parse(t) > Date.parse(floor) ? t : floor)]));
  // shortcut: git history (an API call each) only when the first import came more than 6 h after `published`, so a file written by hand before its import can be listed up to ~6 h late; run it on every record given a token budget.
  const firstImport = Math.min(...origins.flatMap((o) => (o.import_time ? [Date.parse(o.import_time)] : [])));
  if (firstImport - Date.parse(floor) <= 6 * 3_600_000) return { id: r.id, record, listed: dated };
  const first = await history(file);
  if (!first) return { id: r.id, record, listed: dated, listedUnknown: true };
  for (const [k, t] of Object.entries(first)) if (dated[k] !== undefined && Date.parse(t) < Date.parse(dated[k])) dated[k] = t;
  return { id: r.id, record, listed: dated };
}

export async function loadLabels(opts: { only: BenchEcosystem[]; limit: number }): Promise<Labels> {
  const files = new Map<string, string[]>();
  const recent: Record<BenchEcosystem, Set<string>> = { npm: new Set(), pypi: new Set(), crates: new Set() };
  for (const p of listing()) {
    const m = /^osv\/malicious\/([^/]+)\/(.+)\/[^/]+\.json$/.exec(p);
    const ecosystem = m ? ECOSYSTEMS.get(m[1]!) : undefined;
    if (!m || !ecosystem) continue;
    const key = osvKey(ecosystem, m[2]!);
    files.set(key, [...(files.get(key) ?? []), p]);
    if (RECENT.test(p)) recent[ecosystem].add(key);
  }

  const datadog = new Map<string, string[] | null>();
  for (const eco of ['npm', 'pypi'] as const) {
    const manifest = await getJson<Record<string, string[] | null>>(`https://raw.githubusercontent.com/DataDog/malicious-software-packages-dataset/${DATADOG}/samples/${eco}/manifest.json`);
    if (!manifest) throw new Error(`DataDog ${eco} manifest missing at ${DATADOG}`);
    for (const [name, versions] of Object.entries(manifest)) datadog.set(osvKey(eco, name), versions);
  }

  const load = async (key: string): Promise<MaliciousEntry | undefined> => {
    const paths = files.get(key);
    if (!paths) return undefined;
    const reports = await mapLimit(paths, 4, async (p) => {
      const r = await getJson<Report>(raw(p));
      if (!r) throw new Error(`${p}: 404 at ${OSSF}`);
      return r;
    });
    const affected = reports.flatMap((r) => r.affected ?? []);
    const versions = [...new Set(affected.flatMap((a) => a.versions ?? []))].filter((v) => !PLACEHOLDER.test(v));
    const name = affected[0]?.package?.name ?? paths[0]!.split('/').slice(3, -1).join('/');
    const text = reports.map((r) => (r.details ?? '').replace(BOILERPLATE, '').replace(/\s+/g, ' ').trim()).join(' ');
    const ecosystem = ECOSYSTEMS.get(paths[0]!.split('/')[2]!)!;
    // 'Package "adalflow" was compromised' in a report on a sibling package is about another package.
    const own = text.replace(/should be considered (?:fully )?compromised/g, '').replace(/\bpackage [`"']([^`"']+)[`"']/gi, (m, n: string) => (osvKey(ecosystem, n) === key ? m : 'another'));
    const dd = datadog.get(key);
    const hint = dd === null ? 'created' : dd ? 'compromised' : COMPROMISED.test(own) ? 'compromised' : undefined;
    return {
      ecosystem,
      name,
      osv: await Promise.all(reports.map((r, i) => osvEntry(paths[i]!, r))),
      versions,
      allVersions: affected.some((a) => everyVersion(a.ranges)),
      ...(hint ? { hint } : {}),
      spam: SPAM_TEXT.test(text) || SPAM_NAME.test(name),
      // A compromised package is someone's real one, never a probe (worm reports mention dependency-confusion lures), and
      // kam193's MALICIOUS verdict stands (it tags droppers "dependency-confusion" for how they spread: ariadne-federation).
      probe: hint !== 'compromised' && !/Category: MALICIOUS\b/.test(text) && (PROBE_TEXT.test(text) || PROBE_NAME.test(name) || versions.some(probeVersion)),
      details: text.slice(0, 500),
    };
  };
  const memo = new Map<string, Promise<MaliciousEntry | undefined>>();
  const byKey = (key: string) => {
    let got = memo.get(key);
    if (!got) memo.set(key, (got = load(key)));
    return got;
  };
  const fetchAll = async (keys: string[]) => (await mapLimit(keys, 8, byKey)).filter((e): e is MaliciousEntry => e !== undefined);
  const cap = (n: number) => Math.min(n, opts.limit);

  const sampled: Labels['sampled'] = { npm: [], pypi: [], crates: [] };
  if (opts.only.includes('npm')) {
    // Only about 45% of non-spam reports fall in the window, so draw enough for ~400 cases there.
    const draw = sample([...recent.npm], 4000, SEED);
    const spam: MaliciousEntry[] = [];
    const other: MaliciousEntry[] = [];
    let fetched = 0;
    // In chunks, so a small --limit stops early.
    for (let i = 0; i < draw.length && (spam.length < cap(100) || other.length < cap(900)); i += 100) {
      const got = await fetchAll(draw.slice(i, i + 100));
      fetched += got.length;
      for (const e of got) {
        const into = e.spam ? spam : other;
        if (into.length < cap(e.spam ? 100 : 900)) into.push(e);
      }
    }
    const candidates = [...datadog].filter(([key, v]) => v !== null && key.startsWith('npm:') && recent.npm.has(key)).map(([key]) => key);
    const compromised = await fetchAll(sample(candidates, cap(350), SEED));
    console.log(`labels npm: ${fetched} drawn, kept ${spam.length} spam and ${other.length} others; ${compromised.length} of ${candidates.length} DataDog-compromised`);
    sampled.npm.push(...spam, ...other, ...compromised);
  }
  if (opts.only.includes('pypi')) {
    sampled.pypi.push(...(await fetchAll(sample([...recent.pypi], cap(700), SEED))));
    console.log(`labels pypi: ${sampled.pypi.length} of ${recent.pypi.size} drawn`);
  }
  if (opts.only.includes('crates')) {
    const all = [...files.keys()].filter((key) => key.startsWith('crates:'));
    sampled.crates.push(...(await fetchAll(all.slice(0, cap(all.length)))));
    console.log(`labels crates: ${sampled.crates.length} of ${all.length}`);
  }
  for (const inc of INCIDENTS.filter((x) => opts.only.includes(x.ecosystem))) {
    const e = await byKey(osvKey(inc.ecosystem, inc.name));
    if (!e) throw new Error(`incident ${inc.title}: ${inc.name} has no report at ${OSSF}`);
    if (inc.version && !e.versions.includes(inc.version)) throw new Error(`incident ${inc.title}: ${inc.name} ${inc.version} is not in its reports`);
    if (inc.version) e.incident = { title: inc.title, version: inc.version };
    sampled[inc.ecosystem].push(e);
  }
  for (const eco of opts.only) sampled[eco] = [...new Set(sampled[eco])];

  return {
    pins: { 'ossf/malicious-packages': OSSF, 'DataDog/malicious-software-packages-dataset': DATADOG },
    sampled,
    flagged: (ecosystem, name) => files.has(osvKey(ecosystem, name)),
    entry: (ecosystem, name) => byKey(osvKey(ecosystem, name)),
  };
}
