import { existsSync } from 'node:fs';
import path from 'node:path';
import { MAVEN_POPULAR } from '../data/maven-popular.js';
import {
  RegistryError,
  UsageError,
  type Client,
  type EcosystemAdapter,
  type InstallItem,
  type LookupContext,
  type PackageFacts,
  type PackageRequest,
} from '../types.js';
import { compareMavenVersions, isMavenPreRelease } from './maven-version.js';
import { cooldownOf, errorText, fetchDoc, hostOf, loadWithCache, pickWithCooldown, request, type FetchResult, type Resolution } from './shared.js';

export const MAVEN_CENTRAL = 'https://repo1.maven.org/maven2';
/** Google's repository for Android and other Google libraries; only Google publishes to it. */
export const GOOGLE_MAVEN = 'https://dl.google.com/dl/android/maven2';
const GOOGLE_GROUPS_KEY = 'maven:google-groups';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const PART_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const VERSION_RE = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;

/** "com.google.guava:guava" or "com.google.guava:guava:33.0.0-jre". */
export function parseMavenSpec(raw: string): PackageRequest {
  const arg = raw.trim();
  const parts = arg.split(':');
  if (parts.length < 2 || parts.length > 3) {
    throw new UsageError(`"${raw}" is not a Maven coordinate. Write groupId:artifactId or groupId:artifactId:version.`);
  }
  const [group, artifact, version = ''] = parts as [string, string, string?];
  if (!PART_RE.test(group) || !PART_RE.test(artifact)) throw new UsageError(`"${raw}" is not a valid Maven coordinate.`);
  if (version !== '' && !VERSION_RE.test(version)) {
    throw new UsageError(
      /^[[(]/.test(version) ? `Version ranges ("${version}") are not supported. Name a version, or leave it out.` : `"${version}" in "${raw}" is not a valid version.`,
    );
  }
  return { raw, name: `${group}:${artifact}`, range: version };
}

export const splitCoordinate = (name: string): { group: string; artifact: string } => {
  const at = name.indexOf(':');
  return { group: name.slice(0, at), artifact: name.slice(at + 1) };
};

/** What pkgsniff keeps about one artifact. */
export interface MavenArtifact {
  repository: 'central' | 'google';
  versions: string[];
  /** Version -> publish time (ISO). Maven Central only. */
  published: Record<string, string>;
}

/** The <version> list of a maven-metadata.xml. */
export function parseMetadata(xml: string): string[] {
  if (!/<metadata[\s>]/.test(xml)) throw new Error('not maven-metadata.xml');
  const block = /<versions>([\s\S]*?)<\/versions>/.exec(xml)?.[1] ?? '';
  return [...block.matchAll(/<version>\s*([^<\s]+)\s*<\/version>/g)].map((m) => m[1]!);
}

/**
 * Publish times from Maven Central's folder listing: each version folder is listed with
 * the time it was created (UTC, to the minute). One request covers every version.
 */
export function parseListing(html: string): Record<string, string> {
  // Version names come from the listing HTML: with no prototype, "__proto__" stays an ordinary key.
  const out: Record<string, string> = Object.create(null);
  for (const m of html.matchAll(/<a href="([^"/?#]+)\/"[^>]*>[^<]*<\/a>\s+(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/g)) {
    out[decodeURIComponent(m[1]!)] = `${m[2]}T${m[3]}:00Z`;
  }
  return out;
}

const artifactPath = (group: string, artifact: string) => `${group.replace(/\./g, '/')}/${artifact}`;

async function fetchText(ctx: LookupContext, url: string, name: string): Promise<string> {
  const host = hostOf(url);
  try {
    const res = await request(ctx, url, { headers: { accept: 'text/html' } });
    if (!res.ok) throw new RegistryError(`${host} answered HTTP ${res.status} for ${name}`);
    return await res.text();
  } catch (err) {
    if (err instanceof RegistryError) throw err;
    throw new RegistryError(`Could not get ${name} from ${host}: ${errorText(err)}`);
  }
}

/** maven-metadata.xml, plus (Maven Central) the folder listing for publish times. */
async function fetchArtifact(
  ctx: LookupContext,
  repository: MavenArtifact['repository'],
  name: string,
  etag?: string,
): Promise<FetchResult<MavenArtifact>> {
  const { group, artifact } = splitCoordinate(name);
  const base = `${repository === 'central' ? MAVEN_CENTRAL : GOOGLE_MAVEN}/${artifactPath(group, artifact)}`;
  const metadata = fetchDoc(ctx, `${base}/maven-metadata.xml`, { name, accept: 'application/xml', etag, parse: (t) => t }, (raw) =>
    parseMetadata(raw as string),
  );
  if (repository === 'google') {
    const result = await metadata;
    return result.status === 'found' ? { ...result, doc: { repository, versions: result.doc, published: {} } } : result;
  }
  // Without an ETag the listing is fetched alongside; on revalidation only if something changed.
  const listing = etag ? undefined : fetchText(ctx, `${base}/`, name);
  listing?.catch(() => {}); // awaited below when it matters
  const result = await metadata;
  if (result.status !== 'found') return result;
  const published = parseListing(await (listing ?? fetchText(ctx, `${base}/`, name)));
  if (result.doc.length > 0 && Object.keys(published).length === 0) {
    // Without publish times neither the age check nor the cooldown could work: fail closed.
    throw new RegistryError(`${hostOf(base)} did not say when ${name} was published`);
  }
  return { ...result, doc: { repository, versions: result.doc, published } };
}

/** Groups served by Google's Maven repository (androidx.*, com.google.firebase, ...), from its index. */
/** Groups that are almost certainly on Google's repository, before its index says so. */
const LIKELY_GOOGLE = /^(?:androidx|android|com\.android|com\.google\.(?:android|firebase|gms|mlkit|ar))(?:\.|$)/;

function cachedGoogleGroups(ctx: LookupContext): ReadonlySet<string> | undefined {
  const hit = ctx.cache?.get<string[]>(GOOGLE_GROUPS_KEY);
  const age = hit ? ctx.now.getTime() - hit.storedAt.getTime() : Number.NaN;
  return hit && Array.isArray(hit.value) && age >= 0 && age < DAY ? new Set(hit.value) : undefined;
}

async function googleGroups(ctx: LookupContext): Promise<ReadonlySet<string>> {
  const cached = cachedGoogleGroups(ctx);
  if (cached) return cached;
  const xml = await fetchText(ctx, `${GOOGLE_MAVEN}/master-index.xml`, "Google's Maven index");
  const groups = [...xml.matchAll(/<([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*\/>/g)].map((m) => m[1]!);
  if (groups.length === 0) throw new RegistryError("Google's Maven index could not be read");
  ctx.cache?.set(GOOGLE_GROUPS_KEY, groups, ctx.now);
  return new Set(groups);
}

/**
 * The version a build would get for `requested`: that exact version, or (none asked)
 * the highest release that isn't a pre-release, with the version cooldown.
 */
export function resolveMavenVersion(doc: MavenArtifact, requested: string, now: Date, cooldownMs: number): Resolution {
  const versions = doc.versions.filter((v) => !/-snapshot$/i.test(v));
  if (versions.length === 0) return { reason: 'it has no released versions' };
  const sorted = [...versions].sort((a, b) => compareMavenVersions(b, a));
  if (requested !== '') {
    if (doc.versions.includes(requested)) return { version: requested };
    const stable = sorted.find((v) => !isMavenPreRelease(v)) ?? sorted[0];
    return { reason: `version ${requested} doesn't exist (the newest release is ${stable})` };
  }
  const releases = sorted.filter((v) => !isMavenPreRelease(v));
  const candidates = releases.length > 0 ? releases : sorted;
  const publishedAt = (v: string): number => {
    const t = doc.published[v];
    return t ? Date.parse(t) : Number.NaN;
  };
  return pickWithCooldown(candidates, publishedAt, now, cooldownMs);
}

function earliest(doc: MavenArtifact): Date | undefined {
  const times = Object.values(doc.published).map(Date.parse).filter(Number.isFinite);
  return times.length > 0 ? new Date(Math.min(...times)) : undefined;
}

async function lookup(req: PackageRequest, ctx: LookupContext): Promise<PackageFacts> {
  const cooldownMs = cooldownOf(ctx.policy);
  const resolve = (doc: MavenArtifact) => resolveMavenVersion(doc, req.range, ctx.now, cooldownMs);
  const { group } = splitCoordinate(req.name);

  const load = (repository: MavenArtifact['repository']) =>
    loadWithCache<MavenArtifact>(ctx, {
      key: `maven:artifact:${repository}:${req.name}`,
      fetchDoc: (etag) => fetchArtifact(ctx, repository, req.name, etag),
      stale: (doc) => resolve(doc).version === undefined,
    });
  // Google's index lists groups it serves; some of those (org.jetbrains.kotlin, the Firebase
  // server SDK) also publish to Maven Central, so a miss there falls back to Central.
  // When the index itself has to be fetched, the likely repository is asked at the same time:
  // Google's for groups that are plainly Google's (androidx.*, ...), else Maven Central.
  const knownGroups = cachedGoogleGroups(ctx);
  const likelyGoogle = knownGroups ? knownGroups.has(group) : LIKELY_GOOGLE.test(group);
  const early = likelyGoogle ? { google: load('google') } : { central: load('central') };
  early.google?.catch(() => {}); // awaited below when that repository turns out to be the one
  early.central?.catch(() => {});
  const googleGroup = (knownGroups ?? (await googleGroups(ctx))).has(group);
  let loaded = googleGroup ? await (early.google ?? load('google')) : undefined;
  if (!loaded?.doc) loaded = await (early.central ?? load('central'));
  const doc = loaded.doc;
  const google = doc?.repository === 'google';

  const facts: PackageFacts = {
    ecosystem: 'maven',
    name: req.name,
    registry: google ? GOOGLE_MAVEN : MAVEN_CENTRAL,
    registryName: google ? "Google's Maven repository" : googleGroup && !doc ? "Google's Maven repository or Maven Central" : 'Maven Central',
    exists: doc !== null,
    // Maven repositories publish no download counts.
    weeklyDownloads: null,
    installScripts: {},
    fromCache: loaded.fromCache,
  };
  if (doc === null) return facts;
  if (google) facts.firstParty = "it comes from Google's Maven repository, where only Google publishes";
  facts.createdAt = earliest(doc);
  const res = resolve(doc);
  if (res.version === undefined) {
    facts.unresolvable = res.reason;
    return facts;
  }
  facts.version = res.version;
  const published = doc.published[res.version];
  if (published) facts.versionPublishedAt = new Date(published);
  if (res.skippedNewer) facts.skippedNewer = res.skippedNewer;
  return facts;
}

// --- what "add" prints ---------------------------------------------------------------------

/** "guava" for a version catalog alias; dots become dashes. */
const catalogAlias = (artifact: string) => artifact.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function option(passthrough: string[], flag: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < passthrough.length; i++) {
    const arg = passthrough[i]!;
    if (arg === flag) value = passthrough[++i];
    else if (arg.startsWith(`${flag}=`)) value = arg.slice(flag.length + 1);
    else throw new UsageError(`${arg} is not an option of pkgsniff ${flag === '--scope' ? 'maven' : 'gradle'} add.`);
  }
  return value;
}

const MAVEN_SCOPES = new Set(['compile', 'provided', 'runtime', 'test', 'system', 'import']);

function pomSnippet(items: InstallItem[], scope: string | undefined): string {
  if (scope !== undefined && !MAVEN_SCOPES.has(scope)) {
    throw new UsageError(`"${scope}" is not a valid Maven scope. Use one of: ${[...MAVEN_SCOPES].join(', ')}.`);
  }
  const blocks = items.map(({ spec }) => {
    const [group, artifact, version] = spec.split(':') as [string, string, string];
    return [
      '<dependency>',
      `  <groupId>${group}</groupId>`,
      `  <artifactId>${artifact}</artifactId>`,
      `  <version>${version}</version>`,
      ...(scope ? [`  <scope>${scope}</scope>`] : []),
      '</dependency>',
    ].join('\n');
  });
  return `Add to <dependencies> in pom.xml:\n\n${blocks.join('\n')}`;
}

function gradleSnippet(items: InstallItem[], configuration: string, cwd: string): string {
  const kotlin = existsSync(path.join(cwd, 'build.gradle.kts')) || !existsSync(path.join(cwd, 'build.gradle'));
  const catalog = ['gradle/libs.versions.toml', '../gradle/libs.versions.toml'].find((f) => existsSync(path.join(cwd, f)));
  if (catalog) {
    const entries = items.map(({ spec }) => {
      const [group, artifact, version] = spec.split(':') as [string, string, string];
      return `${catalogAlias(artifact)} = { module = "${group}:${artifact}", version = "${version}" }`;
    });
    const uses = items.map(({ spec }) => {
      const ref = `libs.${catalogAlias(spec.split(':')[1]!).replace(/-/g, '.')}`;
      return kotlin ? `${configuration}(${ref})` : `${configuration} ${ref}`;
    });
    return `Add to [libraries] in ${catalog.replace(/^\.\.\//, '')}:\n\n${entries.join('\n')}\n\nand to dependencies { } in ${
      kotlin ? 'build.gradle.kts' : 'build.gradle'
    }:\n\n${uses.join('\n')}`;
  }
  const lines = items.map(({ spec }) => (kotlin ? `${configuration}("${spec}")` : `${configuration} '${spec}'`));
  return `Add to dependencies { } in ${kotlin ? 'build.gradle.kts' : 'build.gradle'}:\n\n${lines.join('\n')}`;
}

export function createMavenAdapter(cwd: string): EcosystemAdapter {
  return {
    ecosystem: 'maven',
    popularNames: MAVEN_POPULAR,
    parseSpec: parseMavenSpec,
    lookup,
    pinnedSpec(request, facts) {
      if (facts.version === undefined) throw new Error(`No resolved version for ${facts.name}`);
      return `${request.name}:${facts.version}`;
    },
    installCommands(items, _passthrough, client) {
      if (items.length === 0) {
        throw new UsageError(`Name at least one artifact, e.g. "pkgsniff ${client} add com.google.guava:guava".`);
      }
      return []; // Maven and Gradle have no command that adds a dependency: see instructions().
    },
    instructions(items: InstallItem[], passthrough: string[], client: Client): string {
      return client === 'gradle'
        ? gradleSnippet(items, option(passthrough, '--configuration') ?? 'implementation', cwd)
        : pomSnippet(items, option(passthrough, '--scope'));
    },
  };
}
