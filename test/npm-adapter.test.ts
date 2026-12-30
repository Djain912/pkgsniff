import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { npmAdapter, parseNpmSpec, resolveNpmVersion, type Packument } from '../src/adapters/npm.js';
import { retryAfterMs } from '../src/adapters/shared.js';
import { checkPackages } from '../src/guard.js';
import { UsageError } from '../src/types.js';
import { ctx, daysAgo, DL, hoursAgo, mockFetch, NOW, packument, REG } from './helpers.js';

const HOUR = 3_600_000;
const COOLDOWN = 72 * HOUR;
const isNumber = JSON.parse(
  readFileSync(new URL('./fixtures/is-number.json', import.meta.url), 'utf8'),
) as Packument;

describe('parseNpmSpec', () => {
  it.each([
    ['react', 'react', 'latest'],
    ['react@18', 'react', '18'],
    ['react@^18.2.0', 'react', '^18.2.0'],
    ['react@next', 'react', 'next'],
    ['@types/node', '@types/node', 'latest'],
    ['@types/node@20.1.0', '@types/node', '20.1.0'],
    ['lodash@>=4 <5', 'lodash', '>=4 <5'],
    ['JSONStream', 'JSONStream', 'latest'],
  ])('%s -> %s @ %s', (raw, name, range) => {
    expect(parseNpmSpec(raw)).toEqual({ raw, name, range });
  });

  it.each([
    'github:user/repo',
    'user/repo',
    'git+https://github.com/a/b.git',
    'https://example.com/pkg.tgz',
    './local-folder',
    '..',
    'file:../x',
    'C:\\pkgs\\x',
    'thing.tgz',
  ])('rejects non-registry spec %s', (raw) => {
    expect(() => parseNpmSpec(raw)).toThrow(/not a registry package/);
  });

  it.each(['@types', 'bad name', '@scope/', 'react@npm:preact', 'react@not a range!'])('rejects %s', (raw) => {
    expect(() => parseNpmSpec(raw)).toThrow(UsageError);
  });
});

describe('resolveNpmVersion', () => {
  const doc = packument({
    name: 'demo',
    versions: [
      { v: '1.0.0', at: daysAgo(400) },
      { v: '1.1.0', at: daysAgo(100) },
      { v: '2.0.0', at: daysAgo(20) },
      { v: '2.1.0', at: hoursAgo(6) },
      { v: '3.0.0-beta.1', at: hoursAgo(2) },
    ],
    tags: { latest: '2.1.0', beta: '3.0.0-beta.1' },
  });

  it('holds back a latest that is inside the cooldown', () => {
    expect(resolveNpmVersion(doc, 'latest', NOW, COOLDOWN)).toEqual({
      version: '2.0.0',
      skippedNewer: { version: '2.1.0', publishedAt: new Date(hoursAgo(6)) },
    });
  });

  it('does the same inside a range', () => {
    expect(resolveNpmVersion(doc, '^2', NOW, COOLDOWN).version).toBe('2.0.0');
    expect(resolveNpmVersion(doc, '^1', NOW, COOLDOWN)).toEqual({ version: '1.1.0' });
  });

  it('keeps an exact pin even when it is fresh', () => {
    expect(resolveNpmVersion(doc, '2.1.0', NOW, COOLDOWN)).toEqual({ version: '2.1.0' });
  });

  it('uses the newest version when the cooldown is off', () => {
    expect(resolveNpmVersion(doc, 'latest', NOW, 0)).toEqual({ version: '2.1.0' });
  });

  it('never falls back from a prerelease tag to a different line', () => {
    expect(resolveNpmVersion(doc, 'beta', NOW, COOLDOWN)).toEqual({ version: '3.0.0-beta.1' });
  });

  it('does not go above latest when latest satisfies the range', () => {
    const d = packument({
      name: 'demo',
      versions: [
        { v: '1.0.0', at: daysAgo(400) },
        { v: '1.2.0', at: daysAgo(300) },
      ],
      tags: { latest: '1.0.0' },
    });
    expect(resolveNpmVersion(d, '^1', NOW, COOLDOWN).version).toBe('1.0.0');
  });

  it('explains what cannot be resolved', () => {
    expect(resolveNpmVersion(doc, '^9', NOW, COOLDOWN).reason).toBe('no version matches "^9"');
    expect(resolveNpmVersion(doc, 'canary', NOW, COOLDOWN).reason).toBe('there is no "canary" tag');
    expect(resolveNpmVersion({ time: { unpublished: {} } }, 'latest', NOW, COOLDOWN).reason).toBe(
      'every version was unpublished',
    );
  });
});

describe('npmAdapter.lookup', () => {
  it('reads a real registry document (is-number)', async () => {
    const f = mockFetch({
      [`${REG}/is-number`]: { status: 200, body: isNumber },
      [`${DL}/is-number`]: { status: 200, body: { downloads: 237_403_481 } },
    });
    const facts = await npmAdapter.lookup(parseNpmSpec('is-number'), ctx(f));
    expect(facts).toMatchObject({
      exists: true,
      version: '7.0.0',
      weeklyDownloads: 237_403_481,
      installScripts: {},
      removedForSecurity: false,
    });
    expect(facts.createdAt?.toISOString()).toBe('2014-09-22T01:58:51.592Z');
    expect(npmAdapter.pinnedSpec(parseNpmSpec('is-number'), facts)).toBe('is-number@7.0.0');
  });

  it('reports a missing package', async () => {
    const facts = await npmAdapter.lookup(parseNpmSpec('no-such-pkg-xyz'), ctx(mockFetch({})));
    expect(facts.exists).toBe(false);
  });

  it('does not wait for the downloads API once the package is known to be missing', async () => {
    const f = mockFetch({ [`${DL}/no-such-pkg-xyz`]: 'hang' });
    const facts = await npmAdapter.lookup(parseNpmSpec('no-such-pkg-xyz'), ctx(f, { timeoutMs: 60_000 }));
    expect(facts).toMatchObject({ exists: false, weeklyDownloads: null });
  });

  it('waits for downloads when the package exists', async () => {
    const doc = packument({ name: 'a', versions: [{ v: '1.0.0', at: daysAgo(500) }] });
    const f = mockFetch({ [`${REG}/a`]: { status: 200, body: doc }, [`${DL}/a`]: { status: 200, body: { downloads: 7 } } });
    expect((await npmAdapter.lookup(parseNpmSpec('a'), ctx(f))).weeklyDownloads).toBe(7);
  });

  it('encodes scoped names and reads install scripts', async () => {
    const doc = packument({
      name: '@acme/native',
      versions: [{ v: '1.0.0', at: daysAgo(500), scripts: { postinstall: 'node build.js', test: 'jest' } }],
    });
    const f = mockFetch({
      [`${REG}/@acme%2Fnative`]: { status: 200, body: doc },
      [`${DL}/@acme/native`]: { status: 200, body: { downloads: 12 } },
    });
    const facts = await npmAdapter.lookup(parseNpmSpec('@acme/native'), ctx(f));
    expect(facts.installScripts).toEqual({ postinstall: 'node build.js' });
    expect(facts.weeklyDownloads).toBe(12);
  });

  it('counts an implicit node-gyp build as an install script', async () => {
    const doc = packument({ name: 'gyp-thing', versions: [{ v: '1.0.0', at: daysAgo(500), gypfile: true }] });
    const f = mockFetch({ [`${REG}/gyp-thing`]: { status: 200, body: doc } });
    const facts = await npmAdapter.lookup(parseNpmSpec('gyp-thing'), ctx(f));
    expect(Object.keys(facts.installScripts)).toEqual(['install']);
  });

  it('flags npm security placeholders', async () => {
    const doc = packument({
      name: 'evil',
      versions: [{ v: '0.0.1-security', at: daysAgo(100), description: 'security holding package' }],
    });
    const f = mockFetch({ [`${REG}/evil`]: { status: 200, body: doc } });
    expect((await npmAdapter.lookup(parseNpmSpec('evil'), ctx(f))).removedForSecurity).toBe(true);
  });

  it('treats download API failures as unknown, and a 404 there as zero', async () => {
    const doc = packument({ name: 'a', versions: [{ v: '1.0.0', at: daysAgo(500) }] });
    const down = mockFetch({ [`${REG}/a`]: { status: 200, body: doc }, [`${DL}/a`]: new Error('ECONNRESET') });
    expect((await npmAdapter.lookup(parseNpmSpec('a'), ctx(down))).weeklyDownloads).toBeNull();
    const none = mockFetch({ [`${REG}/a`]: { status: 200, body: doc } });
    expect((await npmAdapter.lookup(parseNpmSpec('a'), ctx(none))).weeklyDownloads).toBe(0);
  });

  it('uses a custom registry and skips the public downloads API', async () => {
    const doc = packument({ name: 'a', versions: [{ v: '1.0.0', at: daysAgo(500) }] });
    const f = mockFetch({ ['https://npm.internal/a']: { status: 200, body: doc } });
    const facts = await npmAdapter.lookup(parseNpmSpec('a'), ctx(f, { registry: 'https://npm.internal/' }));
    expect(facts.weeklyDownloads).toBeNull();
    expect(f.calls).toEqual(['https://npm.internal/a']);
  });
});

describe('checkPackages', () => {
  it('fails closed when the registry cannot be reached', async () => {
    const f = mockFetch({ [`${REG}/react`]: new TypeError('fetch failed') });
    const result = await checkPackages(npmAdapter, [parseNpmSpec('react')], ctx(f));
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings[0]!.check).toBe('registry');
    expect(result.reports[0]!.installSpec).toBeUndefined();
  });

  it('fails closed on registry errors, after asking once more', async () => {
    const f = mockFetch({ [`${REG}/react`]: { status: 503 } });
    const result = await checkPackages(npmAdapter, [parseNpmSpec('react')], ctx(f));
    expect(result.reports[0]!.findings[0]!.message).toContain('HTTP 503');
    expect(f.calls.filter((u) => u === `${REG}/react`)).toHaveLength(2);
  });

  it.each([
    ['a rate limit', { status: 429 }],
    ['a server error', { status: 502 }],
    ['a dropped connection', new TypeError('fetch failed')],
  ] as const)('passes when the registry answers on the second try after %s', async (_, first) => {
    const fails = mockFetch({ [`${REG}/is-number`]: first });
    const works = mockFetch({ [`${REG}/is-number`]: { status: 200, body: isNumber }, [`${DL}/is-number`]: { status: 200, body: { downloads: 1e8 } } });
    let tries = 0;
    const f = ((url: string, init?: RequestInit) => (url === `${REG}/is-number` && tries++ === 0 ? fails : works)(url, init)) as typeof fetch;
    const result = await checkPackages(npmAdapter, [parseNpmSpec('is-number@^7')], ctx(f));
    expect(result.verdict).toBe('pass');
    expect(tries).toBe(2);
  });

  it("doesn't wait for a long Retry-After: the rate limit blocks", async () => {
    const f = mockFetch({ [`${REG}/react`]: { status: 429, headers: { 'retry-after': '60' } } });
    const result = await checkPackages(npmAdapter, [parseNpmSpec('react')], ctx(f));
    expect(result.reports[0]!.findings[0]!.message).toContain('HTTP 429');
    expect(f.calls.filter((u) => u === `${REG}/react`)).toHaveLength(1);
  });

  it('names the rate limit, not a timeout, when the wait for the second try runs out of time', async () => {
    const f = mockFetch({ [`${REG}/react`]: { status: 429, headers: { 'retry-after': '2' } } });
    const result = await checkPackages(npmAdapter, [parseNpmSpec('react')], ctx(f, { timeoutMs: 100 }));
    expect(result.reports[0]!.findings[0]!.message).toContain('HTTP 429');
    expect(f.calls.filter((u) => u === `${REG}/react`)).toHaveLength(1);
  });

  it.each([
    [null, 0],
    ['2', 2_000],
    ['-1', 0],
    ['soon', 0],
    [new Date(NOW.getTime() + 2_000).toUTCString(), 2_000],
  ])('reads Retry-After %s as %i ms', (value, ms) => {
    expect(retryAfterMs(value, NOW.getTime())).toBe(ms);
  });

  it('pins the checked version for install and blocks the whole batch on one bad package', async () => {
    const f = mockFetch({
      [`${REG}/is-number`]: { status: 200, body: isNumber },
      [`${DL}/is-number`]: { status: 200, body: { downloads: 1e8 } },
    });
    const result = await checkPackages(
      npmAdapter,
      [parseNpmSpec('is-number@^7'), parseNpmSpec('totally-made-up-pkg')],
      ctx(f),
    );
    expect(result.reports.map((r) => [r.verdict, r.installSpec])).toEqual([
      ['pass', 'is-number@7.0.0'],
      ['block', undefined],
    ]);
    expect(result.verdict).toBe('block');
  });
});

describe('npmAdapter.installCommands', () => {
  const a = [{ request: parseNpmSpec('a'), spec: 'a@1.0.0' }];
  const run = (...args: Parameters<typeof npmAdapter.installCommands>) => npmAdapter.installCommands(...args);

  it('puts flags before the pinned packages', () => {
    expect(run(a, ['-D'], 'npm')).toEqual([{ command: 'npm', args: ['install', '-D', 'a@1.0.0'] }]);
  });

  it('uses "add" for pnpm, yarn and bun, and "install" when no packages are named', () => {
    expect(run(a, [], 'pnpm')).toEqual([{ command: 'pnpm', args: ['add', 'a@1.0.0'] }]);
    expect(run(a, ['-D'], 'yarn')[0]!.args).toEqual(['add', '-D', 'a@1.0.0']);
    expect(run(a, [], 'bun')[0]!.args).toEqual(['add', 'a@1.0.0']);
    expect(run([], ['--frozen-lockfile'], 'pnpm')[0]!.args).toEqual(['install', '--frozen-lockfile']);
  });
});
