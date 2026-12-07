import { DEFAULT_POLICY } from '../src/checks.js';
import type { Packument } from '../src/adapters/npm.js';
import type { LookupContext, PackageFacts, Policy } from '../src/types.js';

export const NOW = new Date('2026-11-20T12:00:00Z');
const DAY = 86_400_000;
const HOUR = 3_600_000;

export const daysAgo = (n: number): string => new Date(NOW.getTime() - n * DAY).toISOString();
export const hoursAgo = (n: number): string => new Date(NOW.getTime() - n * HOUR).toISOString();

export interface VersionSpec {
  v: string;
  at: string;
  scripts?: Record<string, string>;
  deprecated?: string;
  description?: string;
  gypfile?: boolean;
}

/** Builds a minimal registry document. `latest` defaults to the last version given. */
export function packument(opts: {
  name: string;
  created?: string;
  versions: VersionSpec[];
  tags?: Record<string, string>;
}): Packument {
  const time: Record<string, unknown> = { created: opts.created ?? opts.versions[0]?.at, modified: NOW.toISOString() };
  const versions: NonNullable<Packument['versions']> = {};
  for (const spec of opts.versions) {
    time[spec.v] = spec.at;
    versions[spec.v] = {
      version: spec.v,
      scripts: spec.scripts,
      deprecated: spec.deprecated,
      description: spec.description,
      gypfile: spec.gypfile,
    };
  }
  const last = opts.versions[opts.versions.length - 1]?.v;
  return { name: opts.name, 'dist-tags': opts.tags ?? (last ? { latest: last } : {}), versions, time };
}

/**
 * `body` is sent as JSON, `raw` as is (text or bytes).
 * 'hang': never answers; rejects only when the request's signal aborts.
 */
export type Route =
  | { status: number; body?: unknown; raw?: string | Uint8Array; headers?: Record<string, string> }
  | Error
  | 'hang';

export type MockFetch = typeof fetch & {
  /** URLs requested, in order. */
  calls: string[];
  /** Request headers, in the same order. */
  headers: Array<Record<string, string>>;
};

/** A fetch that answers from a URL -> response table and records what was asked. */
export function mockFetch(routes: Record<string, Route>): MockFetch {
  const calls: string[] = [];
  const headers: Array<Record<string, string>> = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    headers.push({ ...(init?.headers as Record<string, string> | undefined) });
    const route = routes[url];
    if (route === undefined) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    if (route === 'hang') {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }
    if (route instanceof Error) throw route;
    const body =
      route.status === 304 ? null : route.raw instanceof Uint8Array ? new Blob([route.raw as Uint8Array<ArrayBuffer>]) : (route.raw ?? JSON.stringify(route.body ?? {}));
    return new Response(body, { status: route.status, headers: route.headers });
  }) as MockFetch;
  fn.calls = calls;
  fn.headers = headers;
  return fn;
}

export const REG = 'https://registry.npmjs.org';
export const DL = 'https://api.npmjs.org/downloads/point/last-week';

export function ctx(fetchImpl: typeof fetch, overrides: Partial<LookupContext> = {}): LookupContext {
  return { now: NOW, policy: DEFAULT_POLICY, fetch: fetchImpl, timeoutMs: 1_000, ...overrides };
}

/** Facts for an old, popular, script-free package; override what a test cares about. */
export function facts(overrides: Partial<PackageFacts> = {}): PackageFacts {
  return {
    ecosystem: 'npm',
    name: 'left-pad-ish',
    registry: REG,
    exists: true,
    version: '1.0.0',
    createdAt: new Date(daysAgo(3_000)),
    versionPublishedAt: new Date(daysAgo(400)),
    weeklyDownloads: 5_000_000,
    installScripts: {},
    ...overrides,
  };
}

export const policy = (overrides: Partial<Policy> = {}): Policy => ({ ...DEFAULT_POLICY, ...overrides });
