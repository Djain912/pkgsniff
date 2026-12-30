import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createPypiAdapter,
  normalizePypiName,
  parsePypiSpec,
  parseRequiresDist,
  previousPypiVersion,
  resolvePypiVersion,
  slimSimpleIndex,
  slimTopProjects,
  TOP_PYPI,
  wheelSupported,
  type PythonEnv,
} from '../src/adapters/pypi.js';
import { MemoryCache } from '../src/cache.js';
import { DEFAULT_CHECKS } from '../src/check-list.js';
import { evaluate } from '../src/checks.js';
import { importNameHint } from '../src/import-names.js';
import { checkPackages } from '../src/guard.js';
import { UsageError } from '../src/types.js';
import { ctx, daysAgo, hoursAgo, mockFetch, NOW, policy, type Route } from './helpers.js';

const COOLDOWN = 72 * 3_600_000;
const WIN: PythonEnv = { python: 'python', pythonVersion: '3.12.10', platform: 'win32', arch: 'x64' };
const LINUX_ARM: PythonEnv = { python: 'python3', pythonVersion: '3.12.1', platform: 'linux', arch: 'arm64' };
const SIMPLE = 'https://pypi.org/simple';
const STATS = 'https://pypistats.org/api/packages';

const requestsIndex = JSON.parse(readFileSync(new URL('./fixtures/requests-simple.json', import.meta.url), 'utf8'));
const requests = slimSimpleIndex(requestsIndex);

interface FileSpec {
  v: string;
  at: string;
  /** Wheel tag, or false for no wheel. Default py3-none-any. */
  wheel?: string | false;
  sdist?: boolean;
  rp?: string;
  yanked?: string | boolean;
  /** PEP 740 provenance URL, or null for a file without one (an index that reports them). */
  provenance?: string | null;
  size?: number;
}

/** Builds a PEP 691 simple index answer. */
function simpleIndex(name: string, files: FileSpec[], status?: { status: string; reason?: string }) {
  const out: Array<Record<string, unknown>> = [];
  for (const f of files) {
    const common = {
      'upload-time': f.at,
      'requires-python': f.rp ?? null,
      yanked: f.yanked ?? false,
      ...(f.provenance !== undefined ? { provenance: f.provenance } : {}),
      ...(f.size !== undefined ? { size: f.size } : {}),
    };
    if (f.sdist !== false) out.push({ filename: `${name}-${f.v}.tar.gz`, ...common });
    if (f.wheel !== false) out.push({ filename: `${name.replace(/-/g, '_')}-${f.v}-${f.wheel ?? 'py3-none-any'}.whl`, ...common });
  }
  return { name, versions: [...new Set(files.map((f) => f.v))], files: out, ...(status ? { 'project-status': status } : {}) };
}

describe('parsePypiSpec', () => {
  it.each([
    ['requests', 'requests', '', undefined],
    ['requests==2.31.0', 'requests', '==2.31.0', undefined],
    ['requests >= 2, < 3', 'requests', '>= 2, < 3', undefined],
    ['requests[socks,security]~=2.31', 'requests', '~=2.31', ['socks', 'security']],
    ['Django (>=4.2)', 'Django', '>=4.2', undefined],
    ['httpx@0.27.0', 'httpx', '==0.27.0', undefined],
    ['httpx@latest', 'httpx', '', undefined],
    ['zope.interface', 'zope.interface', '', undefined],
  ])('%s', (raw, name, range, extras) => {
    expect(parsePypiSpec(raw)).toEqual({ raw, name, range, ...(extras ? { extras } : {}) });
  });

  it.each([
    'https://example.com/pkg.tar.gz',
    'git+https://github.com/psf/requests',
    './local',
    '.',
    'C:\\pkgs\\x',
    'dist/pkg-1.0-py3-none-any.whl',
    'pkg-1.0.tar.gz',
    'requests @ https://example.com/r.zip',
  ])('rejects non-index requirement %s', (raw) => {
    expect(() => parsePypiSpec(raw)).toThrow(/not a PyPI package/);
  });

  it.each([
    ['requests; python_version < "3.8"', /markers/],
    ['requests>=', /not a valid version specifier/],
    ['httpx@^0.27', /only exact versions work after @/],
    ['-bad', /not a valid Python package name/],
  ])('rejects %s', (raw, message) => {
    expect(() => parsePypiSpec(raw)).toThrow(UsageError);
    expect(() => parsePypiSpec(raw)).toThrow(message);
  });

  it('normalises names like pip', () => {
    expect(normalizePypiName('Zope.Interface')).toBe('zope-interface');
    expect(normalizePypiName('python__dateutil')).toBe('python-dateutil');
  });
});

describe('slimSimpleIndex (real requests index)', () => {
  it('groups files into releases with times, wheels, requirements and yanks', () => {
    expect(Object.keys(requests.releases).length).toBeGreaterThan(100);
    expect(requests.releases['2.34.2']).toEqual({
      sdist: true,
      wheels: ['py3-none-any'],
      uploadedAt: '2026-05-14T19:25:26.443000Z',
      requiresPython: '>=3.10',
      attested: true,
      size: 142856,
    });
    expect(requests.attestations).toBe(true);
    expect(requests.releases['2.32.0']?.yanked).toBe('Yanked due to conflicts with CVE-2024-35195 mitigation');
    expect(requests.status).toBe('active');
  });

  it('is much smaller than the index it came from', () => {
    expect(JSON.stringify(requests).length).toBeLessThan(JSON.stringify(requestsIndex).length / 3);
  });
});

describe('resolvePypiVersion', () => {
  const resolve = (range: string, env = WIN, project = requests) => resolvePypiVersion(project, range, NOW, COOLDOWN, env);

  it('picks what pip would on this Python', () => {
    expect(resolve('').version).toBe('2.34.2');
    expect(resolve('~=2.31.0').version).toBe('2.31.0');
    // requests 2.27 was the last release for Python 2.7.
    expect(resolve('', { ...WIN, pythonVersion: '2.7.18' }).version).toMatch(/^2\.27\./);
  });

  it('skips yanked releases unless pinned exactly', () => {
    expect(resolve('>=2.32.0,<2.32.2')).toEqual({ reason: 'no release matches ">=2.32.0,<2.32.2" on Python 3.12.10' });
    expect(resolve('==2.32.0').version).toBe('2.32.0');
  });

  it('holds back a release inside the cooldown', () => {
    const project = slimSimpleIndex(
      simpleIndex('demo', [
        { v: '1.0', at: daysAgo(300) },
        { v: '1.1', at: daysAgo(20) },
        { v: '1.2', at: hoursAgo(5) },
      ]),
    );
    expect(resolve('', WIN, project)).toEqual({
      version: '1.1',
      skippedNewer: { version: '1.2', publishedAt: new Date(hoursAgo(5)) },
    });
    expect(resolve('==1.2', WIN, project)).toEqual({ version: '1.2' });
  });

  it('leaves pre-releases out unless asked for', () => {
    const project = slimSimpleIndex(
      simpleIndex('demo', [
        { v: '1.0', at: daysAgo(300) },
        { v: '2.0b1', at: daysAgo(20) },
      ]),
    );
    expect(resolve('', WIN, project).version).toBe('1.0');
    expect(resolve('>=2.0b1', WIN, project).version).toBe('2.0b1');
  });

  it('only counts files that install on this platform', () => {
    const project = slimSimpleIndex(
      simpleIndex('nativepkg', [
        { v: '1.0', at: daysAgo(300), wheel: 'cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64', sdist: false },
        { v: '0.9', at: daysAgo(400), wheel: 'cp312-cp312-win_amd64', sdist: false },
      ]),
    );
    expect(resolve('', WIN, project).version).toBe('0.9');
    expect(resolve('', LINUX_ARM, project)).toEqual({
      reason: 'no release has a file that installs here (linux/arm64 on Python 3.12.1)',
    });
  });

  it('explains when no release supports this Python', () => {
    const project = slimSimpleIndex(simpleIndex('new-only', [{ v: '1.0', at: daysAgo(300), rp: '>=3.13' }]));
    expect(resolve('', WIN, project)).toEqual({ reason: 'no release supports Python 3.12.10' });
  });
});

describe('wheelSupported', () => {
  it.each([
    ['py3-none-any', WIN, true],
    ['py2.py3-none-any', WIN, true],
    ['py2-none-any', WIN, false],
    ['cp312-cp312-win_amd64', WIN, true],
    ['cp311-cp311-win_amd64', WIN, false],
    ['cp38-abi3-win_amd64', WIN, true],
    ['cp312-cp312-win32', WIN, false],
    ['cp312-cp312-manylinux_2_17_aarch64.manylinux2014_aarch64', LINUX_ARM, true],
    // musllinux wheels only install on musl, manylinux only on glibc; an unknown libc rules neither out.
    ['cp312-cp312-musllinux_1_2_aarch64', LINUX_ARM, true],
    ['cp312-cp312-musllinux_1_2_aarch64', { ...LINUX_ARM, libc: 'glibc' }, false],
    ['cp312-cp312-musllinux_1_2_aarch64', { ...LINUX_ARM, libc: 'musl' }, true],
    ['cp312-cp312-manylinux_2_17_aarch64', { ...LINUX_ARM, libc: 'musl' }, false],
    ['cp312-cp312-manylinux_2_17_aarch64', { ...LINUX_ARM, libc: 'glibc', glibcVersion: '2.17' }, true],
    ['cp312-cp312-manylinux_2_17_aarch64', { ...LINUX_ARM, libc: 'glibc', glibcVersion: '2.12' }, false],
    ['cp312-cp312-manylinux2014_aarch64', { ...LINUX_ARM, libc: 'glibc', glibcVersion: '2.28' }, true],
    ['cp312-cp312-manylinux2010_x86_64', { python: 'python', pythonVersion: '3.12.1', platform: 'linux', arch: 'x64', libc: 'glibc', glibcVersion: '2.11' }, false],
    ['cp312-cp312-manylinux2014_x86_64', LINUX_ARM, false],
    ['cp312-cp312-macosx_11_0_arm64', { ...WIN, platform: 'darwin', arch: 'arm64' }, true],
    ['cp312-cp312-macosx_10_9_universal2', { ...WIN, platform: 'darwin', arch: 'x64' }, true],
    ['cp312-cp312-win_amd64', { ...WIN, pythonVersion: undefined }, true],
    // A lockfile's packages: any platform, any Python.
    ['cp312-cp312-win_amd64', { ...LINUX_ARM, platform: 'any', pythonVersion: undefined }, true],
    ['cp39-cp39-macosx_11_0_arm64', { ...LINUX_ARM, platform: 'any', pythonVersion: undefined }, true],
  ] as const)('%s', (tag, env, expected) => {
    expect(wheelSupported(tag, env as PythonEnv)).toBe(expected);
  });
});

describe('PyPI adapter', () => {
  const adapter = createPypiAdapter(WIN);
  const parse = parsePypiSpec;

  it('looks a project up in the JSON simple index, with pypistats downloads', async () => {
    const f = mockFetch({
      [`${SIMPLE}/requests/`]: { status: 200, body: requestsIndex, headers: { etag: '"r1"' } },
      [`${STATS}/requests/recent`]: { status: 200, body: { data: { last_week: 352_615_471 } } },
    });
    const facts = await adapter.lookup(parse('Requests'), ctx(f));
    expect(facts).toMatchObject({
      ecosystem: 'pypi',
      exists: true,
      version: '2.34.2',
      weeklyDownloads: 352_615_471,
      installScripts: {},
      registry: SIMPLE,
    });
    expect(facts.createdAt?.toISOString()).toBe('2011-02-14T08:49:42.641Z');
    expect(f.headers[f.calls.indexOf(`${SIMPLE}/requests/`)]).toMatchObject({ accept: 'application/vnd.pypi.simple.v1+json' });
  });

  it('reports missing projects without waiting for pypistats', async () => {
    const f = mockFetch({ [`${STATS}/reqeusts/recent`]: 'hang' });
    const facts = await adapter.lookup(parse('reqeusts'), ctx(f, { timeoutMs: 60_000 }));
    expect(facts.exists).toBe(false);
  });

  it('treats a source-only release as code that runs at install time', async () => {
    const f = mockFetch({
      [`${SIMPLE}/oldpkg/`]: { status: 200, body: simpleIndex('oldpkg', [{ v: '1.0', at: daysAgo(900), wheel: false }]) },
    });
    const facts = await adapter.lookup(parse('oldpkg'), ctx(f));
    expect(Object.keys(facts.installScripts)).toEqual(['source build']);
    expect(facts.installScripts['source build']).toContain('no wheel for win32/x64 on Python 3.12.10');
  });

  it('blocks quarantined projects and notes archived ones and yanked pins', async () => {
    const quarantined = mockFetch({
      [`${SIMPLE}/evil/`]: { status: 200, body: simpleIndex('evil', [], { status: 'quarantined' }) },
    });
    expect((await adapter.lookup(parse('evil'), ctx(quarantined))).removedForSecurity).toBe(true);

    const archived = mockFetch({
      [`${SIMPLE}/old/`]: {
        status: 200,
        body: simpleIndex('old', [{ v: '1.0', at: daysAgo(900), yanked: 'broken' }], { status: 'archived' }),
      },
    });
    const facts = await adapter.lookup(parse('old==1.0'), ctx(archived));
    expect(facts.deprecated).toBe('the project is archived on PyPI and gets no more updates');
    expect(facts.yanked).toBe('broken');
  });

  it('uses a custom index without pypistats, and caches like npm', async () => {
    const body = simpleIndex('internal-lib', [{ v: '2.0', at: daysAgo(100) }]);
    const cache = new MemoryCache();
    const f = mockFetch({ ['https://idx.example/simple/internal-lib/']: { status: 200, body } });
    const c = ctx(f, { registry: 'https://idx.example/simple/', cache });
    expect((await adapter.lookup(parse('internal_lib'), c)).weeklyDownloads).toBeNull();
    expect(f.calls).toEqual(['https://idx.example/simple/internal-lib/']);
    expect((await adapter.lookup(parse('internal-lib'), c)).fromCache).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  const oneRelease = (name: string) => ({ status: 200, body: simpleIndex(name, [{ v: '1.0', at: daysAgo(900) }]) });
  const topList = (rows: Array<[string, number]>) => ({
    status: 200,
    body: { last_update: '2026-12-01 06:58:41', rows: rows.map(([project, download_count]) => ({ download_count, project })) },
  });

  it('takes counts of popular projects from the top-projects list, without waiting for pypistats', async () => {
    const f = mockFetch({
      [`${SIMPLE}/typing-extensions/`]: oneRelease('typing_extensions'),
      [TOP_PYPI]: topList([['boto3', 2_441_414_355], ['typing-extensions', 300_000_000]]),
      [`${STATS}/typing-extensions/recent`]: 'hang',
    });
    const facts = await adapter.lookup(parse('Typing_Extensions'), ctx(f, { timeoutMs: 60_000 }));
    expect(facts.weeklyDownloads).toBe(70_000_000); // 30 days scaled to 7
  });

  it('remembers the list, and asks pypistats only for projects it lacks', async () => {
    const cache = new MemoryCache();
    const f = mockFetch({
      [`${SIMPLE}/boto3/`]: oneRelease('boto3'),
      [`${SIMPLE}/six/`]: oneRelease('six'),
      [`${SIMPLE}/rare-lib/`]: oneRelease('rare-lib'),
      [`${SIMPLE}/constructor/`]: oneRelease('constructor'),
      [TOP_PYPI]: topList([['boto3', 3_000], ['six', 30_000]]),
      [`${STATS}/boto3/recent`]: 'hang',
      [`${STATS}/rare-lib/recent`]: { status: 200, body: { data: { last_week: 42 } } },
      [`${STATS}/constructor/recent`]: { status: 200, body: { data: { last_week: 9 } } },
    });
    const c = ctx(f, { cache, timeoutMs: 60_000 });
    expect((await adapter.lookup(parse('boto3'), c)).weeklyDownloads).toBe(700);
    expect((await adapter.lookup(parse('six'), c)).weeklyDownloads).toBe(7_000);
    expect((await adapter.lookup(parse('rare-lib'), c)).weeklyDownloads).toBe(42);
    expect((await adapter.lookup(parse('constructor'), c)).weeklyDownloads).toBe(9);
    expect(f.calls.filter((u) => u === TOP_PYPI)).toHaveLength(1);
    expect(f.calls).not.toContain(`${STATS}/six/recent`);
  });

  it("uses the list's count when pypistats fails first", async () => {
    const f = mockFetch({
      [`${SIMPLE}/six/`]: oneRelease('six'),
      [TOP_PYPI]: topList([['six', 30_000]]),
      [`${STATS}/six/recent`]: new Error('connection reset'),
    });
    expect((await adapter.lookup(parse('six'), ctx(f))).weeklyDownloads).toBe(7_000);
  });

  it('reads the top-projects list', () => {
    const weekly = slimTopProjects({ rows: [{ project: 'Typing_Extensions', download_count: 30 }, { project: 7 }, { download_count: 5 }] });
    expect(weekly).toEqual({ 'typing-extensions': 7 });
    expect(Object.hasOwn(weekly, 'constructor')).toBe(false);
    expect(() => slimTopProjects({ rows: [] })).toThrow();
    expect(() => slimTopProjects('<html>')).toThrow();
  });

  it("starts Python alongside the requests instead of before them", async () => {
    let started = false;
    const version = new Promise<string>((resolve) => setTimeout(() => resolve('3.12.10'), 20));
    const late = createPypiAdapter({ ...WIN, pythonVersion: version });
    const f = mockFetch({ [`${SIMPLE}/six/`]: oneRelease('six'), [TOP_PYPI]: topList([['six', 30_000]]) });
    const fetchSpy = ((url: string, init?: RequestInit) => {
      started = true;
      return f(url, init);
    }) as typeof fetch;
    const pending = late.lookup(parse('six'), ctx(fetchSpy));
    await Promise.resolve();
    expect(started).toBe(true);
    expect((await pending).version).toBe('1.0');
  });

  it('pins the checked version, keeping extras', () => {
    const facts = { ecosystem: 'pypi', name: 'requests', registry: SIMPLE, exists: true, version: '2.34.2', weeklyDownloads: 1, installScripts: {} } as const;
    expect(adapter.pinnedSpec(parse('requests[socks]>=2'), facts)).toBe('requests[socks]==2.34.2');
    expect(adapter.pinnedSpec(parse('requests'), facts)).toBe('requests==2.34.2');
  });

  it('runs the right installer', () => {
    const a = [{ request: parse('a'), spec: 'a==1' }];
    const one = (...args: Parameters<typeof adapter.installCommands>) => {
      const cmds = adapter.installCommands(...args);
      expect(cmds).toHaveLength(1);
      return cmds[0];
    };
    expect(one(a, ['-U'], 'pip')).toEqual({ command: 'python', args: ['-m', 'pip', 'install', '-U', 'a==1'] });
    expect(one(a, ['--dev'], 'uv')).toEqual({ command: 'uv', args: ['add', '--dev', 'a==1'] });
    expect(one([], [], 'uv')).toEqual({ command: 'uv', args: ['sync'] });
    expect(one(a, [], 'uv-pip')).toEqual({ command: 'uv', args: ['pip', 'install', 'a==1'] });
    expect(one(a, [], 'poetry')).toEqual({ command: 'poetry', args: ['add', 'a==1'] });
    expect(one([], [], 'poetry')).toEqual({ command: 'poetry', args: ['install'] });
    expect(one(a, ['--dev'], 'pipenv')).toEqual({ command: 'pipenv', args: ['install', '--dev', 'a==1'] });
    expect(one([], [], 'pipenv')).toEqual({ command: 'pipenv', args: ['install'] });
  });
});

describe('checks on PyPI packages', () => {
  const adapter = createPypiAdapter(WIN);
  const run = async (spec: string, routes: Parameters<typeof mockFetch>[0]) =>
    (await checkPackages(adapter, [parsePypiSpec(spec)], ctx(mockFetch(routes)))).reports[0]!;

  it('suggests the real name for a hallucinated one', async () => {
    const report = await run('reqeusts', {});
    expect(report.verdict).toBe('block');
    expect(report.findings[0]!.message).toBe('Not found on pypi.org. The name may be hallucinated. Did you mean "requests"?');
  });

  it("doesn't treat a different spelling of a popular name as a lookalike", async () => {
    const report = await run('Requests', {
      [`${SIMPLE}/requests/`]: { status: 200, body: requestsIndex },
      [`${STATS}/requests/recent`]: { status: 200, body: { data: { last_week: 10 } } },
    });
    expect(report.findings.map((f) => f.check)).not.toContain('name-similarity');
    expect(report.installSpec).toBe('Requests==2.34.2');
  });

  it('blocks a little-used lookalike that builds from source', async () => {
    const report = await run('reqests', {
      [`${SIMPLE}/reqests/`]: { status: 200, body: simpleIndex('reqests', [{ v: '1.0', at: daysAgo(200), wheel: false }]) },
      [`${STATS}/reqests/recent`]: { status: 200, body: { data: { last_week: 12 } } },
    });
    expect(report.verdict).toBe('block');
    expect(report.findings.map((f) => `${f.check}:${f.severity}`)).toEqual([
      'popularity:warn',
      'install-scripts:block',
      'name-similarity:block',
    ]);
  });
});

// --- release history: what the hijacked-release and dependency checks compare -------------------

describe('PyPI release history', () => {
  const pypi = createPypiAdapter(WIN);
  const PYPI_JSON = 'https://pypi.org/pypi';
  const stats = (name: string, weekly = 5_000_000): Record<string, Route> => ({
    [`${STATS}/${name}/recent`]: { status: 200, body: { data: { last_week: weekly } } },
  });
  const project = (name: string, files: FileSpec[], weekly?: number): Record<string, Route> => ({
    [`${SIMPLE}/${name}/`]: { status: 200, body: simpleIndex(name, files) },
    ...stats(name, weekly),
  });
  const tags = (findings: Array<{ check: string; severity: string }>) => findings.map((f) => `${f.check}:${f.severity}`);

  it('reads attestations, the release before, and when the last release came out', async () => {
    const f = mockFetch(
      project('demo', [
        { v: '1.0', at: daysAgo(900), provenance: 'https://pypi.org/integrity/demo/1.0/demo-1.0.tar.gz/provenance', size: 50_000 },
        { v: '2.0rc1', at: daysAgo(600), provenance: null },
        { v: '1.1', at: daysAgo(120), provenance: null, size: 52_000 },
      ]),
    );
    const facts = await pypi.lookup(parsePypiSpec('demo'), ctx(f));
    expect(facts.version).toBe('1.1');
    expect(facts.release).toMatchObject({ version: '1.1', provenance: false, size: 52_000, installScripts: {} });
    // A final release is compared with the final release before it, not the release candidate.
    expect(facts.previous).toMatchObject({ version: '1.0', provenance: true, size: 50_000, installScripts: {} });
    expect(facts.releaseCount).toBe(3);
    expect(facts.lastReleaseBefore?.toISOString()).toBe(daysAgo(600));
    expect(tags(evaluate(facts, policy(), NOW, new Set()))).toEqual(['provenance:warn']);
  });

  it('says nothing about provenance when the index reports no attestations at all', async () => {
    const f = mockFetch(project('mirrored', [{ v: '1.0', at: daysAgo(900) }, { v: '1.1', at: daysAgo(120) }]));
    const facts = await pypi.lookup(parsePypiSpec('mirrored'), ctx(f));
    expect(facts.release?.provenance).toBeUndefined();
    expect(tags(evaluate(facts, policy(), NOW, new Set()))).toEqual([]);
  });

  it('warns when this release has no wheel for the machine and the one before had one', async () => {
    const f = mockFetch(project('wheely', [{ v: '1.0', at: daysAgo(900) }, { v: '1.1', at: daysAgo(120), wheel: 'cp312-cp312-manylinux_2_17_x86_64' }]));
    const facts = await pypi.lookup(parsePypiSpec('wheely'), ctx(f));
    expect(Object.keys(facts.installScripts)).toEqual(['source build']);
    expect(facts.previous?.installScripts).toEqual({});
    const findings = evaluate(facts, policy(), NOW, new Set());
    expect(tags(findings)).toEqual(['install-scripts:warn', 'new-install-script:warn']);
    expect(findings[1]!.message).toBe('1.1 has no wheel for this machine, so its build code would run; 1.0 had one.');
  });

  it('notes a release after years of silence, and blocks it with another sign', async () => {
    const f = mockFetch(
      project('sleepy', [
        { v: '1.0', at: daysAgo(1500), provenance: 'https://pypi.org/integrity/x' },
        { v: '1.1', at: daysAgo(5), provenance: null },
      ]),
    );
    const facts = await pypi.lookup(parsePypiSpec('sleepy'), ctx(f));
    expect(tags(evaluate(facts, policy(), NOW, new Set()))).toEqual(['provenance:warn', 'dormant:info', 'takeover:block']);
  });

  it('compares a final release with the final one before it, and a pre-release with anything older', () => {
    const p = slimSimpleIndex(
      simpleIndex('demo', [
        { v: '1.0', at: daysAgo(400) },
        { v: '1.1rc1', at: daysAgo(300) },
        { v: '1.1', at: daysAgo(200) },
        { v: '2.0a1', at: daysAgo(100) },
      ]),
    );
    expect(previousPypiVersion(p, '1.1')).toBe('1.0');
    expect(previousPypiVersion(p, '2.0a1')).toBe('1.1');
    expect(previousPypiVersion(p, '1.0')).toBeUndefined();
    expect(previousPypiVersion(p, 'not a version')).toBeUndefined();
  });

  it('reads Requires-Dist for requested extras, leaving out unrequested extras and direct URLs', () => {
    const lines = [
      'requests>=2',
      'PySocks!=1.5.7,>=1.5.6; extra == "socks"',
      'brotli; extra == "brotli"',
      'winonly; extra == "socks" and sys_platform == "win32"',
    ];
    expect(Object.keys(parseRequiresDist(lines))).toEqual(['requests']);
    expect(Object.keys(parseRequiresDist(lines, WIN, ['socks']))).toEqual(['requests', 'pysocks', 'winonly']);
    expect(Object.keys(parseRequiresDist(lines, LINUX_ARM, ['socks']))).toEqual(['requests', 'pysocks']);
    expect(Object.keys(parseRequiresDist(lines, WIN, ['brotli', 'socks']))).toEqual(['requests', 'pysocks', 'brotli', 'winonly']);
    // PEP 685: the metadata's spelling of an extra doesn't matter.
    expect(Object.keys(parseRequiresDist(['google-auth; extra == "Google_Auth"'], WIN, ['google-auth']))).toEqual(['google-auth']);
  });

  it('reads Requires-Dist, leaving out extras and direct URLs', () => {
    expect(
      parseRequiresDist([
        'urllib3 (<3,>=1.21.1)',
        'PySocks!=1.5.7,>=1.5.6; extra == "socks"',
        'charset_normalizer<4,>=2',
        'idna',
        'Typing.Extensions>=4; python_version < "3.11"',
        'requests[security] >= 2',
        'foo @ https://example.com/foo.whl',
        42,
      ]),
    ).toEqual({ urllib3: '<3,>=1.21.1', 'charset-normalizer': '<4,>=2', idna: '', 'typing-extensions': '>=4', requests: '>= 2' });
    expect(parseRequiresDist(undefined)).toEqual({});
  });

  it('leaves out requirements whose platform markers rule this machine out, and nothing it cannot judge', () => {
    const lines = [
      'nvidia-cublas==13.4.3.11; platform_system == "Linux"',
      'pywin32>=300; sys_platform == "win32"',
      'uvloop; sys_platform != "win32" and implementation_name == "cpython"',
      'triton==3.5; platform_system == "Linux" and platform_machine == "x86_64"',
      'colorama; os_name == "nt" or python_version < "3"',
      'evil; python_version >= "3"',
      'arm-only; platform_machine in "arm64 aarch64"',
    ];
    const names = (platform: NodeJS.Platform | 'any', arch = 'x64') => Object.keys(parseRequiresDist(lines, { platform, arch }));
    expect(names('win32')).toEqual(['pywin32', 'colorama', 'evil']);
    expect(names('linux')).toEqual(['nvidia-cublas', 'uvloop', 'triton', 'colorama', 'evil']);
    expect(names('linux', 'arm64')).toEqual(['nvidia-cublas', 'uvloop', 'colorama', 'evil', 'arm-only']);
    expect(names('any')).toHaveLength(lines.length);
    // An unbalanced parenthesis is not a plain "false": the marker isn't judged.
    expect(Object.keys(parseRequiresDist(['x; (platform_system == "Linux"'], { platform: 'win32', arch: 'x64' }))).toEqual(['x']);
  });

  describe('dependencies from the JSON API', () => {
    const routes = (): Record<string, Route> => ({
      ...project('app', [{ v: '1.0', at: daysAgo(900) }, { v: '2.0', at: daysAgo(100) }]),
      [`${PYPI_JSON}/app/2.0/json`]: { status: 200, body: { info: { requires_dist: ['requests>=2', 'ghost-dep-xyz>=1', 'PySocks>=1; extra == "socks"'] } } },
      [`${PYPI_JSON}/app/1.0/json`]: { status: 200, body: { info: { requires_dist: ['requests>=2'] } } },
      ...project('requests', [{ v: '2.32.3', at: daysAgo(400) }]),
    });

    it('blocks a release that adds a dependency that fails, and leaves old ones alone', async () => {
      const f = mockFetch(routes());
      const result = await checkPackages(pypi, [parsePypiSpec('app')], ctx(f));
      expect(result.verdict).toBe('block');
      const finding = result.reports[0]!.findings.find((x) => x.check === 'new-dependencies')!;
      expect(finding.severity).toBe('block');
      expect(finding.message).toMatch(/^Dependency "ghost-dep-xyz@>=1" \(new in this version\): Not found on pypi\.org/);
      // requests was there before: not looked up.
      expect(f.calls).not.toContain(`${SIMPLE}/requests/`);
    });

    it('checks every dependency with "dependencies" on, and keeps the answers for good', async () => {
      const cache = new MemoryCache();
      const checks = new Set([...DEFAULT_CHECKS, 'dependencies' as const]);
      const first = mockFetch(routes());
      const result = await checkPackages(pypi, [parsePypiSpec('app')], ctx(first, { cache, policy: policy({ checks }) }));
      expect(tags(result.reports[0]!.findings)).toEqual(['dependencies:block', 'dependencies:info']);
      expect(result.reports[0]!.findings[1]!.message).toBe('Checked 2 direct dependencies: 1 blocked.');
      const again = mockFetch(routes());
      await checkPackages(pypi, [parsePypiSpec('app')], ctx(again, { cache, policy: policy({ checks }), now: new Date(NOW.getTime() + 30 * 86_400_000) }));
      expect(again.calls.filter((u) => u.startsWith(PYPI_JSON))).toEqual([]);
    });

    it('has nothing to compare on another index (no JSON API there)', async () => {
      const body = simpleIndex('app', [{ v: '1.0', at: daysAgo(900) }, { v: '2.0', at: daysAgo(100) }]);
      const f = mockFetch({ ['https://idx.example/simple/app/']: { status: 200, body } });
      const result = await checkPackages(pypi, [parsePypiSpec('app')], ctx(f, { registry: 'https://idx.example/simple' }));
      expect(result.reports[0]!.findings.filter((x) => x.check.includes('dependencies'))).toEqual([]);
      expect(f.calls.some((u) => u.startsWith(PYPI_JSON))).toBe(false);
    });

    it('checks dependencies pulled in only by a requested extra', async () => {
      const f = mockFetch(routes());
      const result = await checkPackages(pypi, [parsePypiSpec('app[socks]')], ctx(f));
      expect(result.verdict).toBe('block');
      const messages = result.reports[0]!.findings.filter((x) => x.check === 'new-dependencies').map((x) => x.message);
      expect(messages.some((m) => /^Dependency "pysocks@>=1" \(new in this version\):/i.test(m))).toBe(true);
      // Without the extra, PySocks is not installed and is not checked.
      const base = mockFetch(routes());
      const plain = await checkPackages(pypi, [parsePypiSpec('app')], ctx(base));
      expect(plain.reports[0]!.findings.some((x) => x.message.toLowerCase().includes('pysocks'))).toBe(false);
    });

    it('warns instead of silently skipping the dependency checks when the JSON API fails', async () => {
      const f = mockFetch({ ...routes(), [`${PYPI_JSON}/app/2.0/json`]: new Error('ECONNRESET') });
      const result = await checkPackages(pypi, [parsePypiSpec('app')], ctx(f));
      expect(result.verdict).toBe('warn');
      expect(result.reports[0]!.findings).toContainEqual({
        check: 'new-dependencies',
        severity: 'warn',
        message: 'Could not read the dependencies of app@2.0, so the dependency checks did not run.',
      });
      // For an agent a warning blocks: a failed check never fails open.
      const agent = await checkPackages(pypi, [parsePypiSpec('app')], ctx(mockFetch({ ...routes(), [`${PYPI_JSON}/app/2.0/json`]: new Error('ECONNRESET') }), { policy: { ...policy(), agent: 'claude-code' } }));
      expect(agent.verdict).toBe('block');
    });
  });
});

// --- import names: "pip install cv2", "pip install sqlite3" --------------------------------------

describe('PyPI import names', () => {
  const pypi = createPypiAdapter(WIN);
  const PYPI_JSON = 'https://pypi.org/pypi';
  const project = (name: string, files: FileSpec[], weekly = 500_000): Record<string, Route> => ({
    [`${SIMPLE}/${name}/`]: { status: 200, body: simpleIndex(name, files) },
    [`${STATS}/${name}/recent`]: { status: 200, body: { data: { last_week: weekly } } },
  });
  const requires = (name: string, version: string, deps: string[]): Record<string, Route> => ({
    [`${PYPI_JSON}/${name}/${version}/json`]: { status: 200, body: { info: { requires_dist: deps } } },
  });
  const old: FileSpec[] = [{ v: '1.0', at: daysAgo(3_000) }];
  const check = async (spec: string, routes: Record<string, Route>, overrides: Parameters<typeof ctx>[1] = {}) =>
    (await checkPackages(pypi, [parsePypiSpec(spec)], ctx(mockFetch(routes), overrides))).reports[0]!;
  const nameFindings = (report: { findings: Array<{ check: string; severity: string; message: string }> }) =>
    report.findings.filter((f) => f.check === 'name-similarity');

  it('knows import names whatever their spelling', () => {
    expect(importNameHint('PIL')).toEqual({ kind: 'package', importName: 'PIL', target: 'pillow' });
    expect(importNameHint('pil')).toEqual(importNameHint('Pil'));
    expect(importNameHint('speech-recognition')).toMatchObject({ target: 'speechrecognition' });
    expect(importNameHint('sqlite3')).toEqual({ kind: 'stdlib', importName: 'sqlite3', note: undefined });
    expect(importNameHint('tkinter')).toMatchObject({ kind: 'stdlib', note: expect.stringContaining('python3-tk') });
    // Gone from the standard library in Python 3.13, so not "comes with Python".
    expect(importNameHint('telnetlib')).toBeUndefined();
    expect(importNameHint('requests')).toBeUndefined();
    expect(importNameHint('opencv-python')).toBeUndefined();
  });

  it('names the package to install for an import name that is not on PyPI', async () => {
    expect((await check('cv2', {})).findings).toEqual([
      { check: 'existence', severity: 'block', message: 'Not found on pypi.org. Did you mean "opencv-python"? You import cv2 from it.' },
    ]);
    expect((await check('sqlite3', {})).findings[0]!.message).toBe(
      'Not found on pypi.org. sqlite3 comes with Python (it is in the standard library), so there is nothing to install.',
    );
  });

  it('adds it when the name has no releases', async () => {
    const report = await check('PIL', { [`${SIMPLE}/pil/`]: { status: 200, body: simpleIndex('PIL', []) } });
    expect(report.verdict).toBe('block');
    expect(report.findings[0]!.message).toBe('Cannot be installed: it has no releases. Did you mean "pillow"? You import PIL from it.');
  });

  it('blocks a different project under an import name, and only warns with --relaxed', async () => {
    const routes = { ...project('jwt', old, 700_000), ...requires('jwt', '1.0', ['cryptography>=3.1']) };
    const report = await check('jwt', routes);
    expect(report.verdict).toBe('block');
    expect(nameFindings(report)).toEqual([
      { check: 'name-similarity', severity: 'block', message: '"import jwt" comes from pyjwt, and this jwt is a different project. Did you mean "pyjwt"?' },
    ]);
    const relaxed = await check('jwt', routes, { policy: policy({ relaxed: true }) });
    expect(relaxed.verdict).toBe('warn');
    expect(nameFindings(relaxed)[0]!.severity).toBe('warn');
  });

  it('lets a placeholder through when it installs the real project', async () => {
    const report = await check('bs4', { ...project('bs4', old, 4_000_000), ...requires('bs4', '1.0', ['beautifulsoup4']) });
    expect(report.verdict).toBe('pass');
    expect(nameFindings(report)).toEqual([]);
  });

  it('blocks a placeholder whose dependencies cannot be read', async () => {
    expect(nameFindings(await check('bs4', project('bs4', old, 4_000_000)))[0]?.severity).toBe('block');
  });

  it('only warns about a standard-library name that is on PyPI', async () => {
    const report = await check('asyncio', project('asyncio', old, 1_500_000));
    expect(report.verdict).toBe('warn');
    expect(nameFindings(report)[0]!.message).toBe(
      "asyncio comes with Python (it is in the standard library), so you probably don't need to install it. " +
        'The asyncio project on PyPI is a backport or a different library.',
    );
  });

  it('is part of name-similarity: off with it', async () => {
    const checks = new Set([...DEFAULT_CHECKS].filter((c) => c !== 'name-similarity'));
    const report = await check('jwt', project('jwt', old, 700_000), { policy: policy({ checks }) });
    expect(report.verdict).toBe('pass');
  });

  it("leaves a package's own dependencies alone", async () => {
    const routes = {
      ...project('app', [{ v: '1.0', at: daysAgo(900) }, { v: '2.0', at: daysAgo(100) }]),
      ...requires('app', '2.0', ['jwt>=1', 'typing>=3']),
      ...requires('app', '1.0', []),
      ...project('jwt', old, 700_000),
      ...project('typing', [{ v: '3.10.0.0', at: daysAgo(3_000) }], 1_000_000),
    };
    const report = await check('app', routes);
    expect(report.verdict).toBe('pass');
  });
});
