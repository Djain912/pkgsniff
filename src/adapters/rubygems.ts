// rubygems.org: gem install and bundle add.
//
// One request lists every version still up (yanked ones are left out) with its publish time,
// which gives the gem's age, the cooldown and the release history. A second reads the file
// list of the version picked: a native extension (extconf.rb and the like) is compiled at
// install time, and a rubygems_plugin.rb runs on every later gem command.

import { rubygemsExtended } from '../data/rubygems-extended.js';
import { RegistryError, UsageError, type EcosystemAdapter, type LookupContext, type PackageFacts, type PackageRequest, type ReleaseFacts } from '../types.js';
import { cooldownOf, errorText, fetchDoc, loadWithCache, pickWithCooldown, request, type Resolution } from './shared.js';

export const RUBYGEMS = 'https://rubygems.org';
/** rubygems.org written as a gem source, the one pkgsniff checks. */
export const RUBYGEMS_URL = /^https:\/\/(?:www\.)?rubygems\.org\/?$/i;
const WEEK = 7 * 86_400_000;

/** Popular gems in lower case, as lookalikes are compared (rubygems.org registers names case-insensitively). */
let extended: ReadonlySet<string> | undefined;
let popular: ReadonlySet<string> | undefined;
const gemsExtended = (): ReadonlySet<string> => (extended ??= new Set([...rubygemsExtended()].map((n) => n.toLowerCase())));
/** The 500 most downloaded, for the strict lookalike match; the 3,000 are for the looser one. */
const gemsPopular = (): ReadonlySet<string> => (popular ??= new Set([...gemsExtended()].slice(0, 500)));
let spellings: Map<string, string> | undefined;
/** A popular gem's name as published ("redcloth" -> "RedCloth"): rubygems.org looks names up case by case. */
export const gemSpelling = (name: string): string | undefined =>
  (spellings ??= new Map([...rubygemsExtended()].map((n) => [n.toLowerCase(), n]))).get(name.toLowerCase());

// --- names, versions and requirements, as RubyGems reads them ------------------------------------

/** rubygems.org's own rule, loosened: names it rejects today still exist from long ago. */
const NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const VERSION = '\\d+(?:\\.[0-9A-Za-z]+)*(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
const REQUIREMENT = new RegExp(`^(=|!=|>=|<=|>|<|~>)?\\s*(${VERSION})$`);
const parts = (range: string): string[] => range.split(/\s*[,&]\s*/).filter(Boolean);

/** "rails", or "rails:8.1.4" / "rails:~> 8.1" as gem install takes it. Several requirements are joined with ", ". */
export function parseGemSpec(raw: string): PackageRequest {
  const arg = raw.trim();
  if (/:\/\/|^git@|\.gem$/i.test(arg)) throw new UsageError(`"${raw}" is not a gem on rubygems.org. pkgsniff can only check gems from rubygems.org.`);
  const at = arg.indexOf(':');
  const name = at === -1 ? arg : arg.slice(0, at);
  const range = at === -1 ? '' : arg.slice(at + 1).trim();
  if (!NAME.test(name)) {
    throw new UsageError(name.includes('@') ? `"${raw}": put the version after a colon, e.g. rails:8.1.4.` : `"${raw}" is not a valid gem name.`);
  }
  if (at !== -1 && (range === '' || !parts(range).every((p) => REQUIREMENT.test(p)))) {
    throw new UsageError(`"${range}" in "${raw}" is not a version requirement RubyGems reads, such as 8.1.4 or "~> 8.1".`);
  }
  return { raw, name, range };
}

type Segment = number | string;
/** Gem::Version's segments: "1.0.0-rc1" is 1.0.0.pre.rc1, letters and numbers apart. */
const segments = (v: string): Segment[] => (v.replace(/-/g, '.pre.').match(/[0-9]+|[a-z]+/gi) ?? []).map((s) => (/^\d/.test(s) ? Number(s) : s));

/** Trailing zeros don't count, in the release and in the pre-release part: 1.0 == 1.0.0. */
function canonical(v: string): Segment[] {
  const all = segments(v);
  const p = all.findIndex((s) => typeof s === 'string');
  const trim = (a: Segment[]) => {
    while (a.length > 0 && a[a.length - 1] === 0) a.pop();
    return a;
  };
  return p === -1 ? trim(all) : [...trim(all.slice(0, p)), ...trim(all.slice(p))];
}

/** Gem::Version#<=>: segment by segment, a letter segment before a number (1.0.rc1 < 1.0). */
export function compareGemVersions(a: string, b: string): number {
  const x = canonical(a);
  const y = canonical(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const l = x[i] ?? 0;
    const r = y[i] ?? 0;
    if (l === r) continue;
    if (typeof l !== typeof r) return typeof l === 'string' ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

export const isGemPrerelease = (v: string): boolean => /[a-zA-Z]/.test(v);

/** The release part: 1.2.0.rc1 -> 1.2.0. */
const releaseOf = (v: string): string => {
  const s = segments(v);
  const p = s.findIndex((x) => typeof x === 'string');
  return (p === -1 ? s : s.slice(0, p)).join('.');
};

/** "~> 1.2.3" allows up to 1.3: the last segment given is dropped and the one before raised. */
function bump(v: string): string {
  const s = releaseOf(v).split('.').map(Number);
  if (s.length > 1) s.pop();
  s[s.length - 1]! += 1;
  return s.join('.');
}

/** Gem::Requirement#satisfied_by? for one or more requirements (all must hold). */
export function satisfiesGem(version: string, range: string): boolean {
  return parts(range).every((p) => {
    const m = REQUIREMENT.exec(p);
    if (!m) return false;
    const c = compareGemVersions(version, m[2]!);
    switch (m[1] ?? '=') {
      case '=':
        return c === 0;
      case '!=':
        return c !== 0;
      case '>':
        return c > 0;
      case '<':
        return c < 0;
      case '>=':
        return c >= 0;
      case '<=':
        return c <= 0;
      default:
        return c >= 0 && compareGemVersions(releaseOf(version), bump(m[2]!)) < 0;
    }
  });
}

// --- the registry ----------------------------------------------------------------------------------

/** What pkgsniff keeps about a gem: each version once (platform builds share it), newest first. */
export interface GemDoc {
  /** ruby: the Ruby versions the plain "ruby" build supports (">= 3.2"), as its gemspec says. */
  versions: Array<{ number: string; createdAt: string; ruby?: string }>;
  /** All-time downloads; rubygems.org has no weekly figure. */
  downloads: number;
}

export function slimVersions(raw: unknown): GemDoc {
  if (!Array.isArray(raw)) throw new Error('not a version list');
  const first = new Map<string, string>();
  const ruby = new Map<string, string>();
  let downloads = 0;
  for (const row of raw as Array<Record<string, unknown>>) {
    const { number, created_at: at, downloads_count: count, ruby_version: needs, platform } = row;
    if (typeof number !== 'string' || typeof at !== 'string') throw new Error('unreadable version');
    if (typeof count === 'number') downloads += count;
    const known = first.get(number);
    if (known === undefined || at < known) first.set(number, at);
    // The plain build's requirement counts: it compiles on any Ruby that meets it.
    if (typeof needs === 'string' && (platform === 'ruby' || !ruby.has(number))) ruby.set(number, needs);
  }
  const versions = [...first]
    .map(([number, createdAt]) => (ruby.has(number) ? { number, createdAt, ruby: ruby.get(number)! } : { number, createdAt }))
    .sort((a, b) => compareGemVersions(b.number, a.number));
  return { versions, downloads };
}

/**
 * The version gem install or Bundler would pick: the one named, or the newest that meets the
 * requirement (pre-releases only when the requirement names one) and supports this Ruby, with the
 * version cooldown. A version named exactly is taken as it is, whatever Ruby it needs.
 */
export function resolveGemVersion(doc: GemDoc, range: string, now: Date, cooldownMs: number, ruby?: string): Resolution {
  if (doc.versions.length === 0) return { reason: 'it has no versions' };
  const newest = (doc.versions.find((v) => !isGemPrerelease(v.number)) ?? doc.versions[0]!).number;
  const p = parts(range);
  const exact = p.length === 1 ? /^=?\s*([^<>=!~\s].*)$/.exec(p[0]!)?.[1] : undefined;
  if (exact !== undefined) {
    const hit = doc.versions.find((v) => compareGemVersions(v.number, exact) === 0);
    return hit ? { version: hit.number } : { reason: `version ${exact} doesn't exist or was yanked (the newest is ${newest})` };
  }
  const pre = isGemPrerelease(range);
  const matching = doc.versions.filter((v) => (pre || !isGemPrerelease(v.number)) && (range === '' || satisfiesGem(v.number, range)));
  if (matching.length === 0) {
    return { reason: range === '' ? `it has only pre-releases (the newest is ${newest}); ask for one by version` : `no version matches "${range}" (the newest is ${newest})` };
  }
  // An unreadable Ruby requirement doesn't rule a version out.
  const fits = (needs: string | undefined) => ruby === undefined || needs === undefined || !parts(needs).every((p) => REQUIREMENT.test(p)) || satisfiesGem(ruby, needs);
  const candidates = matching.filter((v) => fits(v.ruby)).map((v) => v.number);
  if (candidates.length === 0) {
    const top = matching[0]!;
    return { reason: `no version${range === '' ? '' : ` matching "${range}"`} supports Ruby ${ruby} (${top.number} needs Ruby ${top.ruby})` };
  }
  const published = new Map(doc.versions.map((v) => [v.number, Date.parse(v.createdAt)]));
  return pickWithCooldown(candidates, (v) => published.get(v) ?? Number.NaN, now, cooldownMs);
}

/** What the takeover checks compare: the release before in version order, and the last one published before it. */
export function gemHistory(doc: GemDoc, version: string): Pick<PackageFacts, 'release' | 'previous' | 'lastReleaseBefore' | 'releaseCount'> {
  const describe = (number: string): ReleaseFacts => {
    const at = doc.versions.find((v) => v.number === number)?.createdAt;
    return at ? { version: number, publishedAt: new Date(at) } : { version: number };
  };
  const out: ReturnType<typeof gemHistory> = { release: describe(version), releaseCount: doc.versions.length };
  const before = doc.versions.find((v) => compareGemVersions(v.number, version) < 0 && !isGemPrerelease(v.number));
  if (before) out.previous = describe(before.number);
  const at = out.release!.publishedAt?.getTime();
  if (at !== undefined) {
    const earlier = doc.versions.map((v) => Date.parse(v.createdAt)).filter((t) => t < at);
    if (earlier.length > 0) out.lastReleaseBefore = new Date(Math.max(...earlier));
  }
  return out;
}

/**
 * Files RubyGems builds an extension from, wherever the gemspec puts them (grpc's is in src/ruby/ext/).
 * The file list says what a gem ships, not what its gemspec declares, so this errs towards "runs code";
 * a Rakefile counts only below a folder, as almost every gem has one at the top.
 */
const EXTENSION = /(?:^|\/)(?:[^/]*extconf[^/]*\.rb|mkrf_conf[^/]*\.rb|configure|cmakelists\.txt|cargo\.toml)$|^.+\/rakefile$/i;
/** RubyGems loads rubygems_plugin(.rb, .so...) from any require path on every gem command. */
const PLUGIN = /(?:^|\/)rubygems_plugin(?:\.[a-z]+)?$/i;
const NO_FILE_LIST = 'possibly a native extension';

/**
 * The code a version runs at install time, from the file list of its plain "ruby" build, the one
 * that compiles; precompiled platform builds (nokogiri for x86_64-linux) skip the compile. A gem with
 * only platform builds has no plain one, and then any build's list is read. rubygems.org has no list
 * for some versions, old and new: that counts as install code, since nothing says there is none.
 */
async function installCode(ctx: LookupContext, name: string, version: string): Promise<Record<string, string>> {
  const key = `rubygems:files:${name}@${version}`;
  const hit = ctx.cache?.get<Record<string, string>>(key);
  if (hit) return hit.value; // a version's files never change
  const url = `${RUBYGEMS}/api/v2/rubygems/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}/contents.json`;
  let files: string[] | undefined;
  try {
    let res = await request(ctx, `${url}?platform=ruby`);
    if (res.status === 404 && /could not be found/i.test(await res.text())) res = await request(ctx, url);
    if (res.status !== 404) {
      if (!res.ok) throw new RegistryError(`rubygems.org answered HTTP ${res.status} for the files of ${name} ${version}`);
      const body: unknown = await res.json();
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new RegistryError(`rubygems.org gave an unreadable file list for ${name} ${version}`);
      }
      files = Object.keys(body);
    }
  } catch (err) {
    if (err instanceof RegistryError) throw err;
    throw new RegistryError(`Could not get the files of ${name} ${version} from rubygems.org: ${errorText(err)}`);
  }
  const code: Record<string, string> = {};
  if (files === undefined) code[NO_FILE_LIST] = 'rubygems.org has no file list for this version';
  const extension = files?.find((f) => EXTENSION.test(f));
  if (extension) code['native extension'] = extension;
  const plugin = files?.find((f) => PLUGIN.test(f));
  if (plugin) code['RubyGems plugin, run by every gem command'] = plugin;
  ctx.cache?.set(key, code, ctx.now);
  return code;
}

/** Runtime dependencies of a version (development ones aren't installed); published versions never change, so cached for good. */
async function dependenciesOf(facts: PackageFacts, version: string, ctx: LookupContext): Promise<Record<string, string> | undefined> {
  const key = `rubygems:deps:${facts.name}@${version}`;
  const hit = ctx.cache?.get<Record<string, string>>(key);
  if (hit) return hit.value;
  const read = (raw: unknown): Record<string, string> => {
    const runtime = (raw as { dependencies?: { runtime?: unknown } }).dependencies?.runtime;
    if (!Array.isArray(runtime)) throw new Error('no dependency list');
    const out: Record<string, string> = {};
    for (const d of runtime as Array<{ name?: unknown; requirements?: unknown }>) {
      if (typeof d.name === 'string') out[d.name] = typeof d.requirements === 'string' ? d.requirements : '';
    }
    return out;
  };
  try {
    const url = `${RUBYGEMS}/api/v2/rubygems/${encodeURIComponent(facts.name)}/versions/${encodeURIComponent(version)}.json`;
    const result = await fetchDoc(ctx, url, { name: `${facts.name} ${version}`, accept: 'application/json' }, read);
    if (result.status !== 'found') return undefined;
    ctx.cache?.set(key, result.doc, ctx.now);
    return result.doc;
  } catch {
    return undefined; // as for PyPI: unknown dependencies leave the dependency checks out, the gem itself is still checked
  }
}

/** A dependency as a gemspec lists it ("~> 1.4", ">= 2, < 4"). Every one comes from rubygems.org: an unreadable requirement checks the name. */
export function gemDependencyRequest(name: string, requirement: string): PackageRequest | undefined {
  for (const spec of [`${name}:${requirement.trim()}`, name]) {
    try {
      return parseGemSpec(/^(?:>=\s*0(?:\.0)*)?$/.test(requirement.trim()) ? name : spec);
    } catch {
      // try the next form
    }
  }
  return undefined;
}

/** rubyVersion: the Ruby gem and Bundler run under, which rules out versions that need a newer one. */
export interface RubygemsEnv {
  rubyVersion?: (ctx: LookupContext) => Promise<string | undefined>;
}

async function lookup(req: PackageRequest, ctx: LookupContext, env: RubygemsEnv): Promise<PackageFacts> {
  const cooldownMs = cooldownOf(ctx.policy);
  const ruby = await env.rubyVersion?.(ctx);
  const resolve = (doc: GemDoc) => resolveGemVersion(doc, req.range, ctx.now, cooldownMs, ruby);
  // Names are looked up exactly as written: rubygems.org has "RedCloth", and "redcloth" is a 404.
  const loaded = await loadWithCache<GemDoc>(ctx, {
    key: `rubygems:versions:${req.name}`,
    fetchDoc: (etag) =>
      fetchDoc(ctx, `${RUBYGEMS}/api/v1/versions/${encodeURIComponent(req.name)}.json`, { name: req.name, accept: 'application/json', etag }, slimVersions),
    stale: (doc) => resolve(doc).version === undefined,
  });
  const doc = loaded.doc;
  const facts: PackageFacts = {
    ecosystem: 'rubygems',
    name: req.name,
    registry: RUBYGEMS,
    exists: doc !== null && doc.versions.length > 0,
    weeklyDownloads: null,
    installScripts: {},
    fromCache: loaded.fromCache,
  };
  if (doc === null || doc.versions.length === 0) return facts;
  const first = Math.min(...doc.versions.map((v) => Date.parse(v.createdAt)));
  facts.createdAt = new Date(first);
  // shortcut: rubygems.org publishes only all-time totals, so this is the average week since the first release;
  // a gem that was popular years ago and isn't now still looks used.
  facts.weeklyDownloads = Math.round(doc.downloads / Math.max(1, (ctx.now.getTime() - first) / WEEK));
  const res = resolve(doc);
  if (res.version === undefined) {
    facts.unresolvable = res.reason;
    return facts;
  }
  facts.version = res.version;
  const at = doc.versions.find((v) => v.number === res.version)?.createdAt;
  if (at) facts.versionPublishedAt = new Date(at);
  if (res.skippedNewer) facts.skippedNewer = res.skippedNewer;
  facts.installScripts = await installCode(ctx, req.name, res.version);
  Object.assign(facts, gemHistory(doc, res.version));
  // For the takeover check: did the release before run code too? Asked only when this one surely does.
  const known = Object.keys(facts.installScripts).some((k) => k !== NO_FILE_LIST);
  if (facts.previous && known && ctx.policy.checks.has('new-install-script')) {
    facts.previous.installScripts = await installCode(ctx, req.name, facts.previous.version);
  }
  return facts;
}

export function createRubygemsAdapter(env: RubygemsEnv = {}): EcosystemAdapter {
  return {
    ecosystem: 'rubygems',
    get popularNames() {
      return gemsPopular();
    },
    extendedNames: async () => gemsExtended(),
    parseSpec: parseGemSpec,
    lookup: (req, ctx) => lookup(req, ctx, env),
    dependenciesOf,
    dependencyRequest: gemDependencyRequest,
    pinnedSpec(request, facts) {
      if (facts.version === undefined) throw new Error(`No resolved version for ${facts.name}`);
      return `${request.name}:${facts.version}`;
    },
    installCommands(items, passthrough, client) {
      if (items.length === 0) {
        throw new UsageError(
          client === 'bundle'
            ? 'Name at least one gem, e.g. "pkgsniff bundle add rails". To install what the Gemfile lists, run bundle install.'
            : 'Name the gem to install, e.g. "pkgsniff gem install rake".',
        );
      }
      if (client === 'gem') {
        // Words after "--" are build options (gem install pg -- --with-pg-config=...); the gems go before.
        // --remote: never a .gem file lying in this folder in place of the one checked.
        const cut = passthrough.indexOf('--');
        const [own, build] = cut === -1 ? [passthrough, []] : [passthrough.slice(0, cut), passthrough.slice(cut)];
        return [{ command: 'gem', args: ['install', ...own, '--remote', ...items.map((i) => i.spec), ...build] }];
      }
      // bundle add takes one --version for all the gems it names, so each gets its own; one install at the end.
      return items.map((item, k) => {
        const at = item.spec.indexOf(':');
        const version = at === -1 ? [] : ['--version', item.spec.slice(at + 1)]; // a private gem is added as named
        const skip = k < items.length - 1 && !passthrough.includes('--skip-install') ? ['--skip-install'] : [];
        return { command: 'bundle', args: ['add', at === -1 ? item.spec : item.spec.slice(0, at), ...version, ...skip, ...passthrough] };
      });
    },
  };
}
