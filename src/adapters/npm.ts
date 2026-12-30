import { loadSoon, lt, lte, prerelease, rcompare, satisfies, valid, validRange } from '../semver.js';
import { NPM_POPULAR } from '../data/npm-popular.js';
import { UsageError, type EcosystemAdapter, type LookupContext, type PackageFacts, type PackageRequest, type ReleaseFacts } from '../types.js';
import { cooldownOf, fetchCount, fetchDoc, loadWithCache, pickWithCooldown, type Resolution } from './shared.js';

export type { Resolution } from './shared.js';

export const NPM_REGISTRY = 'https://registry.npmjs.org';
const POPULAR_NOTE = 'download count unavailable; on the list of popular npm packages';
const DOWNLOADS_API = 'https://api.npmjs.org/downloads/point/last-week';

/** Scripts npm runs when a package is installed from the registry. */
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'] as const;

// Legacy packages can contain capitals (e.g. JSONStream), so allow them for lookups.
const NAME_RE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const TAG_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const NON_REGISTRY_RE =
  /^(?:git\+|git:|github:|gitlab:|bitbucket:|gist:|https?:|file:|link:|workspace:|\.{1,2}(?:[\\/]|$)|[\\/~]|[a-z]:[\\/])/i;

interface Manifest {
  version?: string;
  description?: string;
  scripts?: Record<string, unknown>;
  gypfile?: boolean;
  deprecated?: unknown;
  _npmUser?: { name?: unknown };
  dist?: { attestations?: unknown; unpackedSize?: unknown };
  dependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  // What slimPackument keeps of the above:
  publisher?: string;
  provenance?: true;
  size?: number;
  deps?: Record<string, string>;
}

/** The registry's full document for one package (only the fields pkgsniff reads). */
export interface Packument {
  name?: string;
  'dist-tags'?: Record<string, string>;
  versions?: Record<string, Manifest>;
  time?: Record<string, unknown>;
}

export function parseNpmSpec(raw: string): PackageRequest {
  const arg = raw.trim();
  const notRegistry = () =>
    new UsageError(
      `"${raw}" is not a registry package (git, URL, tarball or local path). pkgsniff can only verify packages from the registry.`,
    );
  if (NON_REGISTRY_RE.test(arg) || /\.(?:tgz|tar\.gz|tar)$/i.test(arg)) throw notRegistry();

  const at = arg.indexOf('@', arg.startsWith('@') ? 1 : 0);
  const name = at === -1 ? arg : arg.slice(0, at);
  const range = at === -1 ? '' : arg.slice(at + 1).trim();

  if (!name.startsWith('@') && name.includes('/')) throw notRegistry(); // GitHub shorthand: user/repo
  if (range.startsWith('npm:')) {
    throw new UsageError(`Aliases like "${raw}" are not supported yet. Install the real package name instead.`);
  }
  if (name.length > 214 || !NAME_RE.test(name)) {
    throw new UsageError(`"${name}" is not a valid npm package name.`);
  }
  if (range !== '' && validRange(range, { loose: true }) === null && !TAG_RE.test(range)) {
    throw new UsageError(`"${range}" in "${raw}" is not a version, range or tag.`);
  }
  return { raw, name, range: range === '' ? 'latest' : range };
}

/**
 * Picks the version npm would install for `range`, except that versions published
 * within the cooldown window are skipped when an older matching version exists.
 */
export function resolveNpmVersion(doc: Packument, range: string, now: Date, cooldownMs: number): Resolution {
  const versions = doc.versions ?? {};
  const all = Object.keys(versions).filter((v) => valid(v) !== null);
  if (all.length === 0) {
    return {
      reason: doc.time?.unpublished ? 'every version was unpublished' : 'it has no published versions',
    };
  }
  const tags = doc['dist-tags'] ?? {};
  const publishedAt = (v: string): number => {
    const t = doc.time?.[v];
    return typeof t === 'string' ? Date.parse(t) : Number.NaN;
  };

  // Best first; candidates[0] is what npm itself would pick.
  let candidates: string[];
  if (validRange(range, { loose: true }) === null) {
    // Own keys only: a tag named "constructor", or one pointing at "toString", isn't a real tag or version.
    const target = Object.hasOwn(tags, range) ? tags[range] : undefined;
    if (target === undefined || !all.includes(target)) return { reason: `there is no "${range}" tag` };
    const older =
      prerelease(target) === null
        ? all.filter((v) => prerelease(v) === null && lt(v, target)).sort(rcompare)
        : [];
    candidates = [target, ...older];
  } else {
    let matching = all.filter((v) => satisfies(v, range, { loose: true })).sort(rcompare);
    if (matching.length === 0) return { reason: `no version matches "${range}"` };
    // Like npm: when the latest tag satisfies the range, don't go above it.
    const latest = tags.latest;
    if (latest !== undefined && matching.includes(latest)) matching = matching.filter((v) => lte(v, latest));
    candidates = matching;
  }
  return pickWithCooldown(candidates, publishedAt, now, cooldownMs);
}

function installScriptsOf(manifest: Manifest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of INSTALL_SCRIPTS) {
    const script = manifest.scripts?.[key];
    if (typeof script === 'string' && script.trim() !== '') out[key] = script;
  }
  // npm runs node-gyp for packages with a binding.gyp even when no script is declared.
  if (manifest.gypfile === true && out.install === undefined && out.preinstall === undefined) {
    out.install = 'node-gyp rebuild (implicit: package ships a binding.gyp)';
  }
  return out;
}

function toDate(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Dependencies npm installs with the package: regular, optional and (npm 7+) peer ones. */
function dependenciesOf(manifest: Manifest): Record<string, string> | undefined {
  const out: Record<string, string> = Object.create(null); // names come from the registry: "__proto__" stays a key
  for (const group of [manifest.peerDependencies, manifest.optionalDependencies, manifest.dependencies]) {
    for (const [name, req] of Object.entries(group ?? {})) if (typeof req === 'string') out[name] = req;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Keeps only what the checks read: tags, publish times, install scripts, deprecation, the
 * security-placeholder marker, and for the takeover checks the publisher, provenance, size
 * and dependencies of each version. typescript's 16 MB document shrinks to a few hundred KB,
 * which is what makes caching it cheap.
 */
export function slimPackument(doc: Packument): Packument {
  // Keys come from the registry; with no prototype, "__proto__" or "constructor" is just a key.
  const versions: Record<string, Manifest> = Object.create(null);
  for (const [version, manifest] of Object.entries(doc.versions ?? {})) {
    const slim: Manifest = {};
    const scripts = installScriptsOf({ scripts: manifest.scripts });
    if (Object.keys(scripts).length > 0) slim.scripts = scripts;
    if (manifest.gypfile === true) slim.gypfile = true;
    if (typeof manifest.deprecated === 'string' && manifest.deprecated !== '') slim.deprecated = manifest.deprecated;
    if (/security holding package/i.test(manifest.description ?? '')) slim.description = 'security holding package';
    if (typeof manifest._npmUser?.name === 'string') slim.publisher = manifest._npmUser.name;
    // Attestations count only when they hold something real: an empty object is not signed provenance.
    const att = manifest.dist?.attestations as { url?: unknown; provenance?: unknown } | undefined;
    const realAttestation =
      typeof att === 'object' &&
      att !== null &&
      !Array.isArray(att) &&
      ((typeof att.provenance === 'object' && att.provenance !== null) || (typeof att.url === 'string' && att.url !== ''));
    if (realAttestation) slim.provenance = true;
    if (typeof manifest.dist?.unpackedSize === 'number') slim.size = manifest.dist.unpackedSize;
    const deps = dependenciesOf(manifest);
    if (deps) slim.deps = deps;
    versions[version] = slim;
  }
  const time: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(doc.time ?? {})) {
    if (key === 'created' || key === 'unpublished' || key in versions) time[key] = value;
  }
  return { name: doc.name, 'dist-tags': doc['dist-tags'] ?? {}, versions, time };
}

/**
 * What the takeover checks compare: the release being installed, the one before it in version
 * order (a stable release is compared with the stable one before it), the latest release
 * published before it, and whether its publisher published the package before.
 */
export function releaseHistory(doc: Packument, version: string): Pick<PackageFacts, 'release' | 'previous' | 'lastReleaseBefore' | 'releaseCount' | 'publisherKnown'> {
  const versions = doc.versions ?? {};
  const all = Object.keys(versions).filter((v) => valid(v) !== null);
  const timeOf = (v: string): Date | undefined => toDate(doc.time?.[v]);
  const describe = (v: string): ReleaseFacts => {
    const m = versions[v] ?? {};
    const r: ReleaseFacts = { version: v, provenance: m.provenance === true, installScripts: installScriptsOf(m) };
    const at = timeOf(v);
    if (at) r.publishedAt = at;
    if (m.publisher) r.publisher = m.publisher;
    if (m.size !== undefined) r.size = m.size;
    r.dependencies = m.deps ?? {};
    return r;
  };
  const stable = prerelease(version) === null;
  const before = all.filter((v) => lt(v, version) && (!stable || prerelease(v) === null)).sort(rcompare);
  const out: ReturnType<typeof releaseHistory> = { release: describe(version), releaseCount: all.length };
  if (before[0] !== undefined) out.previous = describe(before[0]);

  const at = timeOf(version)?.getTime();
  if (at !== undefined) {
    let last: number | undefined;
    let known = false;
    const publisher = versions[version]?.publisher;
    for (const v of all) {
      const t = timeOf(v)?.getTime();
      if (t === undefined || t >= at || v === version) continue;
      if (last === undefined || t > last) last = t;
      if (publisher !== undefined && versions[v]?.publisher === publisher) known = true;
    }
    if (last !== undefined) out.lastReleaseBefore = new Date(last);
    if (publisher !== undefined) out.publisherKnown = known;
  }
  return out;
}

async function lookup(req: PackageRequest, ctx: LookupContext): Promise<PackageFacts> {
  const registry = (ctx.registry ?? NPM_REGISTRY).replace(/\/+$/, '');
  const cooldownMs = cooldownOf(ctx.policy);
  const resolve = (doc: Packument) => resolveNpmVersion(doc, req.range, ctx.now, cooldownMs);
  loadSoon(); // needed to pick the version; loads while the registry answers

  const loaded = await loadWithCache<Packument>(ctx, {
    key: `npm:packument:${registry}:${req.name}`,
    fetchDoc: (etag) =>
      fetchDoc(ctx, `${registry}/${req.name.replace('/', '%2F')}`, { name: req.name, accept: 'application/json', etag }, (raw) =>
        slimPackument(raw as Packument),
      ),
    stale: (doc) => resolve(doc).version === undefined,
    // The downloads API only knows the public registry.
    downloads:
      registry === NPM_REGISTRY
        ? {
            key: `npm:downloads:${req.name}`,
            fetch: (cancel) =>
              fetchCount(ctx, `${DOWNLOADS_API}/${req.name}`, cancel, (body) => (body as { downloads?: unknown }).downloads),
          }
        : undefined,
  });

  const facts: PackageFacts = {
    ecosystem: 'npm',
    name: req.name,
    registry,
    exists: loaded.doc !== null,
    weeklyDownloads: loaded.weeklyDownloads,
    installScripts: {},
    fromCache: loaded.fromCache,
  };
  const doc = loaded.doc;
  if (doc === null) return facts;
  // The downloads API rate-limits bursts; a well-known name shouldn't look obscure when it does.
  if (registry === NPM_REGISTRY && facts.weeklyDownloads === null && NPM_POPULAR.has(req.name)) facts.knownPopular = POPULAR_NOTE;

  facts.createdAt = toDate(doc.time?.created);
  const res = resolve(doc);
  if (res.version === undefined) {
    facts.unresolvable = res.reason;
    return facts;
  }
  const manifest = doc.versions?.[res.version] ?? {};
  facts.version = res.version;
  facts.versionPublishedAt = toDate(doc.time?.[res.version]);
  if (res.skippedNewer) facts.skippedNewer = res.skippedNewer;
  facts.installScripts = installScriptsOf(manifest);
  if (typeof manifest.deprecated === 'string' && manifest.deprecated !== '') facts.deprecated = manifest.deprecated;
  facts.removedForSecurity =
    res.version === '0.0.1-security' || /security holding package/i.test(manifest.description ?? '');
  Object.assign(facts, releaseHistory(doc, res.version));
  return facts;
}

/** A dependency as package.json lists it; undefined for git, URL and local ones. Aliases check the real package. */
export function npmDependencyRequest(name: string, requirement: string): PackageRequest | undefined {
  const req = requirement.trim();
  try {
    if (req.startsWith('npm:')) return parseNpmSpec(req.slice(4));
    return parseNpmSpec(req === '' || req === '*' ? name : `${name}@${req}`);
  } catch {
    return undefined;
  }
}

export const npmAdapter: EcosystemAdapter = {
  ecosystem: 'npm',
  popularNames: NPM_POPULAR,
  parseSpec: parseNpmSpec,
  lookup,
  extendedNames: async () => (await import('../data/npm-extended.js')).npmExtended(),
  dependencyRequest: npmDependencyRequest,
  pinnedSpec(request, facts) {
    if (facts.version === undefined) throw new Error(`No resolved version for ${facts.name}`);
    return `${request.name}@${facts.version}`;
  },
  installCommands(items, passthroughArgs, client) {
    // npm adds packages with "install"; pnpm, yarn and bun use "add".
    const verb = items.length === 0 || client === 'npm' ? 'install' : 'add';
    return [{ command: client, args: [verb, ...passthroughArgs, ...items.map((i) => i.spec)] }];
  },
};
