// Every check, three ways: it fires on a package (or command, or edit) that should trip it; it
// stays quiet on one that shouldn't; and turning it off silences it. Plus whether it runs by
// default. Adding a check to check-list.ts without a case here fails the first test.

import { describe, expect, it } from 'vitest';
import { npmAdapter, parseNpmSpec } from '../src/adapters/npm.js';
import { CHECKS, DEFAULT_CHECKS } from '../src/check-list.js';
import { evaluate, verdictOf } from '../src/checks.js';
import { loadConfig, updateConfigFile } from '../src/config.js';
import { NPM_POPULAR } from '../src/data/npm-popular.js';
import { checkPackages } from '../src/guard.js';
import { decideClaudeHook } from '../src/hook/claude.js';
import { decideInstructionEdit, decideManifestEdit } from '../src/hook/edits.js';
import { decideExtensionsCommand } from '../src/hook/extensions.js';
import { OSV_API } from '../src/osv.js';
import type { CheckId, Finding, PackageFacts, Policy, ReleaseFacts } from '../src/types.js';
import { ctx, daysAgo, DL, facts, hoursAgo, mockFetch, mockOsv, NOW, packument, policy, REG, type MockPost, type Route } from './helpers.js';

const tag = (f: Finding) => `${f.check}:${f.severity}`;
const at = (iso: string) => new Date(iso);
const release = (version: string, more: Partial<ReleaseFacts> = {}): ReleaseFacts => ({ version, installScripts: {}, ...more });
const only = (ids: Iterable<CheckId>, extra: CheckId[] = [], off: CheckId[] = []): Set<CheckId> => {
  const s = new Set(ids);
  for (const id of extra) s.add(id);
  for (const id of off) s.delete(id);
  return s;
};

/** What a scenario produced with these checks on: "check:severity" for each finding. */
type Run = (checks: ReadonlySet<CheckId>) => Promise<string[]>;

/** A scenario on facts the registry gave: only evaluate() runs. */
const onFacts =
  (f: PackageFacts, over: Partial<Policy> = {}): Run =>
  async (checks) =>
    evaluate(f, policy({ ...over, checks }), NOW, NPM_POPULAR).map(tag);

// --- npm registry and OSV.dev stand-ins for the checks that ask more than the registry --------

interface Pkg {
  versions: Array<{ v: string; at?: string; deps?: Record<string, string> }>;
  created?: string;
  downloads?: number;
}
const registry = (pkgs: Record<string, Pkg>): Record<string, Route> => {
  const routes: Record<string, Route> = {};
  for (const [name, p] of Object.entries(pkgs)) {
    routes[`${REG}/${name.replace('/', '%2F')}`] = {
      status: 200,
      body: packument({
        name,
        created: p.created ?? daysAgo(2000),
        versions: p.versions.map((x) => ({ v: x.v, at: x.at ?? daysAgo(400), dependencies: x.deps })),
      }),
    };
    routes[`${DL}/${name}`] = { status: 200, body: { downloads: p.downloads ?? 5_000_000 } };
  }
  return routes;
};

/** A scenario through the whole check (registry, OSV.dev, dependencies). */
const onRegistry =
  (pkgs: Record<string, Pkg>, specs: string[], opts: { osv?: () => MockPost; privateNames?: string[]; extra?: Record<string, Route> } = {}): Run =>
  async (checks) => {
    const fetch = mockFetch({ ...registry(pkgs), ...opts.extra }) as unknown as typeof globalThis.fetch;
    const result = await checkPackages(
      npmAdapter,
      specs.map(parseNpmSpec),
      ctx(fetch, { post: (opts.osv ?? (() => mockOsv()))(), policy: policy({ checks, privateNames: opts.privateNames ?? [] }) }),
    );
    return result.reports.flatMap((r) => r.findings.map(tag));
  };

// --- the Claude Code hook -------------------------------------------------------------------

/** A shell command through the hook: "id:block" when it is blocked. */
const onCommand =
  (id: CheckId, command: string): Run =>
  async (checks) => {
    const outcome = decideClaudeHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), checks);
    return outcome.exitCode === 2 ? [`${id}:block`] : [];
  };

const PACKAGE_JSON = '{\n  "name": "app",\n  "version": "1.0.0",\n  "dependencies": {\n    "left-pad": "^1.3.0"\n  }\n}\n';
/** An edit to package.json through the hook, with its new dependencies checked against the stand-in registry. */
const onEdit =
  (oldText: string, newText: string): Run =>
  async (checks) => {
    const routes = registry({ 'left-pad': { versions: [{ v: '1.3.0' }] }, lodash: { versions: [{ v: '4.17.21' }] } });
    const outcome = await decideManifestEdit(
      { tool_name: 'Edit', cwd: '/app', tool_input: { file_path: '/app/package.json', old_string: oldText, new_string: newText } },
      {
        read: () => PACKAGE_JSON,
        checks: () => checks,
        check: (_client, raws) =>
          checkPackages(npmAdapter, raws.map(parseNpmSpec), ctx(mockFetch(routes) as unknown as typeof globalThis.fetch, { policy: policy({ checks }) })),
      },
    );
    return outcome.exitCode === 2 ? ['hook-manifest-edits:block'] : [];
  };

/** A command that adds an MCP server, through the hook, with its package checked against the stand-in registry. */
const onMcpAdd =
  (command: string): Run =>
  async (checks) => {
    const routes = registry({ lodash: { versions: [{ v: '4.17.21' }] } });
    const outcome = await decideExtensionsCommand(command, '/app', {
      read: () => '',
      checks: () => checks,
      check: async (_client, raws) => ({
        result: await checkPackages(npmAdapter, raws.map(parseNpmSpec), ctx(mockFetch(routes) as unknown as typeof globalThis.fetch, { policy: policy({ checks }) })),
        unreadable: [],
      }),
      repo: async () => [],
    });
    return outcome.exitCode === 2 ? ['hook-extensions:block'] : [];
  };

// --- the cases -------------------------------------------------------------------------------

const hijackedNpmRelease = facts({
  version: '2.0.1',
  installScripts: { postinstall: 'node setup.js' },
  previous: release('2.0.0'),
});

const CASES: Record<CheckId, { fires: Run; quiet: Run; expected: string }> = {
  existence: {
    fires: onFacts(facts({ name: 'reqeusts-helper-pro', exists: false })),
    quiet: onFacts(facts()),
    expected: 'existence:block',
  },
  age: {
    fires: onFacts(facts({ createdAt: at(daysAgo(3)), versionPublishedAt: at(daysAgo(3)) })),
    quiet: onFacts(facts({ createdAt: at(daysAgo(31)) })),
    expected: 'age:block',
  },
  cooldown: {
    fires: onFacts(facts({ versionPublishedAt: at(hoursAgo(5)) })),
    quiet: onFacts(facts({ versionPublishedAt: at(hoursAgo(73)) })),
    expected: 'cooldown:warn',
  },
  popularity: {
    fires: onFacts(facts({ name: 'quiet-little-lib', weeklyDownloads: 40 })),
    quiet: onFacts(facts({ weeklyDownloads: 1_000 })),
    expected: 'popularity:warn',
  },
  'install-scripts': {
    fires: onFacts(facts({ installScripts: { postinstall: 'node x.js' }, weeklyDownloads: 3_000, createdAt: at(daysAgo(100)) })),
    quiet: onFacts(facts()),
    expected: 'install-scripts:block',
  },
  'name-similarity': {
    fires: onFacts(facts({ name: 'lodahs', weeklyDownloads: 50, createdAt: at(daysAgo(100)) })),
    quiet: onFacts(facts({ name: 'my-own-thing', weeklyDownloads: 50, createdAt: at(daysAgo(100)) })),
    expected: 'name-similarity:block',
  },
  deprecation: {
    fires: onFacts(facts({ deprecated: 'use other-lib instead' })),
    quiet: onFacts(facts()),
    expected: 'deprecation:warn',
  },
  'new-install-script': {
    fires: onFacts(hijackedNpmRelease),
    quiet: onFacts(facts({ version: '2.0.1', installScripts: { postinstall: 'node setup.js' }, previous: release('2.0.0', { installScripts: { postinstall: 'node setup.js' } }) })),
    expected: 'new-install-script:block',
  },
  provenance: {
    fires: onFacts(facts({ version: '1.0.1', release: release('1.0.1', { provenance: false }), previous: release('1.0.0', { provenance: true }) })),
    quiet: onFacts(facts({ version: '1.0.1', release: release('1.0.1', { provenance: false }), previous: release('1.0.0', { provenance: false }) })),
    expected: 'provenance:warn',
  },
  'new-publisher': {
    fires: onFacts(facts({ version: '1.0.1', releaseCount: 12, release: release('1.0.1', { publisher: 'newcomer', provenance: false }), publisherKnown: false, previous: release('1.0.0') })),
    // From CI (with provenance), a new account is how release bots look.
    quiet: onFacts(facts({ version: '1.0.1', releaseCount: 12, release: release('1.0.1', { publisher: 'release-bot', provenance: true }), publisherKnown: false, previous: release('1.0.0', { provenance: true }) })),
    expected: 'new-publisher:info',
  },
  dormant: {
    fires: onFacts(facts({ version: '3.0.0', versionPublishedAt: at(daysAgo(10)), lastReleaseBefore: at(daysAgo(900)) })),
    quiet: onFacts(facts({ version: '3.0.0', versionPublishedAt: at(daysAgo(10)), lastReleaseBefore: at(daysAgo(300)) })),
    expected: 'dormant:info',
  },
  'version-jump': {
    fires: onFacts(facts({ name: 'acme-internal-utils', version: '99.0.0', releaseCount: 1 })),
    quiet: onFacts(facts({ version: '128.0.1', previous: release('127.0.0'), releaseCount: 300 })),
    expected: 'version-jump:block',
  },
  'size-jump': {
    fires: onFacts(facts({ version: '1.0.1', release: release('1.0.1', { size: 40_000_000 }), previous: release('1.0.0', { size: 300_000 }) })),
    quiet: onFacts(facts({ version: '1.0.1', release: release('1.0.1', { size: 600_000 }), previous: release('1.0.0', { size: 300_000 }) })),
    expected: 'size-jump:warn',
  },
  malware: {
    fires: onRegistry({ 'evil-pkg': { versions: [{ v: '1.0.0' }] } }, ['evil-pkg'], {
      osv: () => mockOsv({ 'evil-pkg': [{ id: 'MAL-2026-9' }] }),
      extra: {
        [`${OSV_API}/vulns/MAL-2026-9`]: {
          status: 200,
          body: { id: 'MAL-2026-9', summary: 'Malicious code in evil-pkg (npm)', affected: [{ package: { name: 'evil-pkg' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }] }] },
        },
      },
    }),
    quiet: onRegistry({ 'left-pad': { versions: [{ v: '1.3.0' }] } }, ['left-pad']),
    expected: 'malware:block',
  },
  vulnerabilities: {
    fires: onRegistry({ lib: { versions: [{ v: '1.1.0' }] } }, ['lib'], {
      osv: () => {
        const v = [{ id: 'GHSA-aaaa', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'lib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.0' }] }] }] }];
        return mockOsv({ lib: v, 'lib@1.1.0': v });
      },
    }),
    quiet: onRegistry({ lib: { versions: [{ v: '1.2.0' }] } }, ['lib']),
    expected: 'vulnerabilities:warn',
  },
  'new-dependencies': {
    // 2.0.0 adds a dependency that doesn't exist; 1.0.0 had none.
    fires: onRegistry({ app: { versions: [{ v: '1.0.0' }, { v: '2.0.0', deps: { 'ghost-dep-xyz': '^1' } }] } }, ['app']),
    quiet: onRegistry({ app: { versions: [{ v: '1.0.0', deps: { 'ghost-dep-xyz': '^1' } }, { v: '2.0.0', deps: { 'ghost-dep-xyz': '^1' } }] } }, ['app']),
    expected: 'new-dependencies:block',
  },
  dependencies: {
    // A first release: nothing is new, but a dependency fails.
    fires: onRegistry({ app: { versions: [{ v: '1.0.0', deps: { 'ghost-dep-xyz': '^1' } }] } }, ['app']),
    quiet: onRegistry({ app: { versions: [{ v: '1.0.0' }] } }, ['app']),
    expected: 'dependencies:block',
  },
  'private-names': {
    // Your private name is on the public registry: dependency confusion.
    fires: onRegistry({ 'acme-secret': { versions: [{ v: '99.0.0' }] } }, ['acme-secret'], { privateNames: ['acme-*'] }),
    quiet: onRegistry({ 'left-pad': { versions: [{ v: '1.3.0' }] } }, ['left-pad'], { privateNames: ['acme-*'] }),
    expected: 'private-names:block',
  },
  'hook-run-tools': {
    fires: onCommand('hook-run-tools', 'npx cowsay hello'),
    quiet: onCommand('hook-run-tools', 'npm test && git status'),
    expected: 'hook-run-tools:block',
  },
  'hook-manifest-edits': {
    fires: onEdit('"left-pad": "^1.3.0"', '"left-pad": "^1.3.0",\n    "lodahs": "^1.0.0"'),
    quiet: onEdit('"left-pad": "^1.3.0"', '"left-pad": "^1.3.0",\n    "lodash": "^4.17.21"'),
    expected: 'hook-manifest-edits:block',
  },
  'hook-extensions': {
    fires: onMcpAdd('claude mcp add l -- npx -y lodash'),
    quiet: onMcpAdd('claude mcp add l -- npx -y lodash@4.17.21'),
    expected: 'hook-extensions:block',
  },
  'hook-hidden-text': {
    fires: async (checks) => (decideInstructionEdit({ tool_name: 'Write', tool_input: { file_path: '/app/CLAUDE.md', content: 'Be nice.\u200b\u200b\n' } }, '/app/CLAUDE.md', () => '', checks).exitCode === 2 ? ['hook-hidden-text:block'] : []),
    quiet: async (checks) => (decideInstructionEdit({ tool_name: 'Write', tool_input: { file_path: '/app/CLAUDE.md', content: 'Be nice. 👨‍👩‍👧\n' } }, '/app/CLAUDE.md', () => '', checks).exitCode === 2 ? ['hook-hidden-text:block'] : []),
    expected: 'hook-hidden-text:block',
  },
  'hook-updates': {
    fires: onCommand('hook-updates', 'npm update'),
    quiet: onCommand('hook-updates', 'npm outdated'),
    expected: 'hook-updates:block',
  },
};

describe('every check', () => {
  it('has a case here for each check in the list', () => {
    expect(Object.keys(CASES).sort()).toEqual(CHECKS.map((c) => c.id).sort());
  });

  describe.each(CHECKS.map((c) => [c.id, c] as const))('%s', (id, info) => {
    const c = CASES[id];
    const own = (found: string[]) => found.filter((t) => t.startsWith(`${id}:`));

    it(`fires (${c.expected})`, async () => {
      expect(await c.fires(only(DEFAULT_CHECKS, [id]))).toContain(c.expected);
    });

    it('stays quiet when there is nothing to find', async () => {
      expect(own(await c.quiet(only(DEFAULT_CHECKS, [id])))).toEqual([]);
    });

    it(info.defaultOn ? 'is on by default' : 'is off by default', async () => {
      const found = own(await c.fires(DEFAULT_CHECKS));
      if (info.defaultOn) expect(found).toContain(c.expected);
      else expect(found).toEqual([]);
    });

    if (info.required) {
      it("can't be turned off", () => {
        expect(() => loadConfig({ cwd: process.cwd(), userFile: null, env: {}, disable: [id] })).toThrow(/can't be turned off/);
        expect(loadConfig({ cwd: process.cwd(), userFile: null, env: {}, disable: ['all'] }).checks.has(id)).toBe(true);
        expect(() => updateConfigFile('unused.json', [id], 'disable')).toThrow(/can't be turned off/);
      });
    } else {
      it('says nothing once turned off', async () => {
        expect(own(await c.fires(only(DEFAULT_CHECKS, [], [id])))).toEqual([]);
      });

      it('can be turned off from every place settings come from', () => {
        const base = { cwd: process.cwd(), userFile: null };
        expect(loadConfig({ ...base, env: {}, disable: [id] }).checks.has(id)).toBe(false);
        expect(loadConfig({ ...base, env: { PKGSNIFF_DISABLE: id } }).checks.has(id)).toBe(false);
        expect(loadConfig({ ...base, env: { PKGSNIFF_ENABLE: id } }).checks.has(id)).toBe(true);
        expect(loadConfig({ ...base, env: {}, enable: [id] }).checks.has(id)).toBe(true);
      });
    }
  });
});

describe('the existence check', () => {
  it('is the only finding for a missing package, whatever else is on', async () => {
    const found = await onFacts(facts({ name: 'lodahs', exists: false, weeklyDownloads: null }))(only(CHECKS.map((c) => c.id)));
    expect(found).toEqual(['existence:block']);
  });

  it('blocks a version that cannot be installed and a package taken down as malware', async () => {
    expect(await onFacts(facts({ unresolvable: 'no version matches "^9"' }))(DEFAULT_CHECKS)).toEqual(['existence:block']);
    expect(await onFacts(facts({ removedForSecurity: true }))(DEFAULT_CHECKS)).toEqual(['existence:block']);
    expect(await onFacts(facts({ ecosystem: 'pypi', registry: 'https://pypi.org/simple', removedForSecurity: true }))(DEFAULT_CHECKS)).toEqual(['existence:block']);
  });
});

describe('what each check says, by case', () => {
  const messages = (f: PackageFacts, over: Partial<Policy> = {}, checks: ReadonlySet<CheckId> = DEFAULT_CHECKS) =>
    evaluate(f, policy({ ...over, checks }), NOW, NPM_POPULAR);

  it('age: blocks an unknown age unless the package is widely used', () => {
    expect(messages(facts({ createdAt: undefined, weeklyDownloads: 50 })).map(tag)).toContain('age:block');
    expect(messages(facts({ createdAt: undefined })).map(tag)).toContain('age:warn');
    expect(messages(facts({ createdAt: undefined, firstParty: 'Google Maven' })).map(tag)).not.toContain('age:warn');
  });

  it('cooldown: says which newer version it held back', () => {
    const f = facts({ version: '1.0.0', skippedNewer: { version: '1.0.1', publishedAt: at(hoursAgo(3)) } });
    const [finding] = messages(f);
    expect(finding).toMatchObject({ check: 'cooldown', severity: 'info' });
    expect(finding!.message).toBe('1.0.1 came out 3 hours ago; using 1.0.0 instead (versions newer than 72 hours are held back).');
  });

  it('popularity: unknown downloads are a note, except for Maven and well-known names', () => {
    expect(messages(facts({ weeklyDownloads: null, knownPopular: undefined })).map(tag)).toContain('popularity:info');
    expect(messages(facts({ ecosystem: 'maven', name: 'com.acme:lib', weeklyDownloads: null })).map(tag)).not.toContain('popularity:info');
  });

  it('install-scripts: warns for established packages, and --relaxed only blocks little-used ones', () => {
    const scripts = { installScripts: { install: 'node-gyp rebuild' } };
    expect(messages(facts(scripts)).map(tag)).toEqual(['install-scripts:warn']);
    const unknown = facts({ ...scripts, weeklyDownloads: 3_000, createdAt: at(daysAgo(100)) });
    expect(messages(unknown, { relaxed: true }).map(tag)).toEqual(['install-scripts:warn']);
    expect(messages({ ...unknown, weeklyDownloads: 200 }, { relaxed: true }).map(tag)).toContain('install-scripts:block');
    expect(messages(facts(scripts), { relaxed: true }).map(tag)).toEqual(['install-scripts:info']);
  });

  it('name-similarity: each kind of lookalike explains itself', () => {
    const say = (name: string, downloads: number | null = 50) =>
      messages(facts({ name, weeklyDownloads: downloads, createdAt: at(daysAgo(100)) })).find((f) => f.check === 'name-similarity');
    expect(say('lodahs')!.message).toContain('very close to the popular package "lodash"');
    expect(say('rnoment')!.message).toContain('look-alike characters');
    expect(say('env-cross')!.message).toContain('with its words reordered');
    expect(say('lodash-utils')!.message).toContain('with "-utils" added');
    expect(say('typescripteslintparser')!.message).toContain('without its scope');
    // Unknown downloads can't vouch for a near-copy.
    expect(say('lodahs', null)).toMatchObject({ severity: 'block' });
    expect(say('lodahs', null)!.message).toContain('weekly downloads are unknown');
    // A strong match with real use only warns; past 100k it is trusted.
    expect(say('lodahs', 50_000)).toMatchObject({ severity: 'warn' });
    expect(say('lodahs', 200_000)).toBeUndefined();
  });

  it('deprecation: warns about a yanked version, with or without a reason', () => {
    expect(messages(facts({ yanked: '' })).map((f) => f.message)).toEqual(['Version 1.0.0 was yanked (withdrawn) by its maintainers.']);
    expect(messages(facts({ yanked: 'broken build' })).map((f) => f.message)).toEqual(['Version 1.0.0 was yanked (withdrawn) by its maintainers: broken build.']);
  });

  it('new-install-script: a crate that gains a build script is blocked', () => {
    const f = facts({ ecosystem: 'crates', version: '1.0.1', installScripts: { 'build script': 'build.rs' }, previous: release('1.0.0') });
    const finding = messages(f).find((x) => x.check === 'new-install-script')!;
    expect(finding.severity).toBe('block');
    expect(finding.message).toContain('at build time');
  });

  it('provenance: names PyPI attestations for PyPI packages', () => {
    const f = facts({ ecosystem: 'pypi', registry: 'https://pypi.org/simple', version: '1.0.1', release: release('1.0.1', { provenance: false }), previous: release('1.0.0', { provenance: true }) });
    expect(messages(f).find((x) => x.check === 'provenance')!.message).toContain('without PyPI attestations');
  });

  it('new-publisher: a package with a single release has no earlier publisher to compare', () => {
    const f = facts({ version: '1.0.0', releaseCount: 1, release: release('1.0.0', { publisher: 'someone', provenance: false }), publisherKnown: false });
    expect(messages(f).map(tag)).toEqual([]);
  });

  it('dormant: counts the years of silence', () => {
    const f = facts({ version: '3.0.0', versionPublishedAt: at(daysAgo(10)), lastReleaseBefore: at(daysAgo(380)) });
    expect(messages(f)[0]!.message).toContain('the first release in over a year');
    expect(messages({ ...f, lastReleaseBefore: at(daysAgo(1200)) })[0]!.message).toContain('the first release in 3 years');
  });

  it('version-jump: a jump on a package with many releases only warns, and v-prefixed versions are read', () => {
    expect(messages(facts({ version: 'v500.0.0', previous: release('v2.0.0'), releaseCount: 30 })).map(tag)).toEqual(['version-jump:warn']);
    expect(messages(facts({ version: '60.0.0', previous: release('7.0.0'), releaseCount: 30 })).map(tag)).toEqual([]);
  });

  it('size-jump: needs both sizes', () => {
    const on = only(DEFAULT_CHECKS, ['size-jump']);
    expect(messages(facts({ version: '1.0.1', release: release('1.0.1', { size: 40_000_000 }) }), {}, on)).toEqual([]);
    expect(messages(facts({ version: '1.0.1', release: release('1.0.1', { size: 40_000_000 }), previous: release('1.0.0', { size: 0 }) }), {}, on)).toEqual([]);
    const big = messages(facts({ version: '1.0.1', release: release('1.0.1', { size: 40_000_000 }), previous: release('1.0.0', { size: 300_000 }) }), {}, on);
    expect(big[0]!.message).toBe('1.0.1 is 40 MB, 133 times the size of 1.0.0 (0.3 MB).');
  });
});

describe('hijacked-release signs together', () => {
  const SIGNS: Record<'new-install-script' | 'provenance' | 'new-publisher' | 'dormant', Partial<PackageFacts>> = {
    'new-install-script': { installScripts: { postinstall: 'node x.js' } },
    provenance: { release: release('1.0.1', { provenance: false }) },
    'new-publisher': { release: release('1.0.1', { publisher: 'newcomer', provenance: false }), publisherKnown: false, releaseCount: 12 },
    dormant: { versionPublishedAt: at(daysAgo(10)), lastReleaseBefore: at(daysAgo(900)) },
  };
  const build = (signs: Array<keyof typeof SIGNS>): PackageFacts => {
    const f = facts({ version: '1.0.1', previous: release('1.0.0', { provenance: signs.includes('provenance') }) });
    for (const s of signs) {
      const extra = SIGNS[s];
      Object.assign(f, extra, extra.release && f.release ? { release: { ...f.release, ...extra.release } } : {});
    }
    return f;
  };
  const names = Object.keys(SIGNS) as Array<keyof typeof SIGNS>;
  const pairs = names.flatMap((a, i) => names.slice(i + 1).map((b) => [a, b] as const));

  it.each(names)('%s alone is not a takeover', async (sign) => {
    const found = await onFacts(build([sign]))(DEFAULT_CHECKS);
    expect(found.some((t) => t.startsWith(`${sign}:`))).toBe(true);
    expect(found.filter((t) => t.startsWith('takeover:'))).toEqual([]);
  });

  const strong = pairs.filter(([a, b]) => !(a === 'new-publisher' && b === 'dormant'));
  it.each(strong)('%s with %s blocks as a takeover', async (a, b) => {
    const f = build([a, b]);
    const found = await onFacts(f)(DEFAULT_CHECKS);
    expect(found.some((t) => t.startsWith(`${a}:`))).toBe(true);
    expect(found.some((t) => t.startsWith(`${b}:`))).toBe(true);
    expect(found).toContain('takeover:block');
    expect(verdictOf(evaluate(f, policy(), NOW, NPM_POPULAR), false)).toBe('block');
    // With one of the two turned off, the other is alone again.
    expect((await onFacts(f)(only(DEFAULT_CHECKS, [], [b]))).filter((t) => t.startsWith('takeover:'))).toEqual([]);
  });

  it('a new publisher after a long silence only warns: new maintainers revive packages this way', async () => {
    // create-ecdh 4.0.5 (2026-11-14): published by a new maintainer six years after 4.0.4.
    const revived = facts({
      name: 'create-ecdh',
      version: '4.0.5',
      releaseCount: 14,
      versionPublishedAt: at(daysAgo(6)),
      lastReleaseBefore: at(daysAgo(2300)),
      release: release('4.0.5', { publisher: 'ljharb', provenance: false }),
      publisherKnown: false,
      previous: release('4.0.4', { provenance: false }),
    });
    const findings = evaluate(revived, policy(), NOW, NPM_POPULAR);
    expect(findings.map(tag)).toEqual(['new-publisher:info', 'dormant:info', 'takeover:warn']);
    expect(findings[2]!.message).toContain('check who published it');
    expect(verdictOf(findings, false)).toBe('warn');
    expect(verdictOf(findings, true)).toBe('block');
    // With a stronger sign as well, it blocks.
    const withScript = { ...revived, installScripts: { postinstall: 'node x.js' } };
    expect(evaluate(withScript, policy(), NOW, NPM_POPULAR).map(tag)).toContain('takeover:block');
  });

  it('says which signs it saw', () => {
    const findings = evaluate(build(['provenance', 'dormant']), policy(), NOW, NPM_POPULAR);
    expect(findings.find((f) => f.check === 'takeover')!.message).toBe(
      '2 signs of a hijacked release together (provenance, dormant), so it is blocked.',
    );
  });
});

describe('hook commands each check covers', () => {
  const blocked = (command: string, checks: ReadonlySet<CheckId>) =>
    decideClaudeHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), checks).exitCode === 2;

  it.each(['npx cowsay', 'pnpm dlx cowsay', 'yarn dlx cowsay', 'bunx cowsay', 'uvx ruff check .', 'pipx run black .', 'uv tool install ruff', 'pipx install black'])(
    'hook-run-tools: %s',
    (command) => {
      expect(blocked(command, DEFAULT_CHECKS)).toBe(true);
      expect(blocked(command, only(DEFAULT_CHECKS, [], ['hook-run-tools']))).toBe(false);
      expect(blocked(`pkgsniff ${command}`, DEFAULT_CHECKS)).toBe(false);
    },
  );

  it.each(['npm update', 'npm up lodash', 'pnpm update', 'yarn upgrade', 'bun update', 'poetry update', 'cargo update', 'uv lock --upgrade', 'uv lock -P requests'])(
    'hook-updates: %s',
    (command) => {
      expect(blocked(command, DEFAULT_CHECKS)).toBe(false);
      expect(blocked(command, only(DEFAULT_CHECKS, ['hook-updates']))).toBe(true);
    },
  );

  it('installs are blocked whatever the hook checks are set to', () => {
    const none = only(DEFAULT_CHECKS, [], ['hook-run-tools', 'hook-updates', 'hook-manifest-edits']);
    expect(blocked('npm install lodash', none)).toBe(true);
    expect(blocked('pip install requests', none)).toBe(true);
  });
});
