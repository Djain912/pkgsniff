// Builds the benchmark dataset: picks the cases, then replays each one and collects every
// answer the replay asks for and the dataset lacks, until nothing is missing.
//   npm run bench:collect -- [--only npm,pypi,crates] [--limit N] [--rounds 8]
// Network: registry metadata APIs, ossf/malicious-packages, DataDog's labels, ecosyste.ms.
// Never downloads package archives.
import { mkdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { cratesCollector } from './collect/crates.js';
import { mapLimit } from './collect/http.js';
import { INCIDENTS, loadLabels } from './collect/labels.js';
import { npmCollector } from './collect/npm.js';
import { pypiCollector } from './collect/pypi.js';
import { pathToFileURL } from 'node:url';
import { HOURS, WINDOW, type Collector, type Draft, type Labels } from './collect/types.js';
import { downloadsKey, osvKey, replay, runsOf, type BenchCase, type BenchEcosystem, type Dataset, type Miss } from './replay.js';

const SIZES: Record<'legit-popular' | 'legit-new', Record<BenchEcosystem, number>> = {
  'legit-popular': { npm: 300, pypi: 300, crates: 200 },
  'legit-new': { npm: 200, pypi: 200, crates: 200 },
};
const SEED = 20261225;

const missKey = (m: Miss): string =>
  m.kind === 'doc' ? m.url : m.kind === 'downloads' ? downloadsKey(m.ecosystem, m.name, m.day) : m.kind === 'seed' ? m.key : `osv:${m.id}`;

function args(): { only: BenchEcosystem[]; limit: number; rounds: number } {
  const get = (flag: string) => {
    const i = process.argv.indexOf(flag);
    return i === -1 ? undefined : process.argv[i + 1];
  };
  const only = (get('--only')?.split(',') ?? ['npm', 'pypi', 'crates']) as BenchEcosystem[];
  return { only, limit: Number(get('--limit') ?? Infinity), rounds: Number(get('--rounds') ?? 8) };
}

async function main(): Promise<void> {
  const opts = args();
  const frozenAt = new Date().toISOString().slice(0, 10);
  const attrition: Dataset['attrition'] = {};
  const drop = (set: string, reason: string, n = 1) => {
    (attrition[set] ??= {})[reason] = (attrition[set]![reason] ?? 0) + n;
  };
  const collectors: Collector[] = [npmCollector, pypiCollector, cratesCollector].filter((c) => opts.only.includes(c.ecosystem));
  const labels = await loadLabels({ only: opts.only, limit: opts.limit });

  const drafts: Draft[] = [];
  for (const c of collectors) {
    const n = (set: keyof typeof SIZES) => Math.min(SIZES[set][c.ecosystem], opts.limit);
    // Every reason names its registry, so the published attrition can be read per ecosystem.
    const own = (set: string, reason: string, k?: number) => drop(set, reason.startsWith(`${c.ecosystem}`) ? reason : `${c.ecosystem}: ${reason}`, k);
    const found = [
      ...(await c.malicious(labels.sampled[c.ecosystem], labels, own)),
      ...(await c.legitPopular({ window: WINDOW, n: n('legit-popular'), seed: SEED }, labels, own)),
      ...(await c.legitNew({ window: WINDOW, n: n('legit-new'), seed: SEED }, labels, own)),
    ];
    console.log(`${c.ecosystem}: ${found.length} cases`);
    drafts.push(...found);
  }
  const seen = new Set<string>();
  const cases: BenchCase[] = [];
  for (const d of drafts) {
    const id = `${d.set}:${d.ecosystem}:${d.name}@${d.version}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const hours = d.hours ?? HOURS[d.set === 'legit-popular' || d.set === 'legit-new' ? d.set : 'malicious'];
    // A release pulled within twice its first judging time is judged halfway through its live window.
    const live = d.removedAt ? (Date.parse(d.removedAt) - Date.parse(d.publishedAt)) / 3_600_000 : Infinity;
    const c: BenchCase = { ...d, id, hours: [live < 2 * hours[0]! ? live / 2 : hours[0]!, ...hours.slice(1)] };
    if (runsOf(c).length === 0) drop(d.set, 'removed before it could be judged');
    else cases.push(c);
  }

  const data: Dataset = { version: 1, frozenAt, pins: labels.pins, window: WINDOW, cases, docs: {}, downloads: {}, seeds: {}, osv: {}, attrition, incidents: INCIDENTS };
  await fill(data, collectors, labels, opts.rounds);

  mkdirSync('bench/data', { recursive: true });
  const file = `bench/data/${frozenAt}.json.gz`;
  writeFileSync(file, gzipSync(JSON.stringify(data)));
  await writeIncidents(data);
  console.log(`wrote ${file}: ${cases.length} cases, ${Object.keys(data.docs).length} documents`);
}

/**
 * Replays every case and collects what the replays ask for and the dataset lacks, round after
 * round, until nothing is missing. Cases still lacking data are counted in data.attrition.
 */
export async function fill(data: Dataset, collectors: Collector[], labels: Labels, rounds = 8): Promise<void> {
  const drop = (set: string, reason: string) => {
    (data.attrition[set] ??= {})[reason] = (data.attrition[set]![reason] ?? 0) + 1;
  };
  const owner = (url: string) => collectors.find((c) => c.owns(url));
  const failed = new Map<string, string>();
  let todo = data.cases;
  // The extra last round only replays, so `todo` ends as exactly the cases still lacking data.
  for (let round = 1; round <= rounds + 1 && todo.length > 0; round++) {
    const misses = new Map<string, Miss>();
    const still: BenchCase[] = [];
    await mapLimit(todo, 8, async (c) => {
      let missed = false;
      for (const run of runsOf(c)) {
        const out = await replay(data, c, run).catch((e: unknown) => {
          console.error(`${c.id}: replay failed: ${e instanceof Error ? e.stack : String(e)}`);
          return undefined;
        });
        for (const m of out?.misses ?? []) {
          if (failed.has(missKey(m))) continue;
          misses.set(missKey(m), m);
          missed = true;
        }
      }
      if (missed) still.push(c);
    });
    console.log(`round ${round}: ${still.length} of ${todo.length} cases lack data; ${misses.size} answers to collect`);
    todo = still;
    if (misses.size === 0 || round > rounds) break;

    const fail = (m: Miss, why: string) => {
      // By kind and host, not the full message (which names the URL).
      const where = m.kind === 'doc' ? new URL(m.url).host : m.kind === 'downloads' ? m.ecosystem : m.kind;
      failed.set(missKey(m), `${m.kind} (${where}): ${why.replace(/https?:\/\/\S+/g, '<url>').slice(0, 120)}`);
      console.error(`could not collect ${missKey(m)}: ${why}`);
    };
    const all = [...misses.values()];
    await mapLimit(
      all.filter((m) => m.kind === 'doc'),
      8,
      async (m) => {
        const c = owner(m.url);
        if (!c) return fail(m, 'no collector for this URL');
        try {
          data.docs[m.url] = await c.doc(m.url, labels);
        } catch (e) {
          fail(m, e instanceof Error ? e.message : String(e));
        }
      },
    );
    for (const c of collectors) {
      const asks = all.filter((m): m is Extract<Miss, { kind: 'downloads' }> => m.kind === 'downloads' && m.ecosystem === c.ecosystem);
      if (asks.length === 0) continue;
      try {
        const counts = await c.downloads(asks, labels);
        asks.forEach((m, i) => (data.downloads[downloadsKey(m.ecosystem, m.name, m.day)] = counts[i] ?? null));
      } catch (e) {
        // One failed batch fails the whole call: ask again next round (answers already fetched are cached on disk).
        if (round < rounds) console.error(`${c.ecosystem} downloads, round ${round}: ${e instanceof Error ? e.message : String(e)}`);
        else for (const m of asks) fail(m, e instanceof Error ? e.message : String(e));
      }
    }
    await mapLimit(
      all.filter((m): m is Extract<Miss, { kind: 'seed' }> => m.kind === 'seed'),
      4,
      async (m) => {
        const c = collectors.find((x) => x.seed);
        try {
          data.seeds[m.key] = await c!.seed!(m.name, m.version, labels);
        } catch (e) {
          fail(m, e instanceof Error ? e.message : String(e));
        }
      },
    );
    for (const m of all.filter((x) => x.kind === 'osv')) fail(m, 'an OSV report the dataset has no entry for');
    // Malware reports for every flagged package the replays looked up.
    for (const url of Object.keys(data.docs)) {
      const c = owner(url);
      const name = c?.nameOf(url);
      if (!c || name === undefined || Object.hasOwn(data.osv, osvKey(c.ecosystem, name))) continue;
      let entry;
      try {
        entry = labels.flagged(c.ecosystem, name) ? await labels.entry(c.ecosystem, name) : undefined;
      } catch (e) {
        // Without its reports a dependency can't be blocked as malware: that only lowers measured recall.
        fail({ kind: 'osv', id: name }, e instanceof Error ? e.message : String(e));
        continue;
      }
      data.osv[osvKey(c.ecosystem, name)] = entry?.osv ?? [];
    }
  }
  // Names without reports were only placeholders for "asked": the replay treats absent as none.
  for (const [key, entries] of Object.entries(data.osv)) if (entries.length === 0) delete data.osv[key];
  for (const c of todo) drop(c.set, 'kept, but some runs lack data (shown as "No data")');
  if (failed.size > 0) data.attrition.collector = Object.fromEntries([...failed.values()].reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1), new Map<string, number>()));
}

/** The incident cases and exactly the data their replays read, as the regression fixture. */
async function writeIncidents(data: Dataset): Promise<void> {
  const cases = data.cases.filter((c) => c.incident);
  const read = { docs: new Set<string>(), downloads: new Set<string>(), seeds: new Set<string>(), osv: new Set<string>() };
  const watch = <T extends object>(target: T, into: Set<string>): T =>
    new Proxy(target, {
      get: (t, k) => (typeof k === 'string' && into.add(k), Reflect.get(t, k)),
      getOwnPropertyDescriptor: (t, k) => (typeof k === 'string' && into.add(k), Reflect.getOwnPropertyDescriptor(t, k)),
    });
  const watched: Dataset = { ...data, docs: watch(data.docs, read.docs), downloads: watch(data.downloads, read.downloads), seeds: watch(data.seeds, read.seeds), osv: watch(data.osv, read.osv) };
  await Promise.all(cases.flatMap((c) => runsOf(c).map((run) => replay(watched, c, run))));
  const pick = <T>(from: Record<string, T>, keys: Set<string>) => Object.fromEntries([...keys].filter((k) => Object.hasOwn(from, k)).map((k) => [k, from[k]!]));
  const subset: Dataset = {
    ...data,
    cases,
    docs: pick(data.docs, read.docs),
    downloads: pick(data.downloads, read.downloads),
    seeds: pick(data.seeds, read.seeds),
    osv: pick(data.osv, read.osv),
    attrition: {},
  };
  // Gzipped: full packuments of axios, nx and the like are megabytes of JSON.
  writeFileSync('test/fixtures/incidents.json.gz', gzipSync(JSON.stringify(subset)));
  console.log(`wrote test/fixtures/incidents.json.gz: ${cases.length} incident cases`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
