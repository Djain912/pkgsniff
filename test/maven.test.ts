import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createMavenAdapter,
  GOOGLE_MAVEN,
  MAVEN_CENTRAL,
  parseListing,
  parseMavenSpec,
  parseMetadata,
  resolveMavenVersion,
  type MavenArtifact,
} from '../src/adapters/maven.js';
import { compareMavenVersions, isMavenPreRelease } from '../src/adapters/maven-version.js';
import { MemoryCache } from '../src/cache.js';
import { DEFAULT_POLICY, evaluate } from '../src/checks.js';
import { MAVEN_POPULAR } from '../src/data/maven-popular.js';
import { checkPackages } from '../src/guard.js';
import { UsageError } from '../src/types.js';
import { ctx, daysAgo, facts, hoursAgo, mockFetch, NOW, type Route } from './helpers.js';

const HOUR = 3_600_000;
const COOLDOWN = 72 * HOUR;

describe('Maven version order', () => {
  it.each([
    ['1.0-alpha1', '1.0-beta'],
    ['1.0-beta', '1.0-M1'],
    ['1.0-M1', '1.0-rc1'],
    ['1.0-rc1', '1.0-SNAPSHOT'],
    ['1.0-SNAPSHOT', '1.0'],
    ['1.0', '1.0-sp1'],
    ['1.0-sp1', '1.0-foo'],
    ['1.0-foo', '1.0.1'],
    ['1.9', '1.10'],
    ['2.0.0-RC2', '2.0.0'],
    ['33.0.0-android', '33.0.0-jre'],
    ['32.1.3-jre', '33.0.0-jre'],
    ['r09', '10.0'],
  ])('%s < %s', (a, b) => {
    expect(compareMavenVersions(a, b)).toBeLessThan(0);
    expect(compareMavenVersions(b, a)).toBeGreaterThan(0);
  });

  it.each([
    ['1', '1.0.0'],
    ['1.0', '1-ga'],
    ['1.0-final', '1'],
    ['1.0.RELEASE', '1.0'],
    ['1.0-cr1', '1.0-rc1'],
    ['1.0-a1', '1.0-alpha-1'],
  ])('%s = %s', (a, b) => {
    expect(compareMavenVersions(a, b)).toBe(0);
  });

  it('knows pre-releases', () => {
    for (const v of ['1.0-RC1', '2.0.0-M3', '1.1-beta-2', '3.0-SNAPSHOT', '1.0-b2', '5.0.0-alpha.1', '1.20.0-alpha01', '4.0.0-preview']) {
      expect(isMavenPreRelease(v), v).toBe(true);
    }
    for (const v of ['1.0', '33.0.0-jre', '2.0.0.RELEASE', '5.6.15.Final', 'r09', '9.4.53.v20231009', '1.0-android']) {
      expect(isMavenPreRelease(v), v).toBe(false);
    }
  });
});

describe('parseMavenSpec', () => {
  it('reads groupId:artifactId[:version]', () => {
    expect(parseMavenSpec('com.google.guava:guava')).toEqual({ raw: 'com.google.guava:guava', name: 'com.google.guava:guava', range: '' });
    expect(parseMavenSpec('junit:junit:4.13.2').range).toBe('4.13.2');
  });

  it.each(['guava', 'a:b:c:d', 'com.google.guava:', ':guava', 'com.google guava:guava', 'g:a:[1.0,2.0)'])('refuses %s', (raw) => {
    expect(() => parseMavenSpec(raw)).toThrow(UsageError);
  });
});

const metadata = (versions: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<metadata>\n  <groupId>g</groupId>\n  <artifactId>a</artifactId>\n  <versioning>\n    <latest>${versions.at(-1)}</latest>\n    <versions>\n${versions
    .map((v) => `      <version>${v}</version>`)
    .join('\n')}\n    </versions>\n  </versioning>\n</metadata>\n`;

/** A Maven Central folder listing; `at` is an ISO time. */
const listing = (entries: Array<[string, string]>) =>
  `<html><body><pre id="contents">\n<a href="../">../</a>\n${entries
    .map(([v, at]) => `<a href="${v}/" title="${v}/">${v}/</a>${' '.repeat(40)}${at.slice(0, 10)} ${at.slice(11, 16)}         -      `)
    .join('\n')}\n<a href="maven-metadata.xml" title="maven-metadata.xml">maven-metadata.xml</a>     2026-11-02 18:07       6079      \n</pre></body></html>`;

describe('Maven Central documents', () => {
  it('reads the version list and the publish times', () => {
    expect(parseMetadata(metadata(['1.0', '1.1']))).toEqual(['1.0', '1.1']);
    expect(() => parseMetadata('<html>not found</html>')).toThrow();
    expect(parseListing(listing([['1.0', '2011-09-28T16:04:00Z'], ['2.0-rc1', '2026-11-19T08:30:00Z']]))).toEqual({
      '1.0': '2011-09-28T16:04:00Z',
      '2.0-rc1': '2026-11-19T08:30:00Z',
    });
    const proto = parseListing(listing([['__proto__', '2026-11-19T08:30:00Z']]));
    expect(Object.getPrototypeOf(proto)).toBeNull();
    expect(proto['__proto__']).toBe('2026-11-19T08:30:00Z');
  });
});

describe('resolveMavenVersion', () => {
  const doc = (versions: Record<string, string | undefined>): MavenArtifact => ({
    repository: 'central',
    versions: Object.keys(versions),
    published: Object.fromEntries(Object.entries(versions).filter((e): e is [string, string] => e[1] !== undefined)),
  });
  const guava = doc({
    '32.1.3-jre': daysAgo(700),
    '33.0.0-android': daysAgo(300),
    '33.0.0-jre': daysAgo(300),
    '34.0.0-rc1': daysAgo(10),
    '33.1.0-jre': daysAgo(100),
  });

  it('picks the highest release, not the newest upload or a pre-release', () => {
    expect(resolveMavenVersion(guava, '', NOW, COOLDOWN).version).toBe('33.1.0-jre');
    expect(resolveMavenVersion(doc({ '1.0-SNAPSHOT': undefined, '1.0-rc1': daysAgo(50) }), '', NOW, COOLDOWN).version).toBe('1.0-rc1');
  });

  it('checks the exact version asked for', () => {
    expect(resolveMavenVersion(guava, '34.0.0-rc1', NOW, COOLDOWN).version).toBe('34.0.0-rc1');
    expect(resolveMavenVersion(guava, '99.0', NOW, COOLDOWN).reason).toBe("version 99.0 doesn't exist (the newest release is 33.1.0-jre)");
    expect(resolveMavenVersion(doc({}), '', NOW, COOLDOWN).reason).toBe('it has no released versions');
  });

  it('holds back releases inside the cooldown window', () => {
    const fresh = doc({ '1.0.0': daysAgo(400), '1.0.1': hoursAgo(3) });
    expect(resolveMavenVersion(fresh, '', NOW, COOLDOWN)).toEqual({
      version: '1.0.0',
      skippedNewer: { version: '1.0.1', publishedAt: new Date(hoursAgo(3)) },
    });
  });
});

// --- lookups ----------------------------------------------------------------------------------

const central = (group: string, artifact: string) => `${MAVEN_CENTRAL}/${group.replace(/\./g, '/')}/${artifact}`;
const google = (group: string, artifact: string) => `${GOOGLE_MAVEN}/${group.replace(/\./g, '/')}/${artifact}`;
const GOOGLE_INDEX: Route = {
  status: 200,
  raw: `<?xml version='1.0' encoding='UTF-8'?>\n<metadata>\n  <androidx.core/>\n  <org.jetbrains.kotlin/>\n</metadata>\n`,
};
const lookup = (spec: string, routes: Record<string, Route>, cache?: MemoryCache) => {
  const f = mockFetch({ [`${GOOGLE_MAVEN}/master-index.xml`]: GOOGLE_INDEX, ...routes });
  return { f, facts: createMavenAdapter('.').lookup(parseMavenSpec(spec), { ...ctx(f), cache }) };
};

describe('Maven lookups', () => {
  const guavaRoutes = (): Record<string, Route> => ({
    [`${central('com.google.guava', 'guava')}/maven-metadata.xml`]: {
      status: 200,
      raw: metadata(['10.0', '33.0.0-jre']),
      headers: { etag: '"m1"' },
    },
    [`${central('com.google.guava', 'guava')}/`]: {
      status: 200,
      raw: listing([['10.0', daysAgo(5000)], ['33.0.0-jre', daysAgo(300)]]),
    },
  });

  it("asks Maven Central without waiting for Google's group index", async () => {
    const { f, facts } = lookup('com.google.guava:guava', guavaRoutes());
    expect((await facts).version).toBe('33.0.0-jre');
    const metadataCall = f.calls.indexOf(`${central('com.google.guava', 'guava')}/maven-metadata.xml`);
    expect(metadataCall).toBeGreaterThanOrEqual(0);
    expect(metadataCall).toBeLessThan(f.calls.indexOf(`${GOOGLE_MAVEN}/master-index.xml`));
  });

  it('reads Maven Central', async () => {
    const { facts: pending } = lookup('com.google.guava:guava', guavaRoutes());
    expect(await pending).toMatchObject({
      ecosystem: 'maven',
      name: 'com.google.guava:guava',
      registryName: 'Maven Central',
      exists: true,
      version: '33.0.0-jre',
      createdAt: new Date(daysAgo(5000)),
      versionPublishedAt: new Date(daysAgo(300)),
      weeklyDownloads: null,
      installScripts: {},
    });
  });

  it("uses Google's repository for its groups, with no dates to ask for", async () => {
    const { f, facts } = lookup('androidx.core:core-ktx', {
      [`${google('androidx.core', 'core-ktx')}/maven-metadata.xml`]: { status: 200, raw: metadata(['1.12.0', '1.13.0-alpha01']) },
    });
    expect(await facts).toMatchObject({
      registryName: "Google's Maven repository",
      version: '1.12.0',
      firstParty: expect.stringContaining('only Google publishes'),
    });
    expect(f.calls.some((u) => u.startsWith(MAVEN_CENTRAL))).toBe(false);
    // androidx is plainly Google's: its metadata is asked for without waiting for the group index.
    expect(f.calls.indexOf(`${google('androidx.core', 'core-ktx')}/maven-metadata.xml`)).toBeLessThan(
      f.calls.indexOf(`${GOOGLE_MAVEN}/master-index.xml`),
    );
  });

  it("falls back to Maven Central for artifacts of those groups that aren't on Google's", async () => {
    const { facts } = lookup('org.jetbrains.kotlin:kotlin-stdlib', {
      [`${central('org.jetbrains.kotlin', 'kotlin-stdlib')}/maven-metadata.xml`]: { status: 200, raw: metadata(['2.0.0']) },
      [`${central('org.jetbrains.kotlin', 'kotlin-stdlib')}/`]: { status: 200, raw: listing([['2.0.0', daysAgo(200)]]) },
    });
    expect(await facts).toMatchObject({ registryName: 'Maven Central', version: '2.0.0' });
    expect((await lookup('androidx.core:nope', {}).facts).registryName).toBe("Google's Maven repository or Maven Central");
  });

  it('suggests the right groupId for a hallucinated one', async () => {
    const result = await checkPackages(createMavenAdapter('.'), [parseMavenSpec('com.google.gson:gson')], {
      ...ctx(mockFetch({ [`${GOOGLE_MAVEN}/master-index.xml`]: GOOGLE_INDEX })),
    });
    expect(result.reports[0]!.findings[0]!.message).toBe(
      'Not found on Maven Central. The name may be hallucinated. Did you mean "com.google.code.gson:gson"?',
    );
  });

  it('fails closed when Maven Central gives no publish times', async () => {
    const routes = { ...guavaRoutes(), [`${central('com.google.guava', 'guava')}/`]: { status: 200, raw: '<html>moved</html>' } };
    const f = mockFetch({ [`${GOOGLE_MAVEN}/master-index.xml`]: GOOGLE_INDEX, ...routes });
    const result = await checkPackages(createMavenAdapter('.'), [parseMavenSpec('com.google.guava:guava')], ctx(f));
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings[0]!.message).toMatch(/did not say when com.google.guava:guava was published/);
  });

  it('caches artifacts and the Google index, and revalidates without the listing', async () => {
    const cache = new MemoryCache();
    await lookup('com.google.guava:guava', guavaRoutes(), cache).facts;
    const again = lookup('com.google.guava:guava', guavaRoutes(), cache);
    expect((await again.facts).fromCache).toBe(true);
    expect(again.f.calls).toEqual([]);

    const f = mockFetch({
      [`${GOOGLE_MAVEN}/master-index.xml`]: GOOGLE_INDEX,
      [`${central('com.google.guava', 'guava')}/maven-metadata.xml`]: { status: 304 },
    });
    const later = await createMavenAdapter('.').lookup(parseMavenSpec('com.google.guava:guava'), {
      ...ctx(f),
      cache,
      now: new Date(NOW.getTime() + 25 * HOUR),
    });
    expect(later.version).toBe('33.0.0-jre');
    // The Google index is re-read after a day; the listing isn't, since nothing changed.
    expect(f.calls.filter((u) => !u.endsWith('master-index.xml'))).toEqual([`${central('com.google.guava', 'guava')}/maven-metadata.xml`]);
  });
});

// --- what "add" prints ------------------------------------------------------------------------

describe('maven add / gradle add', () => {
  const items = [{ request: parseMavenSpec('com.google.guava:guava'), spec: 'com.google.guava:guava:33.0.0-jre' }];
  const project = (files: string[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pkgsniff-java-'));
    for (const f of files) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), '');
    }
    return dir;
  };

  it('prints a <dependency> for pom.xml', () => {
    expect(createMavenAdapter('.').instructions!(items, ['--scope', 'test'], 'maven')).toBe(
      'Add to <dependencies> in pom.xml:\n\n<dependency>\n  <groupId>com.google.guava</groupId>\n  <artifactId>guava</artifactId>\n  <version>33.0.0-jre</version>\n  <scope>test</scope>\n</dependency>',
    );
  });

  it('writes Gradle in the project’s own style', () => {
    expect(createMavenAdapter(project(['build.gradle.kts'])).instructions!(items, [], 'gradle')).toContain(
      'implementation("com.google.guava:guava:33.0.0-jre")',
    );
    expect(createMavenAdapter(project(['build.gradle'])).instructions!(items, ['--configuration=testImplementation'], 'gradle')).toContain(
      "testImplementation 'com.google.guava:guava:33.0.0-jre'",
    );
    const catalog = createMavenAdapter(project(['build.gradle.kts', 'gradle/libs.versions.toml'])).instructions!(items, [], 'gradle');
    expect(catalog).toContain('guava = { module = "com.google.guava:guava", version = "33.0.0-jre" }');
    expect(catalog).toContain('implementation(libs.guava)');
  });

  it('refuses options it does not know, invalid scopes, and needs an artifact', () => {
    expect(() => createMavenAdapter('.').instructions!(items, ['-D'], 'maven')).toThrow(UsageError);
    expect(() => createMavenAdapter('.').instructions!(items, ['--scope', 'test</scope><evil>'], 'maven')).toThrow(/not a valid Maven scope/);
    expect(() => createMavenAdapter('.').installCommands([], [], 'maven')).toThrow(/Name at least one artifact/);
  });
});

describe('checks on Maven artifacts', () => {
  const mavenFacts = (overrides: Parameters<typeof facts>[0]) =>
    facts({ ecosystem: 'maven', registry: MAVEN_CENTRAL, registryName: 'Maven Central', weeklyDownloads: null, ...overrides });
  const run = (overrides: Parameters<typeof facts>[0]) => evaluate(mavenFacts(overrides), DEFAULT_POLICY, NOW, MAVEN_POPULAR);

  it('says nothing about download counts, which Maven has none of', () => {
    expect(run({ name: 'com.google.guava:guava' })).toEqual([]);
  });

  it('warns about a known artifactId under another groupId', () => {
    expect(run({ name: 'io.github.someone:jackson-databind' })).toEqual([
      expect.objectContaining({ check: 'name-similarity', severity: 'warn', message: expect.stringContaining('com.fasterxml.jackson.core:jackson-databind') }),
    ]);
    // Generic artifactIds ("core", "api") are shared by many groups.
    expect(run({ name: 'io.github.someone:core' })).toEqual([]);
  });

  it("doesn't ask Google's repository for dates or lookalikes", () => {
    expect(run({ name: 'androidx.core:core-kts', createdAt: undefined, firstParty: 'only Google publishes there' })).toEqual([]);
  });
});
