import { setTimeout as sleep } from 'node:timers/promises';
import type { HttpResponse } from '../http.js';
import { RegistryError, type LookupContext, type Policy } from '../types.js';
import { USER_AGENT } from '../version.js';

const HOUR = 3_600_000;

/** The version cooldown in milliseconds; 0 when the cooldown check is turned off. */
export const cooldownOf = (policy: Policy): number => (policy.checks.has('cooldown') ? policy.versionCooldownHours * HOUR : 0);
/** How long cached answers are used without asking the registry. */
export const DOC_TTL_MS = 24 * HOUR;
/** Short, so a package published moments ago (by you) shows up soon. */
export const MISSING_TTL_MS = HOUR;
export const DOWNLOADS_TTL_MS = 24 * HOUR;
/** "Couldn't get the count" is remembered briefly, so a slow or rate-limited stats API isn't asked on every run. */
export const DOWNLOADS_UNKNOWN_TTL_MS = 10 * 60_000;
/** When the stats API fails, a count up to this old is used instead (weekly downloads change slowly). */
export const DOWNLOADS_FALLBACK_MS = 30 * 24 * HOUR;
/** Download counts are a hint: don't let a slow stats API hold up the check. */
const DOWNLOADS_TIMEOUT_MS = 3_000;

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function errorText(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError') return 'timed out';
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error ? `${err.message} (${cause.message})` : err.message;
  }
  return String(err);
}

/** Answers worth one more try: a rate limit, or a server or gateway having a bad moment. */
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAY_MS = 250;
/** A Retry-After longer than this means "not soon", so the first answer stands. */
const MAX_RETRY_DELAY_MS = 2_000;

/** The wait a Retry-After header asks for (seconds, or an HTTP date); 0 when there is none. */
export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (value === null) return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return ms > 0 ? ms : 0;
}

/**
 * A GET with one retry, inside the same time limit, after a rate limit, a 5xx or a dropped
 * connection, so one bad moment of a registry doesn't block a package.
 */
export async function request(
  ctx: LookupContext,
  url: string,
  opts: { cancel?: AbortSignal; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<HttpResponse> {
  const timeout = AbortSignal.timeout(Math.min(ctx.timeoutMs, opts.timeoutMs ?? ctx.timeoutMs));
  const signal = opts.cancel ? AbortSignal.any([timeout, opts.cancel]) : timeout;
  const send = () => ctx.fetch(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...opts.headers }, signal });
  let wait = RETRY_DELAY_MS;
  let first: HttpResponse | undefined;
  try {
    first = await send();
    if (!RETRY_STATUSES.has(first.status)) return first;
    wait = Math.max(wait, retryAfterMs(first.headers.get('retry-after')));
    if (wait > MAX_RETRY_DELAY_MS) return first;
    await first.arrayBuffer().catch(() => undefined); // read to the end, which frees the connection
  } catch (err) {
    if (signal.aborted) throw err; // timed out or cancelled: no time left for another try
  }
  try {
    await sleep(wait, undefined, { signal });
    return await send();
  } catch (err) {
    if (first) return first; // out of time: "HTTP 503" says more than "timed out"
    throw signal.aborted ? signal.reason : err;
  }
}

/** What the cache keeps per package: a slimmed document, or the fact that it was missing. */
export type DocEntry<T> = { status: 'found'; doc: T; etag?: string } | { status: 'missing' };
export type FetchResult<T> = DocEntry<T> | { status: 'not-modified' };

/**
 * GETs a registry document. 404 means missing; with an ETag, 304 means unchanged.
 * Anything else that isn't a usable answer is a RegistryError, so the check fails closed.
 */
export async function fetchDoc<T>(
  ctx: LookupContext,
  url: string,
  opts: {
    name: string;
    accept: string;
    etag?: string;
    cancel?: AbortSignal;
    /** Reads the body text; JSON by default. */
    parse?: (text: string) => unknown;
  },
  slim: (raw: unknown) => T,
): Promise<FetchResult<T>> {
  const host = hostOf(url);
  try {
    const headers: Record<string, string> = { accept: opts.accept };
    if (opts.etag) headers['if-none-match'] = opts.etag;
    const res = await request(ctx, url, { headers, cancel: opts.cancel });
    if (res.status === 304 && opts.etag) return { status: 'not-modified' };
    if (res.status === 404) return { status: 'missing' };
    if (!res.ok) throw new RegistryError(`${host} answered HTTP ${res.status} for ${opts.name}`);
    const text = await res.text();
    let doc: T;
    try {
      doc = slim(opts.parse ? opts.parse(text) : JSON.parse(text));
    } catch {
      throw new RegistryError(`${host} gave an unreadable answer for ${opts.name}`);
    }
    return { status: 'found', doc, etag: res.headers.get('etag') ?? undefined };
  } catch (err) {
    if (err instanceof RegistryError) throw err;
    throw new RegistryError(`Could not get ${opts.name} from ${host}: ${errorText(err)}`);
  }
}

/** A download count from a stats API. Never fails a check: errors give null ("unknown"), 404 gives 0. */
export async function fetchCount(
  ctx: LookupContext,
  url: string,
  cancel: AbortSignal,
  pick: (body: unknown) => unknown,
): Promise<number | null> {
  try {
    // Retried too: without a count a package with install scripts isn't "established", and is blocked.
    const res = await request(ctx, url, { cancel, timeoutMs: DOWNLOADS_TIMEOUT_MS });
    if (res.status === 404) return 0; // no download data yet
    if (!res.ok) return null;
    const value = pick(await res.json());
    return typeof value === 'number' ? value : null;
  } catch {
    return null;
  }
}

export interface Resolution {
  version?: string;
  /** Newer version the package manager would have picked, held back because it is too fresh. */
  skippedNewer?: { version: string; publishedAt: Date };
  /** Why nothing can be installed. */
  reason?: string;
}

/**
 * Version cooldown. `candidates` is best first: [0] is what the package manager itself
 * would pick. Versions published within the cooldown window are skipped when an older
 * candidate exists; malicious versions of hijacked packages are usually pulled within hours.
 * Unknown publish times don't hold a version back (the package-age check still applies).
 */
export function pickWithCooldown(
  candidates: string[],
  publishedAt: (version: string) => number,
  now: Date,
  cooldownMs: number,
): Resolution {
  const mature = (v: string): boolean => {
    const t = publishedAt(v);
    return Number.isNaN(t) || now.getTime() - t >= cooldownMs;
  };
  const target = candidates[0];
  if (target === undefined) return { reason: 'nothing matches' };
  if (mature(target)) return { version: target };
  const fallback = candidates.find(mature);
  if (fallback === undefined) return { version: target };
  return { version: fallback, skippedNewer: { version: target, publishedAt: new Date(publishedAt(target)) } };
}

function isFresh(storedAt: Date, now: Date, ttlMs: number): boolean {
  const age = now.getTime() - storedAt.getTime();
  return age >= 0 && age < ttlMs;
}

/** A cached document still within its time to live, without asking anyone. */
export function freshDoc<T>(ctx: LookupContext, key: string): T | undefined {
  const hit = ctx.cache?.get<DocEntry<T>>(key);
  return hit?.value?.status === 'found' && isFresh(hit.storedAt, ctx.now, DOC_TTL_MS) ? hit.value.doc : undefined;
}

export interface LoadOptions<T> {
  /** Cache key for the document. */
  key: string;
  fetchDoc(etag: string | undefined): Promise<FetchResult<T>>;
  /** True when a cached copy can't answer this request, e.g. it predates the version asked for. */
  stale(doc: T): boolean | Promise<boolean>;
  /** Weekly downloads, when the registry has a stats API. */
  downloads?: { key: string; fetch(cancel: AbortSignal): Promise<number | null> };
  /** Called as soon as the document is known, while the downloads request may still be running. */
  onDoc?(doc: T): void;
}

export interface Loaded<T> {
  doc: T | null;
  fromCache: boolean;
  weeklyDownloads: number | null;
}

/**
 * Gets a package document and its weekly downloads, using the cache where it can:
 * - fresh cached answers are used with no network at all, including "missing";
 * - stale ones are revalidated with their ETag (a 304 costs tens of milliseconds);
 * - a cached copy that can't answer the request (newer version) is refetched;
 * - the downloads request runs alongside, and is cancelled if the package is missing.
 * Download counts are only cached for packages that exist; an unknown count is remembered
 * for 10 minutes, unless a count under 30 days old is cached, which is used instead.
 * Registry errors are never cached.
 */
export async function loadWithCache<T>(ctx: LookupContext, opts: LoadOptions<T>): Promise<Loaded<T>> {
  const hit = ctx.cache?.get<DocEntry<T>>(opts.key);
  const fresh =
    hit && isFresh(hit.storedAt, ctx.now, hit.value.status === 'found' ? DOC_TTL_MS : MISSING_TTL_MS)
      ? hit.value
      : undefined;
  if (fresh?.status === 'missing') return { doc: null, fromCache: true, weeklyDownloads: null };

  const refresh = async (): Promise<T | null> => {
    const cached = ctx.cache?.get<DocEntry<T>>(opts.key)?.value;
    const cachedDoc = cached?.status === 'found' ? cached : undefined;
    const result = await opts.fetchDoc(cachedDoc?.etag);
    const entry: DocEntry<T> = result.status === 'not-modified' ? cachedDoc! : result;
    ctx.cache?.set(opts.key, entry, ctx.now);
    return entry.status === 'found' ? entry.doc : null;
  };

  // The downloads lookup starts alongside. It never rejects, so leaving it unawaited is safe.
  const cancelDownloads = new AbortController();
  // undefined: not cached. null: cached as unknown (recently, briefly). number: cached count.
  const downloadsHit = opts.downloads ? ctx.cache?.get<number | null>(opts.downloads.key) : undefined;
  let cachedDownloads: number | null | undefined;
  if (downloadsHit && typeof downloadsHit.value === 'number' && isFresh(downloadsHit.storedAt, ctx.now, DOWNLOADS_TTL_MS)) {
    cachedDownloads = downloadsHit.value;
  } else if (downloadsHit && downloadsHit.value === null && isFresh(downloadsHit.storedAt, ctx.now, DOWNLOADS_UNKNOWN_TTL_MS)) {
    cachedDownloads = null;
  }
  const fallback =
    downloadsHit && typeof downloadsHit.value === 'number' && isFresh(downloadsHit.storedAt, ctx.now, DOWNLOADS_FALLBACK_MS)
      ? downloadsHit.value
      : undefined;
  const downloads: Promise<number | null> =
    !opts.downloads || cachedDownloads !== undefined
      ? Promise.resolve(cachedDownloads ?? null)
      : opts.downloads.fetch(cancelDownloads.signal);

  let doc: T | null;
  let fromCache = fresh !== undefined;
  try {
    doc = fresh ? fresh.doc : await refresh();
    if (doc !== null && fromCache && (await opts.stale(doc))) {
      doc = await refresh();
      fromCache = false;
    }
  } catch (err) {
    cancelDownloads.abort();
    throw err;
  }
  if (doc === null) {
    cancelDownloads.abort();
    return { doc: null, fromCache, weeklyDownloads: null };
  }
  opts.onDoc?.(doc);

  let weeklyDownloads = await downloads;
  if (opts.downloads && cachedDownloads === undefined) {
    // An older count beats none; it stays cached as it was, so the next run asks again.
    if (weeklyDownloads === null && fallback !== undefined) weeklyDownloads = fallback;
    else ctx.cache?.set(opts.downloads.key, weeklyDownloads, ctx.now);
  }
  return { doc, fromCache, weeklyDownloads };
}
