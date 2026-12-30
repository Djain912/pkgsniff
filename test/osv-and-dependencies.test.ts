import { describe, expect, it, vi } from 'vitest';
import { npmAdapter, parseNpmSpec } from '../src/adapters/npm.js';
import { DEFAULT_CHECKS } from '../src/check-list.js';
import { checkPackages } from '../src/guard.js';
import { advisoryFindings, advisoryIds, cvssSeverity, cvssV3Score, OSV_API, osvFindings, startOsv } from '../src/osv.js';
import type { CheckId, LookupContext, PackageFacts } from '../src/types.js';
import { ctx, daysAgo, DL, mockFetch, mockOsv, packument, policy, REG, type Route } from './helpers.js';

const checksWith = (on: CheckId[] = [], off: CheckId[] = []) => {
  const set = new Set(DEFAULT_CHECKS);
  for (const id of on) set.add(id);
  for (const id of off) set.delete(id);
  return set;
};

/** An old, widely used package at `version`, with the given dependencies. */
const pkg = (name: string, versions: Array<{ v: string; deps?: Record<string, string>; at?: string }>, downloads = 5_000_000): Record<string, Route> => ({
  [`${REG}/${name.replace('/', '%2F')}`]: {
    status: 200,
    body: packument({ name, created: daysAgo(2000), versions: versions.map((x) => ({ v: x.v, at: x.at ?? daysAgo(400), dependencies: x.deps })) }),
  },
  [`${DL}/${name}`]: { status: 200, body: { downloads } },
});

const check = (routes: Record<string, Route>, specs: string[], over: Partial<LookupContext> = {}) =>
  checkPackages(npmAdapter, specs.map(parseNpmSpec), ctx(mockFetch(routes) as unknown as typeof fetch, over));

describe('known malware (OSV.dev)', () => {
  it('asks OSV.dev once, by name, alongside the registry, and passes clean packages', async () => {
    const post = mockOsv();
    const result = await check({ ...pkg('left-pad', [{ v: '1.3.0' }]), ...pkg('chalk', [{ v: '5.0.0' }]) }, ['left-pad', 'chalk'], { post });
    expect(result.verdict).toBe('pass');
    expect(post.calls).toHaveLength(1);
    expect(post.calls[0]!.url).toBe(`${OSV_API}/querybatch`);
    expect(post.calls[0]!.body).toEqual({
      queries: [{ package: { name: 'left-pad', ecosystem: 'npm' } }, { package: { name: 'chalk', ecosystem: 'npm' } }],
    });
  });

  it('blocks a version a malware report lists, read from the report without asking again', async () => {
    const report = {
      id: 'MAL-2026-1',
      summary: 'Malicious code in hijacked (npm)',
      affected: [{ package: { name: 'hijacked', ecosystem: 'npm' }, versions: ['2.0.1'] }],
    };
    const routes = { ...pkg('hijacked', [{ v: '2.0.0' }, { v: '2.0.1' }]), [`${OSV_API}/vulns/MAL-2026-1`]: { status: 200, body: report } as Route };
    const post = mockOsv({ hijacked: [{ id: 'MAL-2026-1' }] });
    const bad = await check(routes, ['hijacked@2.0.1'], { post });
    expect(bad.verdict).toBe('block');
    expect(bad.reports[0]!.findings.map((f) => `${f.check}:${f.severity}`)).toContain('malware:block');
    expect(bad.reports[0]!.findings.find((f) => f.check === 'malware')!.message).toContain('MAL-2026-1');
    expect(post.calls).toHaveLength(1);

    const good = await check(routes, ['hijacked@2.0.0'], { post: mockOsv({ hijacked: [{ id: 'MAL-2026-1' }] }) });
    expect(good.verdict).toBe('pass');
    expect(good.reports[0]!.findings).toEqual([
      expect.objectContaining({ check: 'malware', severity: 'info', message: expect.stringContaining('2.0.0 is not listed') }),
    ]);
  });

  it('asks about the exact version when a report covers ranges it does not spell out', async () => {
    const report = { id: 'MAL-2026-2', affected: [{ package: { name: 'ranged' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '1.0.0' }, { fixed: '1.0.3' }] }] }] };
    const routes = { ...pkg('ranged', [{ v: '1.0.2' }]), [`${OSV_API}/vulns/MAL-2026-2`]: { status: 200, body: report } as Route };
    const post = mockOsv({ ranged: [{ id: 'MAL-2026-2' }], 'ranged@1.0.2': [{ id: 'MAL-2026-2' }] });
    const result = await check(routes, ['ranged'], { post });
    expect(result.verdict).toBe('block');
    expect(post.calls).toHaveLength(2);
    expect(post.calls[1]!.body).toEqual({ queries: [{ package: { name: 'ranged', ecosystem: 'npm' }, version: '1.0.2' }] });
  });

  it('matches a MAL- report version by ecosystem equality (PyPI 2.0 == 2.0.0)', async () => {
    const report = { id: 'MAL-2026-9', affected: [{ package: { name: 'evilpkg', ecosystem: 'PyPI' }, versions: ['2.0.0'] }] };
    const c = ctx(mockFetch({ [`${OSV_API}/vulns/MAL-2026-9`]: { status: 200, body: report } }) as unknown as typeof fetch, { post: mockOsv({ evilpkg: [{ id: 'MAL-2026-9' }] }) });
    const f: PackageFacts = { ecosystem: 'pypi', name: 'evilpkg', registry: 'https://pypi.org/simple', exists: true, version: '2.0', weeklyDownloads: 5, installScripts: {} };
    const step1 = await startOsv(c, 'pypi', ['evilpkg']);
    const findings = await osvFindings(c, f, step1[0]!);
    expect(findings.map((x) => `${x.check}:${x.severity}`)).toContain('malware:block');
  });

  it('gives an audit batch its explicit timeout instead of capping it to the per-check timeout', async () => {
    const post = mockOsv();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const ids = await advisoryIds(
        ctx(mockFetch({}) as unknown as typeof fetch, { post, timeoutMs: 10_000 }),
        [{ ecosystem: 'npm', name: 'left-pad', version: '1.3.0' }],
        30_000,
      );
      expect(ids).toEqual([[]]);
      expect(timeout).toHaveBeenCalledWith(30_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('never blocks because OSV.dev is down or slow; it says it could not ask', async () => {
    const result = await check(pkg('left-pad', [{ v: '1.3.0' }]), ['left-pad'], { post: mockOsv({}, new Error('ECONNRESET')) });
    expect(result.verdict).toBe('pass');
    expect(result.reports[0]!.findings).toEqual([expect.objectContaining({ check: 'malware', severity: 'info' })]);
    const slow = await check(pkg('left-pad', [{ v: '1.3.0' }]), ['left-pad'], { post: mockOsv({}, 'hang'), timeoutMs: 200 });
    expect(slow.verdict).toBe('pass');
    expect(slow.reports[0]!.findings[0]!.message).toContain('no answer in time');
  });

  it('does not take an incomplete answer from OSV.dev as "no malware"', async () => {
    const post = (async () => new Response('{"error":"backend overloaded"}', { status: 200 })) as unknown as LookupContext['post'];
    const result = await check(pkg('left-pad', [{ v: '1.3.0' }]), ['left-pad'], { post });
    expect(result.reports[0]!.findings).toEqual([
      expect.objectContaining({ check: 'malware', severity: 'info', message: expect.stringContaining('incomplete answer') }),
    ]);
  });

  it('asks nothing when both checks are off', async () => {
    const post = mockOsv();
    await check(pkg('left-pad', [{ v: '1.3.0' }]), ['left-pad'], { post, policy: policy({ checks: checksWith([], ['malware']) }) });
    expect(post.calls).toHaveLength(0);
  });
});

describe('known vulnerabilities (off by default)', () => {
  it('reads the severity from a CVSS v3 vector when the database gives no grade', () => {
    expect(cvssV3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')).toBe(9.8);
    expect(cvssSeverity('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')).toBe('CRITICAL');
    expect(cvssSeverity('not a vector')).toBeUndefined();
  });

  it('blocks a CRITICAL vulnerability that only carries a CVSS vector', async () => {
    const vector = [{ id: 'GHSA-vector-0001', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }], affected: [{ package: { name: 'lib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.0' }] }] }] }];
    const post = mockOsv({ lib: vector, 'lib@1.1.0': vector });
    const result = await check(pkg('lib', [{ v: '1.1.0' }]), ['lib'], { post, policy: policy({ checks: checksWith(['vulnerabilities']) }) });
    const finding = result.reports[0]!.findings.find((f) => f.check === 'vulnerabilities')!;
    expect(finding.severity).toBe('block');
    expect(finding.message).toContain('critical');
  });

  const vulns = [
    { id: 'GHSA-aaaa', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'lib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.0' }] }] }] },
    { id: 'CVE-2026-1', aliases: ['GHSA-aaaa'] },
  ];

  it('warns with the fixed version, once per issue', async () => {
    const post = mockOsv({ lib: vulns, 'lib@1.1.0': vulns });
    const result = await check(pkg('lib', [{ v: '1.1.0' }]), ['lib'], { post, policy: policy({ checks: checksWith(['vulnerabilities']) }) });
    const finding = result.reports[0]!.findings.find((f) => f.check === 'vulnerabilities')!;
    expect(finding.severity).toBe('warn');
    expect(finding.message).toBe('1 known vulnerability in 1.1.0: GHSA-aaaa (high, fixed in 1.2.0).');
  });

  it('shows only fixes newer than the version checked, and none counts as a way out under the stale-version check', async () => {
    // Two ranges: fixed in 1.2.0 for 1.x, reopened in 2.0.0 with no fix yet.
    const split = [
      {
        id: 'GHSA-bbbb',
        database_specific: { severity: 'HIGH' },
        affected: [{ package: { name: 'lib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.0' }, { introduced: '2.0.0' }, { fixed: '2.1.0' }] }] }],
      },
    ];
    const post = mockOsv({ lib: split, 'lib@2.0.0': split });
    const result = await check(pkg('lib', [{ v: '2.0.0' }]), ['lib'], { post, policy: policy({ checks: checksWith(['vulnerabilities']) }) });
    expect(result.reports[0]!.findings.find((f) => f.check === 'vulnerabilities')!.message).toBe('1 known vulnerability in 2.0.0: GHSA-bbbb (high, fixed in 2.1.0).');
    const stale = policy({ checks: checksWith(['vulnerabilities']), agent: 'Codex', staleVersions: true });
    const open = [{ ...split[0]!, affected: [{ package: { name: 'lib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.0' }, { introduced: '2.0.0' }] }] }] }];
    const none = await check(pkg('lib', [{ v: '2.0.0' }]), ['lib'], { post: mockOsv({ lib: open, 'lib@2.0.0': open }), policy: stale });
    expect(none.reports[0]!.findings.filter((f) => f.check === 'vulnerabilities')).toEqual([]);
  });

  it('notes, for an agent, a hole whose fix pkgsniff passed over for the cooldown', () => {
    const stale = policy({ checks: checksWith(['vulnerabilities']), agent: 'Codex', staleVersions: true });
    const [finding] = advisoryFindings(stale, '1.0.0', [{ id: 'GHSA-new', severity: 'HIGH', malware: false, fixed: ['1.0.1'] }], [], '1.0.1');
    expect(finding).toEqual({ check: 'vulnerabilities', severity: 'info', message: '1 known vulnerability in 1.0.0: GHSA-new (high, fixed in 1.0.1). 1.0.1 is newer, but still in its cooldown.' });
  });

  it('counts an advisory that says the version is a backdoor as malware', async () => {
    const backdoor = [{ id: 'GHSA-333g-rpr4-7hxq', summary: 'rest-client Gem Contains Malicious Code', affected: [{ package: { name: 'lib' }, versions: ['1.6.13'] }] }];
    const post = mockOsv({ lib: backdoor, 'lib@1.6.13': backdoor });
    const result = await check(pkg('lib', [{ v: '1.6.13' }]), ['lib'], { post, policy: policy({ checks: checksWith(['vulnerabilities']) }) });
    expect(result.reports[0]!.findings).toContainEqual(expect.objectContaining({ check: 'malware', severity: 'block' }));
  });

  it('blocks critical ones', () => {
    const findings = advisoryFindings(policy({ checks: checksWith(['vulnerabilities']) }), '1.0.0', [
      { id: 'GHSA-crit', severity: 'CRITICAL', malware: false, fixed: ['1.0.1'] },
    ]);
    expect(findings).toEqual([expect.objectContaining({ check: 'vulnerabilities', severity: 'block' })]);
  });

  it('flags only holes a newer release fixes when the check is on for an agent', () => {
    const stale = policy({ checks: checksWith(['vulnerabilities']), agent: 'Codex', staleVersions: true });
    expect(advisoryFindings(stale, '1.0.0', [{ id: 'GHSA-open', severity: 'HIGH', malware: false }])).toEqual([]);
    const [finding] = advisoryFindings(stale, '1.0.0', [
      { id: 'GHSA-open', severity: 'HIGH', malware: false },
      { id: 'GHSA-old', severity: 'MODERATE', malware: false, fixed: ['1.4.2'] },
    ]);
    expect(finding).toEqual({
      check: 'vulnerabilities',
      severity: 'warn',
      message: '1 known vulnerability in 1.0.0: GHSA-old (moderate, fixed in 1.4.2). Ask for a fixed version (the newest is usually best).',
    });
  });
});

describe('dependencies', () => {
  const young = (name: string): Record<string, Route> => ({
    [`${REG}/${name}`]: { status: 200, body: packument({ name, created: daysAgo(3), versions: [{ v: '1.0.0', at: daysAgo(3) }] }) },
    [`${DL}/${name}`]: { status: 200, body: { downloads: 40 } },
  });

  it('checks a dependency the new version adds, and blocks the package when it fails', async () => {
    const routes = {
      ...pkg('event-thing', [{ v: '3.3.5', deps: { through: '^2' } }, { v: '3.3.6', deps: { through: '^2', 'flatmap-thing': '^1' } }]),
      ...pkg('through', [{ v: '2.3.8' }]),
      ...young('flatmap-thing'),
    };
    const result = await check(routes, ['event-thing']);
    expect(result.verdict).toBe('block');
    const finding = result.reports[0]!.findings.find((f) => f.check === 'new-dependencies')!;
    expect(finding.severity).toBe('block');
    expect(finding.message).toMatch(/^Dependency "flatmap-thing@\^1" \(new in this version\): First published 3 days ago/);
  });

  it('blocks a new dependency it could not check because of an unexpected error', async () => {
    const routes = {
      ...pkg('event-thing', [{ v: '3.3.5', deps: { through: '^2' } }, { v: '3.3.6', deps: { through: '^2', 'odd-dep': '^1' } }]),
      ...pkg('through', [{ v: '2.3.8' }]),
    };
    const adapter = {
      ...npmAdapter,
      lookup: (req: Parameters<typeof npmAdapter.lookup>[0], c: LookupContext) =>
        req.name === 'odd-dep' ? Promise.reject(new Error('boom')) : npmAdapter.lookup(req, c),
    };
    const result = await checkPackages(adapter, [parseNpmSpec('event-thing')], ctx(mockFetch(routes) as unknown as typeof fetch));
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings).toContainEqual({
      check: 'new-dependencies',
      severity: 'block',
      message: 'Dependency "odd-dep@^1" (new in this version): Could not check it (boom), so it is blocked.',
    });
  });

  it('leaves dependencies the version before already had to the --deep check', async () => {
    const routes = { ...pkg('steady', [{ v: '1.0.0', deps: { 'young-dep': '^1' } }, { v: '1.0.1', deps: { 'young-dep': '^1' } }]), ...young('young-dep') };
    expect((await check(routes, ['steady'])).verdict).toBe('pass');
    const deep = await check(routes, ['steady'], { policy: policy({ checks: checksWith(['dependencies']) }) });
    expect(deep.verdict).toBe('block');
    expect(deep.reports[0]!.findings.map((f) => `${f.check}:${f.severity}`)).toEqual(['dependencies:block', 'dependencies:info']);
    expect(deep.reports[0]!.findings[1]!.message).toBe('Checked 1 direct dependency: 1 blocked.');
  });

  it('leaves a dependency’s known holes out of the stale-version check, which is about the version the agent asked for', async () => {
    const holes = [{ id: 'GHSA-dep', database_specific: { severity: 'CRITICAL' }, affected: [{ package: { name: 'through' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '9.0.0' }] }] }] }];
    const routes = pkg('event-thing', [{ v: '3.3.6', deps: { through: '^2' } }]);
    Object.assign(routes, pkg('through', [{ v: '2.3.8' }]));
    const stale = policy({ checks: checksWith(['vulnerabilities', 'dependencies']), agent: 'Codex', staleVersions: true });
    const result = await check(routes, ['event-thing'], { post: mockOsv({ through: holes, 'through@2.3.8': holes }), policy: stale });
    expect(result.verdict).toBe('pass');
    const deep = await check(routes, ['event-thing'], { post: mockOsv({ through: holes, 'through@2.3.8': holes }), policy: { ...stale, staleVersions: false } });
    expect(deep.verdict).toBe('block');
  });

  it('blocks a new dependency that comes from a URL or git instead of the registry', async () => {
    const routes = pkg('popular-lib', [{ v: '4.0.9' }, { v: '4.1.0', deps: { 'ui-styles-pkg': 'http://packages.example.com/npm/ui-styles-pkg' } }]);
    const result = await check(routes, ['popular-lib']);
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings.find((f) => f.check === 'new-dependencies')).toMatchObject({
      severity: 'block',
      message: expect.stringContaining('not from the registry'),
    });
  });

  it('never sends a private dependency name to OSV.dev', async () => {
    const post = mockOsv();
    const routes = pkg('public-lib', [{ v: '1.0.0' }, { v: '1.1.0', deps: { 'acme-secret-billing': '^1' } }]);
    await check(routes, ['public-lib'], { post, policy: policy({ privateNames: ['acme-*'] }) });
    const sent = post.calls.flatMap((c) => (c.body as { queries?: Array<{ package: { name: string } }> }).queries?.map((q) => q.package.name) ?? []);
    expect(sent).toContain('public-lib');
    expect(sent).not.toContain('acme-secret-billing');
  });

  it("does not check a dependency's own dependencies", async () => {
    const f = mockFetch({
      ...pkg('top', [{ v: '1.0.0' }, { v: '1.1.0', deps: { mid: '^1' } }]),
      ...pkg('mid', [{ v: '1.0.0' }, { v: '1.1.0', deps: { bottom: '^1' } }]),
    });
    await checkPackages(npmAdapter, [parseNpmSpec('top')], ctx(f as unknown as typeof fetch));
    expect(f.calls.some((u) => u.includes('/bottom'))).toBe(false);
  });
});

describe('private names', () => {
  it('skips scopes .npmrc sends to a private registry, without asking anyone', async () => {
    const f = mockFetch({});
    const post = mockOsv();
    const result = await checkPackages(npmAdapter, [parseNpmSpec('@acme/ui@^2')], ctx(f as unknown as typeof fetch, { post, privateScopes: new Map([['@acme', 'npm.acme.dev']]) }));
    expect(result.verdict).toBe('pass');
    expect(result.reports[0]!.installSpec).toBe('@acme/ui@^2');
    expect(f.calls).toEqual([]);
    expect(post.calls).toEqual([]);
  });

  it('blocks a private name that someone published on the public registry', async () => {
    const post = mockOsv();
    const result = await check(pkg('acme-billing', [{ v: '99.0.0' }], 10), ['acme-billing'], { post, policy: policy({ privateNames: ['acme-*'] }) });
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings[0]).toMatchObject({ check: 'private-names', severity: 'block' });
    expect(post.calls).toEqual([]);
  });

  it('lets a private name through when the public registry does not have it', async () => {
    const result = await check({}, ['acme-billing'], { policy: policy({ privateNames: ['acme-*'] }) });
    expect(result.verdict).toBe('pass');
    expect(result.reports[0]!.findings[0]).toMatchObject({ check: 'private-names', severity: 'info' });
  });
});
