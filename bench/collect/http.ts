// HTTP for the collector: polite per-host pacing, retries, and an on-disk cache so a rerun
// doesn't ask the registries again. Only metadata APIs go through here: never package archives.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';

const USER_AGENT = 'pkgsniff-benchmark/1 (+https://github.com/Djain912/pkgsniff)';
export const CACHE_DIR = path.resolve(process.env.BENCH_CACHE ?? 'bench/.cache');

interface Pace {
  concurrency: number;
  /** Least time between two requests to the host. */
  gapMs: number;
}
// crates.io's API asks for 1 request a second; ecosyste.ms allows 5,000 an hour anonymously.
const PACE: Record<string, Pace> = {
  'crates.io': { concurrency: 1, gapMs: 1_050 },
  'packages.ecosyste.ms': { concurrency: 2, gapMs: 750 },
  'pypistats.org': { concurrency: 1, gapMs: 1_100 },
  'api.github.com': { concurrency: 2, gapMs: 250 },
  // Its downloads API answers 429 for many minutes after a few hundred quick requests.
  'api.npmjs.org': { concurrency: 1, gapMs: 1_000 },
};
const DEFAULT_PACE: Pace = { concurrency: 8, gapMs: 0 };

const lanes = new Map<string, { busy: number; last: number; queue: Array<() => void> }>();

async function slot<T>(host: string, work: () => Promise<T>): Promise<T> {
  const pace = PACE[host] ?? DEFAULT_PACE;
  let lane = lanes.get(host);
  if (!lane) lanes.set(host, (lane = { busy: 0, last: 0, queue: [] }));
  const l = lane;
  if (l.busy >= pace.concurrency) await new Promise<void>((resolve) => l.queue.push(resolve));
  l.busy++;
  try {
    const wait = l.last + pace.gapMs - Date.now();
    l.last = Math.max(Date.now(), l.last + pace.gapMs);
    if (wait > 0) await sleep(wait);
    return await work();
  } finally {
    l.busy--;
    l.queue.shift()?.();
  }
}

export interface Got {
  status: number;
  body: string;
}

export interface GetOptions {
  accept?: string;
  /** POST with this body (JSON or text). */
  post?: string;
  headers?: Record<string, string>;
  /** Skip the on-disk cache (default: use it). */
  fresh?: boolean;
}

const RETRY = new Set([429, 500, 502, 503, 504]);

/** GET (or POST) with the cache. 2xx and 404/410 answers are cached; others throw after retries. */
export async function get(url: string, opts: GetOptions = {}): Promise<Got> {
  const key = createHash('sha256').update(`${opts.post ?? 'GET'}\n${url}\n${opts.accept ?? ''}`).digest('hex');
  const file = path.join(CACHE_DIR, key.slice(0, 2), `${key}.gz`);
  if (!opts.fresh && existsSync(file)) return JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as Got;
  const host = new URL(url).host;
  let last = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await slot(host, () =>
      fetch(url, {
        method: opts.post === undefined ? 'GET' : 'POST',
        body: opts.post,
        headers: { 'user-agent': USER_AGENT, accept: opts.accept ?? 'application/json', ...opts.headers },
        signal: AbortSignal.timeout(120_000),
      }).catch((e: unknown) => e as Error),
    );
    if (res instanceof Error) {
      last = res.message;
    } else if (res.ok || res.status === 404 || res.status === 410) {
      const got: Got = { status: res.status, body: await res.text() };
      // A missing archive day is usually one not published yet.
      if (res.ok || host !== 'static.crates.io') {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, gzipSync(JSON.stringify(got)));
      }
      return got;
    } else {
      last = `HTTP ${res.status}`;
      await res.arrayBuffer().catch(() => undefined);
      if (!RETRY.has(res.status)) break;
      const after = Number(res.headers.get('retry-after'));
      if (Number.isFinite(after) && after > 0) await sleep(Math.min(after, 120) * 1000);
    }
    await sleep(1_000 * 2 ** attempt);
  }
  throw new Error(`${url}: ${last}`);
}

let token: string | undefined;
/** GITHUB_TOKEN, else `gh auth token`; undefined when neither has one. Never print it. */
export function githubToken(): string | undefined {
  token ??=
    process.env.GITHUB_TOKEN ||
    (() => {
      try {
        return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      } catch {
        return '';
      }
    })();
  return token || undefined;
}

/** Parsed JSON, or null for a 404/410. */
export async function getJson<T>(url: string, opts: GetOptions = {}): Promise<T | null> {
  const got = await get(url, opts);
  if (got.status === 404 || got.status === 410) return null;
  return JSON.parse(got.body) as T;
}

/** Runs `work` over `items`, at most `limit` at a time, keeping order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]!, i);
      }
    }),
  );
  return out;
}

/** A seeded random generator (mulberry32), so samples can be drawn again exactly. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `n` items drawn without replacement, in a seeded order. */
export function sample<T>(items: readonly T[], n: number, seed: number): T[] {
  const rand = seeded(seed);
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, n);
}
