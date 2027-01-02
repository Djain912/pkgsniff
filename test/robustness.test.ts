// What happens when the stats APIs rate-limit, and when many packages are checked at once.
// Each case comes from a live run: checking 150 npm packages at once timed out on the big
// registry documents and set off the downloads API's rate limit (HTTP 429), and with the counts
// unknown sqlite3, argon2 and canvas were blocked for their install scripts.

import { describe, expect, it } from 'vitest';
import { npmAdapter, parseNpmSpec } from '../src/adapters/npm.js';
import { createPypiAdapter, parsePypiSpec } from '../src/adapters/pypi.js';
import { MemoryCache } from '../src/cache.js';
import { checkPackages } from '../src/guard.js';
import { ctx, daysAgo, DL, mockFetch, NOW, packument, REG, type Route } from './helpers.js';

const DAY = 86_400_000;
const tags = (findings: Array<{ check: string; severity: string }>) => findings.map((f) => `${f.check}:${f.severity}`);
const npmPkg = (name: string, downloads: Route, scripts?: Record<string, string>): Record<string, Route> => ({
  [`${REG}/${name.replace('/', '%2F')}`]: {
    status: 200,
    body: packument({ name, created: daysAgo(3000), versions: [{ v: '6.0.1', at: daysAgo(300), scripts }] }),
  },
  [`${DL}/${name}`]: downloads,
});
const RATE_LIMITED: Route = { status: 429, body: { error: 'Too many requests' } };

describe('when the downloads API rate-limits', () => {
  const nativeScript = { install: 'prebuild-install -r napi || node-gyp rebuild' };

  it('a name on the popular list still counts as widely used', async () => {
    const f = mockFetch(npmPkg('sqlite3', RATE_LIMITED, nativeScript));
    const result = await checkPackages(npmAdapter, [parseNpmSpec('sqlite3')], ctx(f));
    expect(result.reports[0]!.facts?.knownPopular).toBe('download count unavailable; on the list of popular npm packages');
    expect(tags(result.reports[0]!.findings)).toEqual(['install-scripts:warn']);
    expect(result.verdict).toBe('warn');
  });

  it('an unknown name is still treated as unknown (and blocked for install scripts)', async () => {
    const f = mockFetch(npmPkg('some-native-thing', RATE_LIMITED, nativeScript));
    const result = await checkPackages(npmAdapter, [parseNpmSpec('some-native-thing')], ctx(f));
    expect(result.reports[0]!.facts?.knownPopular).toBeUndefined();
    expect(tags(result.reports[0]!.findings)).toEqual(['popularity:info', 'install-scripts:block']);
  });

  it('a popular name on another registry gets no such pass', async () => {
    const routes = { ['https://npm.internal.example/sqlite3']: { status: 200, body: packument({ name: 'sqlite3', created: daysAgo(3000), versions: [{ v: '6.0.1', at: daysAgo(300) }] }) } } as Record<string, Route>;
    const facts = await npmAdapter.lookup(parseNpmSpec('sqlite3'), ctx(mockFetch(routes), { registry: 'https://npm.internal.example' }));
    expect(facts.knownPopular).toBeUndefined();
  });

  it('uses a cached count under 30 days old instead, and keeps asking', async () => {
    const cache = new MemoryCache();
    const at = (days: number) => new Date(NOW.getTime() + days * DAY);
    const lookup = (days: number, downloads: Route) => {
      const f = mockFetch(npmPkg('quiet-native', downloads));
      return npmAdapter.lookup(parseNpmSpec('quiet-native'), { ...ctx(f), cache, now: at(days) }).then((facts) => ({ facts, f }));
    };
    expect((await lookup(0, { status: 200, body: { downloads: 25_000 } })).facts.weeklyDownloads).toBe(25_000);
    // Two days later the count is stale and the API is rate-limited: the old count stands.
    const later = await lookup(2, RATE_LIMITED);
    expect(later.facts.weeklyDownloads).toBe(25_000);
    expect(later.f.calls).toContain(`${DL}/quiet-native`);
    // Not remembered as unknown: the next run asks again, and a real answer replaces the old count.
    expect((await lookup(2.01, { status: 200, body: { downloads: 31_000 } })).facts.weeklyDownloads).toBe(31_000);
    // A count over 30 days old is too old to stand in.
    expect((await lookup(40, RATE_LIMITED)).facts.weeklyDownloads).toBeNull();
  });

  it('PyPI: a popular project counts as widely used when pypistats fails', async () => {
    const pypi = createPypiAdapter({ python: 'python', pythonVersion: '3.12.10', platform: 'win32', arch: 'x64' });
    const index = { name: 'numpy', versions: ['2.0.0'], files: [{ filename: 'numpy-2.0.0.tar.gz', 'upload-time': daysAgo(300), yanked: false }] };
    const f = mockFetch({
      ['https://pypi.org/simple/numpy/']: { status: 200, body: index },
      ['https://pypistats.org/api/packages/numpy/recent']: RATE_LIMITED,
    });
    const result = await checkPackages(pypi, [parsePypiSpec('numpy')], ctx(f));
    expect(result.reports[0]!.facts?.knownPopular).toBe('download count unavailable; on the list of popular PyPI projects');
    // Source-only here, so its build runs: a warning for a known project, not a block.
    expect(tags(result.reports[0]!.findings)).toEqual(['install-scripts:warn']);
  });
});

describe('checking many packages at once', () => {
  it('looks up at most 16 at a time, and keeps the order', async () => {
    const names = Array.from({ length: 50 }, (_, i) => `pkg-${i}`);
    let inFlight = 0;
    let most = 0;
    const routes: Record<string, Route> = {};
    for (const name of names) Object.assign(routes, npmPkg(name, { status: 200, body: { downloads: 50_000 } }));
    const inner = mockFetch(routes);
    const slow = (async (url: string, init?: RequestInit) => {
      const doc = url.startsWith(REG);
      if (doc) most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await inner(url, init);
      } finally {
        if (doc) inFlight--;
      }
    }) as unknown as typeof fetch;
    const result = await checkPackages(npmAdapter, names.map(parseNpmSpec), ctx(slow));
    expect(most).toBeLessThanOrEqual(16);
    expect(most).toBeGreaterThan(1);
    expect(result.reports.map((r) => r.request.name)).toEqual(names);
    expect(result.verdict).toBe('pass');
  });
});

describe('when OSV.dev does not answer', () => {
  it('names the checks it could not run', async () => {
    const { mockOsv, policy } = await import('./helpers.js');
    const { DEFAULT_CHECKS } = await import('../src/check-list.js');
    const routes = npmPkg('left-pad', { status: 200, body: { downloads: 5_000_000 } });
    const run = async (on: string[], off: string[]) => {
      const checks = new Set(DEFAULT_CHECKS) as Set<string>;
      for (const id of on) checks.add(id);
      for (const id of off) checks.delete(id);
      const result = await checkPackages(
        npmAdapter,
        [parseNpmSpec('left-pad')],
        ctx(mockFetch(routes), { post: mockOsv({}, new Error('ECONNRESET')), policy: policy({ checks: checks as never }) }),
      );
      return result.reports[0]!.findings.map((f) => `${f.check}:${f.severity} ${f.message}`);
    };
    expect(await run([], [])).toEqual(['malware:info Could not ask OSV.dev about known malware (ECONNRESET).']);
    expect(await run(['vulnerabilities'], [])).toEqual(['malware:info Could not ask OSV.dev about known malware and vulnerabilities (ECONNRESET).']);
    expect(await run(['vulnerabilities'], ['malware'])).toEqual(['vulnerabilities:info Could not ask OSV.dev about known vulnerabilities (ECONNRESET).']);
  });

  it('blocks for an AI agent and with --strict, which fail closed', async () => {
    const { mockOsv, policy } = await import('./helpers.js');
    for (const mode of [{ strict: true }, { agent: 'Claude Code' }]) {
      const result = await checkPackages(
        npmAdapter,
        [parseNpmSpec('left-pad')],
        ctx(mockFetch(npmPkg('left-pad', { status: 200, body: { downloads: 5_000_000 } })), { post: mockOsv({}, new Error('ECONNRESET')), policy: policy(mode) }),
      );
      expect(result.reports[0]!.findings.map((f) => `${f.check}:${f.severity}`)).toEqual(['malware:warn']);
      expect(result.reports[0]!.verdict).toBe('block');
    }
  });
});
