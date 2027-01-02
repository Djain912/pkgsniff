import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { npmAdapter, parseNpmSpec, resolveNpmVersion, slimPackument } from '../src/adapters/npm.js';
import { defaultCacheDir, FileCache, MemoryCache } from '../src/cache.js';
import type { LookupContext } from '../src/types.js';
import { ctx, daysAgo, DL, mockFetch, NOW, packument, REG, type Route } from './helpers.js';

const HOUR = 3_600_000;
const at = (hoursFromNow: number) => new Date(NOW.getTime() + hoursFromNow * HOUR);
const COOLDOWN = 72 * HOUR;

describe('FileCache', () => {
  const fresh = () => new FileCache(mkdtempSync(path.join(tmpdir(), 'pkgsniff-cache-')));

  it('stores and reads back values with their time', () => {
    const cache = fresh();
    cache.set('npm:packument:x', { a: [1, 2] }, NOW);
    expect(cache.get('npm:packument:x')).toEqual({ value: { a: [1, 2] }, storedAt: NOW });
    expect(cache.get('npm:packument:other')).toBeUndefined();
  });

  it('treats unreadable entries as misses', () => {
    const cache = fresh();
    cache.set('k', 1, NOW);
    const [file] = readdirSync(cache.dir);
    writeFileSync(path.join(cache.dir, file!), '{ broken');
    expect(cache.get('k')).toBeUndefined();
  });

  it('clear removes only its own entries', () => {
    const cache = fresh();
    cache.set('a', 1, NOW);
    cache.set('b', 2, NOW);
    writeFileSync(path.join(cache.dir, 'notes.txt'), 'keep me');
    expect(cache.clear()).toBe(2);
    expect(readdirSync(cache.dir)).toEqual(['notes.txt']);
    expect(cache.get('a')).toBeUndefined();
  });

  it('never throws when the folder cannot be written', () => {
    const blocker = path.join(mkdtempSync(path.join(tmpdir(), 'pkgsniff-cache-')), 'file');
    writeFileSync(blocker, '');
    const cache = new FileCache(blocker); // a file where the folder should be
    expect(() => cache.set('k', 1, NOW)).not.toThrow();
    expect(cache.get('k')).toBeUndefined();
    expect(cache.clear()).toBe(0);
  });

  it('deletes entries not written for 30 days, at most once a day', () => {
    const cache = fresh();
    cache.set('old', 1, NOW); // the first write prunes (nothing yet) and marks the folder
    cache.set('new', 2, NOW);
    const day = 24 * HOUR;
    const oldFile = path.join(cache.dir, `${createHash('sha256').update('old').digest('hex').slice(0, 40)}.json`);
    const then = (Date.now() - 31 * day) / 1000;
    utimesSync(oldFile, then, then);
    expect(cache.prune()).toBe(0); // pruned less than a day ago
    expect(cache.prune(Date.now() + 2 * day)).toBe(1);
    expect(cache.get('old')).toBeUndefined();
    expect(cache.get('new')?.value).toBe(2);
  });

  it('picks the platform cache folder, or PKGSNIFF_CACHE_DIR', () => {
    expect(defaultCacheDir({ PKGSNIFF_CACHE_DIR: '/tmp/og' }, 'linux')).toBe(path.resolve('/tmp/og'));
    expect(defaultCacheDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32')).toBe(
      path.join('C:\\Users\\u\\AppData\\Local', 'pkgsniff'),
    );
    expect(defaultCacheDir({ XDG_CACHE_HOME: '/home/u/.cache' }, 'linux')).toBe(path.join('/home/u/.cache', 'pkgsniff'));
  });
});

describe('registry keys that clash with Object.prototype', () => {
  it('keeps "__proto__" and "constructor" as plain keys, and never takes them for versions or tags', () => {
    const doc = JSON.parse(
      JSON.stringify(packument({ name: 'odd', versions: [{ v: '1.0.0', at: daysAgo(400), dependencies: { constructor: '^1' } }] })),
    );
    doc.versions = JSON.parse(`{"__proto__": {"version": "x"}, "1.0.0": ${JSON.stringify(doc.versions['1.0.0'])}}`);
    doc.time.constructor = daysAgo(1);
    const slim = slimPackument(doc);
    expect(Object.keys(slim.versions!)).toEqual(['__proto__', '1.0.0']);
    expect(slim.versions!['1.0.0']!.deps).toEqual({ constructor: '^1' });
    expect(Object.keys(slim.time!)).not.toContain('constructor');
    for (const latest of ['constructor', 'toString', '__proto__']) {
      expect(resolveNpmVersion({ ...slim, 'dist-tags': { latest } }, 'latest', NOW, 0)).toEqual({ reason: 'there is no "latest" tag' });
    }
    expect(resolveNpmVersion(slim, 'constructor', NOW, 0)).toEqual({ reason: 'there is no "constructor" tag' });
  });
});

describe('slimPackument', () => {
  const full = packument({
    name: 'demo',
    versions: [
      { v: '1.0.0', at: daysAgo(400), scripts: { test: 'jest', build: 'tsc', postinstall: 'node x.js' } },
      { v: '1.1.0', at: daysAgo(100), deprecated: 'use 2.x' },
      { v: '2.0.0', at: daysAgo(10), gypfile: true, description: 'A long description that is dropped' },
      { v: '0.0.1-security', at: daysAgo(5), description: 'security holding package' },
    ],
    tags: { latest: '2.0.0', legacy: '1.1.0' },
  });

  it('keeps only what the checks read', () => {
    expect(slimPackument(full)).toEqual({
      name: 'demo',
      'dist-tags': { latest: '2.0.0', legacy: '1.1.0' },
      versions: {
        '1.0.0': { scripts: { postinstall: 'node x.js' } },
        '1.1.0': { deprecated: 'use 2.x' },
        '2.0.0': { gypfile: true },
        '0.0.1-security': { description: 'security holding package' },
      },
      time: {
        created: daysAgo(400),
        '1.0.0': daysAgo(400),
        '1.1.0': daysAgo(100),
        '2.0.0': daysAgo(10),
        '0.0.1-security': daysAgo(5),
      },
    });
  });

  it('resolves exactly like the full document', () => {
    for (const range of ['latest', 'legacy', '^1', '1.0.0', '^9', 'nope']) {
      expect(resolveNpmVersion(slimPackument(full), range, NOW, COOLDOWN)).toEqual(
        resolveNpmVersion(full, range, NOW, COOLDOWN),
      );
    }
  });
});

describe('npm lookups through the cache', () => {
  const doc = packument({
    name: 'demo',
    versions: [
      { v: '1.0.0', at: daysAgo(400) },
      { v: '1.1.0', at: daysAgo(200) },
    ],
  });
  const routes = (extra: Record<string, Route> = {}): Record<string, Route> => ({
    [`${REG}/demo`]: { status: 200, body: doc, headers: { etag: 'W/"v1"' } },
    [`${DL}/demo`]: { status: 200, body: { downloads: 5_000 } },
    ...extra,
  });
  const run = async (cache: MemoryCache, now: Date, r = routes(), range = 'latest') => {
    const f = mockFetch(r);
    const c: LookupContext = { ...ctx(f), cache, now };
    const facts = await npmAdapter.lookup(parseNpmSpec(range === 'latest' ? 'demo' : `demo@${range}`), c);
    return { facts, f };
  };

  it('answers a repeat lookup within 24 hours without the network', async () => {
    const cache = new MemoryCache();
    const first = await run(cache, NOW);
    expect(first.facts).toMatchObject({ version: '1.1.0', weeklyDownloads: 5_000, fromCache: false });
    expect(first.f.calls).toHaveLength(2);

    const second = await run(cache, at(23));
    expect(second.f.calls).toEqual([]);
    expect(second.facts).toMatchObject({ version: '1.1.0', weeklyDownloads: 5_000, fromCache: true });
    expect(second.facts.createdAt).toEqual(first.facts.createdAt);
  });

  it('revalidates a stale copy with its ETag and keeps it on 304', async () => {
    const cache = new MemoryCache();
    await run(cache, NOW);
    const stale = await run(cache, at(25), routes({ [`${REG}/demo`]: { status: 304 } }));
    expect(stale.f.headers[stale.f.calls.indexOf(`${REG}/demo`)]).toMatchObject({ 'if-none-match': 'W/"v1"' });
    expect(stale.facts).toMatchObject({ version: '1.1.0', fromCache: false });

    // The 304 refreshed the entry, so the next lookup is offline again.
    expect((await run(cache, at(26))).f.calls).toEqual([]);
  });

  it('fetches again when the cached copy is too old to know the version asked for', async () => {
    const cache = new MemoryCache();
    await run(cache, NOW);
    const newer = packument({
      name: 'demo',
      versions: [
        { v: '1.0.0', at: daysAgo(400) },
        { v: '1.1.0', at: daysAgo(200) },
        { v: '2.0.0', at: daysAgo(5) },
      ],
    });
    const result = await run(cache, at(2), routes({ [`${REG}/demo`]: { status: 200, body: newer } }), '2.0.0');
    expect(result.facts).toMatchObject({ version: '2.0.0', fromCache: false });
    expect(result.f.calls).toEqual([`${REG}/demo`]); // downloads still came from the cache
  });

  it('remembers missing packages for an hour', async () => {
    const cache = new MemoryCache();
    const missing = { [`${REG}/demo`]: { status: 404 } } as Record<string, Route>;
    expect((await run(cache, NOW, missing)).facts.exists).toBe(false);

    const soon = await run(cache, at(0.5), missing);
    expect(soon.facts).toMatchObject({ exists: false, fromCache: true });
    expect(soon.f.calls).toEqual([]);

    const later = await run(cache, at(1.5));
    expect(later.facts).toMatchObject({ exists: true, fromCache: false });
  });

  it('does not cache registry failures', async () => {
    const cache = new MemoryCache();
    await expect(run(cache, NOW, { [`${REG}/demo`]: { status: 500 } })).rejects.toThrow(/HTTP 500/);
    expect(cache.entries.size).toBe(0);
  });

  it('remembers an unknown download count for 10 minutes only', async () => {
    const cache = new MemoryCache();
    const first = await run(cache, NOW, routes({ [`${DL}/demo`]: new Error('ECONNRESET') }));
    expect(first.facts.weeklyDownloads).toBeNull();
    expect(cache.get(`npm:downloads:demo`)?.value).toBeNull();

    const soon = await run(cache, new Date(NOW.getTime() + 5 * 60_000));
    expect(soon.f.calls).toEqual([]); // neither the document nor the count is asked for again
    expect(soon.facts.weeklyDownloads).toBeNull();

    const later = await run(cache, new Date(NOW.getTime() + 11 * 60_000));
    expect(later.f.calls).toEqual([`${DL}/demo`]);
    expect(later.facts.weeklyDownloads).toBe(5_000);
  });

  it('keeps registries apart', async () => {
    const cache = new MemoryCache();
    await run(cache, NOW);
    const f = mockFetch({ 'https://npm.internal/demo': { status: 200, body: doc } });
    await npmAdapter.lookup(parseNpmSpec('demo'), { ...ctx(f), cache, registry: 'https://npm.internal' });
    expect(f.calls).toEqual(['https://npm.internal/demo']);
  });
});
