// Go modules, from the module proxy: go get, go install and go run.
//
// The proxy lists a module's tagged versions, and its "latest" is the go command's own pick (retracted
// versions and +incompatible ones left out as Go does). Each version's go.mod says which versions the
// author retracted and whether the module is deprecated. Go runs no code of a module when it downloads
// or builds it (cgo compiles C, with an allowlist of flags), so there are no install scripts.
//
// proxy.golang.org is asked whatever GOPROXY says: the checksum database makes every proxy serve the
// same code for a public module version. Version times are commit times, which the author sets; a
// module on GitHub takes its age from the repository, which can't be backdated.

import semver from 'semver';
import { GO_POPULAR } from '../data/go-popular.js';
import { repoCreatedAt } from '../repos.js';
import { goModuleBase, SHARED_GO_HOSTS } from '../similarity.js';
import { RegistryError, UsageError, type EcosystemAdapter, type LookupContext, type PackageFacts, type PackageRequest } from '../types.js';
import { cooldownOf, errorText, hostOf, loadWithCache, pickWithCooldown, request } from './shared.js';

export const GO_PROXY = 'https://proxy.golang.org';
const POPULAR_NOTE = 'the module proxy publishes no download counts; on the list of widely used Go modules';

// --- module paths and version queries, as the go command reads them -----------------------------

const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const ELEMENT = /^[A-Za-z0-9_~+-][A-Za-z0-9_.~+-]*$/;
/** A version number part: no leading zeros, which semver (and Go) reject. */
const N = '(?:0|[1-9]\\d*)';
const SEMVER = `v${N}\\.${N}\\.${N}(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?`;
const EXACT = new RegExp(`^${SEMVER}$`);
/** v1, v1.2: the newest version starting with it. */
const PREFIX = new RegExp(`^v${N}(?:\\.${N})?$`);
/** <v1.2.3, >=v1.2: the newest version below, or the oldest above. */
const COMPARE = new RegExp(`^([<>]=?)(v${N}(?:\\.${N}){0,2}(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?)$`);
/** A branch, tag or commit; the proxy resolves it. */
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** "github.com/google/uuid", or with a version query: @v1.6.0, @latest, @v1, @<v2, a branch or a commit. */
export function parseGoSpec(raw: string): PackageRequest {
  const arg = raw.trim();
  const at = arg.indexOf('@');
  const path = at === -1 ? arg : arg.slice(0, at);
  const query = at === -1 ? '' : arg.slice(at + 1);
  if (/:\/\/|^git@/i.test(arg)) throw new UsageError(`"${raw}" is a URL. Name the module by its path, e.g. github.com/google/uuid.`);
  const parts = path.split('/');
  if (!HOST.test(parts[0]!) || !parts.every((p) => ELEMENT.test(p))) {
    throw new UsageError(
      `"${raw}" is not a module path, such as github.com/google/uuid. The standard library and this module's own packages need no check.`,
    );
  }
  if (query === 'none') throw new UsageError(`"${raw}" removes a module, which installs nothing: run go get directly.`);
  if (query === 'patch') throw new UsageError(`@patch depends on the version go.mod has now; name the version instead, e.g. ${path}@v1.2.3.`);
  if (at !== -1 && !COMPARE.test(query) && !REVISION.test(query)) {
    throw new UsageError(`"${query}" in "${raw}" is not a version Go reads, such as v1.6.0, latest, v1 or a commit.`);
  }
  return { raw, name: path, range: query === 'latest' || query === 'upgrade' ? '' : query };
}

/** The proxy's spelling of a path or version: capitals as "!" and the letter (github.com/!burnt!sushi/toml). */
const escape = (s: string): string => s.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
const isPre = (v: string): boolean => semver.prerelease(v) !== null;
const releasesFirst = (list: string[]): string[] => {
  const releases = list.filter((v) => !isPre(v));
  return releases.length > 0 ? releases : list;
};
/** v1.2 as semver reads it: 1.2.0. */
const full = (v: string): string => {
  const [, core = '', rest = ''] = /^v([\d.]+)(.*)$/.exec(v) ?? [];
  const nums = core.split('.');
  while (nums.length < 3) nums.push('0');
  return nums.join('.') + rest;
};
/** a < b, false when either isn't a version (a go.mod can say anything). */
const lt = (a: string, b: string): boolean => semver.valid(a) !== null && semver.valid(b) !== null && semver.lt(a, b);

/** The modules a package path can belong to, longest first: golang.org/x/tools/cmd/stringer, golang.org/x/tools, ... */
export function modulePrefixes(path: string): string[] {
  const parts = path.split('/');
  const shortest = Math.min(parts.length, SHARED_GO_HOSTS.has(parts[0]!) ? 3 : 2);
  const out: string[] = [];
  for (let n = parts.length; n >= shortest; n--) out.push(parts.slice(0, n).join('/'));
  return out;
}

// --- the proxy -------------------------------------------------------------------------------------

/** What pkgsniff keeps about a module: its tagged versions, newest first, and the version Go calls latest. */
export interface GoDoc {
  versions: string[];
  latest?: { version: string; time: string };
}

interface Retraction {
  low: string;
  high: string;
  rationale: string;
}
/** What a version's go.mod says about the module: the versions retracted, and why it is deprecated. */
interface GoMod {
  retract: Retraction[];
  deprecated?: string;
}

/** The directives of a go.mod file with their trailing comments; blocks ("require ( ... )") are flattened. */
const GO_ESCAPES: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
/** A go.mod word as Go reads it: "github.com/x/\x62olt" is github.com/x/bolt. */
const unquoteGo = (word: string): string =>
  /^".*"$/.test(word)
    ? word.slice(1, -1).replace(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[0-7]{3}|.)/g, (_, e: string) =>
        /^[xuU]/.test(e) ? String.fromCodePoint(parseInt(e.slice(1), 16)) : /^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8)) : (GO_ESCAPES[e] ?? e),
      )
    : word;

export function goModDirectives(text: string): Array<{ verb: string; args: string[]; comment: string }> {
  const out: Array<{ verb: string; args: string[]; comment: string }> = [];
  let block: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const cut = raw.indexOf('//');
    const comment = cut === -1 ? '' : raw.slice(cut + 2).trim();
    const line = (cut === -1 ? raw : raw.slice(0, cut)).trim();
    if (block !== undefined && line === ')') {
      block = undefined;
      continue;
    }
    const open = block === undefined ? /^([a-z]+)\s*\($/.exec(line) : null;
    if (open) {
      block = open[1]!;
      continue;
    }
    if (line === '') continue;
    const words = line.split(/\s+/).map(unquoteGo);
    out.push(block === undefined ? { verb: words[0]!, args: words.slice(1), comment } : { verb: block, args: words, comment });
  }
  return out;
}

/** The "Deprecated:" paragraph of the comment above (or beside) a go.mod's module line. */
export function goModDeprecation(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*module\b/.test(l));
  if (at === -1) return undefined;
  const comments: string[] = [];
  for (let i = at - 1; i >= 0 && /^\s*\/\//.test(lines[i]!); i--) comments.unshift(lines[i]!.replace(/^\s*\/\/\s?/, ''));
  const beside = /\/\/\s?(.*)$/.exec(lines[at]!);
  if (beside) comments.push(beside[1]!);
  const paragraph = comments
    .join('\n')
    .split(/\n\s*\n/)
    .find((p) => p.trimStart().startsWith('Deprecated:'));
  return paragraph === undefined ? undefined : paragraph.trim().slice('Deprecated:'.length).replace(/\s+/g, ' ').trim();
}

/** retract v1.0.0, retract [v1.0.0, v1.2.0] // why, in or out of a block. */
function retractions(text: string): Retraction[] {
  return goModDirectives(text)
    .filter((d) => d.verb === 'retract')
    .flatMap((d) => {
      const range = /^\[\s*([^,\s]+)\s*,\s*([^\]\s]+)\s*\]$/.exec(d.args.join(' '));
      const [low, high] = range ? [range[1]!, range[2]!] : [d.args[0], d.args[0]];
      return low && high && semver.valid(low) && semver.valid(high) ? [{ low, high, rationale: d.comment }] : [];
    });
}

/** Text from the proxy; undefined when it says the module or version doesn't exist (404 or 410). */
async function proxyText(ctx: LookupContext, url: string, what: string): Promise<string | undefined> {
  const host = hostOf(url);
  try {
    const res = await request(ctx, url, { headers: { accept: 'text/plain, application/json' } });
    if (res.status === 404 || res.status === 410) return undefined;
    // Seen for github.com/boltdb-go/bolt, a backdoored typosquat, after its disclosure; other modules answer 200 or 404.
    if (res.status === 403) throw new RegistryError(`${host} refuses to serve ${what} (HTTP 403), as it does for modules the Go team removed, often for malware`);
    if (!res.ok) throw new RegistryError(`${host} answered HTTP ${res.status} for ${what}`);
    return await res.text();
  } catch (err) {
    if (err instanceof RegistryError) throw err;
    throw new RegistryError(`Could not get ${what} from ${host}: ${errorText(err)}`);
  }
}

function readInfo(text: string, what: string, host: string): { version: string; time: string } {
  try {
    const raw = JSON.parse(text) as { Version?: unknown; Time?: unknown };
    if (typeof raw.Version === 'string' && typeof raw.Time === 'string') return { version: raw.Version, time: raw.Time };
  } catch {
    // reported below
  }
  throw new RegistryError(`${host} gave an unreadable answer for ${what}`);
}

/** A version's canonical name and commit time; a tagged version's never change, so those are cached for good. */
async function versionInfo(ctx: LookupContext, proxy: string, module: string, query: string): Promise<{ version: string; time: string } | undefined> {
  const key = `go:info:${module}@${query}`;
  const fixed = EXACT.test(query);
  const hit = fixed ? ctx.cache?.get<{ version: string; time: string }>(key) : undefined;
  if (hit) return hit.value;
  const what = `${module} ${query}`;
  const text = await proxyText(ctx, `${proxy}/${escape(module)}/@v/${escape(query)}.info`, what);
  if (text === undefined) return undefined;
  const info = readInfo(text, what, hostOf(proxy));
  if (fixed) ctx.cache?.set(key, info, ctx.now);
  return info;
}

/** Retractions and deprecation from a version's go.mod, which never changes. */
async function goModOf(ctx: LookupContext, proxy: string, module: string, version: string): Promise<GoMod> {
  const key = `go:mod:${module}@${version}`;
  const hit = ctx.cache?.get<GoMod>(key);
  if (hit) return hit.value;
  const text = await proxyText(ctx, `${proxy}/${escape(module)}/@v/${escape(version)}.mod`, `the go.mod of ${module} ${version}`);
  if (text === undefined) return { retract: [] };
  const deprecated = goModDeprecation(text);
  const out: GoMod = deprecated === undefined ? { retract: retractions(text) } : { retract: retractions(text), deprecated };
  ctx.cache?.set(key, out, ctx.now);
  return out;
}

function loadModule(ctx: LookupContext, proxy: string, module: string, stale: (doc: GoDoc) => boolean) {
  return loadWithCache<GoDoc>(ctx, {
    key: `go:module:${module}`,
    stale,
    async fetchDoc() {
      const base = `${proxy}/${escape(module)}/@`;
      const [list, latest] = await Promise.all([proxyText(ctx, `${base}v/list`, module), proxyText(ctx, `${base}latest`, module)]);
      if (list === undefined && latest === undefined) return { status: 'missing' };
      const versions = (list ?? '')
        .split('\n')
        .map((v) => v.trim())
        .filter((v) => EXACT.test(v) && semver.valid(v) !== null)
        .sort(semver.rcompare);
      const doc: GoDoc = { versions };
      if (latest !== undefined) doc.latest = readInfo(latest, module, hostOf(proxy));
      return { status: 'found', doc };
    },
  });
}

// --- picking the version -----------------------------------------------------------------------

/**
 * The versions a query can mean, best first (the first is what go get picks): for none or "latest", the
 * proxy's latest and the older ones of the same kind, for the cooldown to fall back on; for v1 or v1.2,
 * matching versions; for <v2, the newest below; for >=v1.5, the oldest above. Releases come before
 * pre-releases and retracted versions are left out, as Go does.
 */
export function goCandidates(doc: GoDoc, query: string, retracted: (version: string) => boolean): string[] {
  const allowed = doc.versions.filter((v) => !retracted(v));
  if (query === '') {
    // The proxy's latest can be a retracted version; go get then takes the newest one that isn't.
    const latest = doc.latest && !retracted(doc.latest.version) ? doc.latest.version : undefined;
    const target = latest ?? releasesFirst(allowed.filter((v) => !v.endsWith('+incompatible')))[0] ?? releasesFirst(allowed)[0];
    if (target === undefined) return [];
    const incompatible = target.endsWith('+incompatible');
    return [target, ...allowed.filter((v) => lt(v, target) && (incompatible || !v.endsWith('+incompatible')) && (isPre(target) || !isPre(v)))];
  }
  if (PREFIX.test(query)) return releasesFirst(allowed.filter((v) => v.startsWith(`${query}.`)));
  const m = COMPARE.exec(query);
  if (!m) return [];
  const bound = full(m[2]!);
  const op = m[1]!;
  const ok = releasesFirst(allowed.filter((v) => (op === '<' ? semver.lt(v, bound) : op === '<=' ? semver.lte(v, bound) : op === '>' ? semver.gt(v, bound) : semver.gte(v, bound))));
  return op.startsWith('>') ? ok.slice(-1) : ok;
}

/** The version whose go.mod lists retractions: the newest, retracted or not (+incompatible ones only when Go's latest is one). */
function newestVersion(doc: GoDoc): string | undefined {
  const latest = doc.latest?.version;
  return releasesFirst(doc.versions.filter((v) => latest?.endsWith('+incompatible') || !v.endsWith('+incompatible')))[0] ?? latest;
}

/** When the module first appeared: its GitHub repository's creation, else its oldest tag's commit time (or its newest commit's, with no tags). */
async function createdAt(ctx: LookupContext, proxy: string, module: string, doc: GoDoc, popular: boolean): Promise<Date | undefined> {
  const [host, owner, repo] = module.split('/');
  if (host === 'github.com' && owner && repo && !popular) {
    const created = await repoCreatedAt({ owner, repo }, ctx);
    if (created) return created;
  }
  const oldest = doc.versions.at(-1);
  const time = (oldest ? (await versionInfo(ctx, proxy, module, oldest))?.time : undefined) ?? doc.latest?.time;
  return time === undefined ? undefined : new Date(time);
}

async function lookup(req: PackageRequest, ctx: LookupContext): Promise<PackageFacts> {
  const proxy = ctx.registry ?? GO_PROXY;
  const query = req.range;
  const byInfo = query !== '' && !PREFIX.test(query) && !COMPARE.test(query);
  const prefixes = modulePrefixes(req.name);
  // A cached list that matches nothing may predate the version asked for.
  const stale = (doc: GoDoc) => !byInfo && goCandidates(doc, query, () => false).length === 0;
  const loads = await Promise.all(prefixes.map((m) => loadModule(ctx, proxy, m, stale)));
  // The longest module path that exists holds the package, as for the go command.
  const at = loads.findIndex((l) => l.doc !== null);
  const facts: PackageFacts = {
    ecosystem: 'go',
    name: at === -1 ? req.name : prefixes[at]!,
    registry: proxy,
    exists: at !== -1,
    weeklyDownloads: null,
    installScripts: {},
    fromCache: loads.every((l) => l.fromCache),
  };
  if (at === -1) return facts;
  const module = prefixes[at]!;
  const doc = loads[at]!.doc!;
  const popular = GO_POPULAR.has(goModuleBase(module));
  if (popular) facts.knownPopular = POPULAR_NOTE;
  const newest = newestVersion(doc);
  const [mod, created] = await Promise.all([
    newest ? goModOf(ctx, proxy, module, newest) : Promise.resolve<GoMod>({ retract: [] }),
    createdAt(ctx, proxy, module, doc, popular),
  ]);
  if (created) facts.createdAt = created;
  if (mod.deprecated !== undefined) facts.deprecated = mod.deprecated || 'no reason given';
  const retraction = (v: string) => mod.retract.find((r) => semver.gte(v, r.low) && semver.lte(v, r.high));

  let version: string;
  let time: number;
  if (byInfo) {
    const info = await versionInfo(ctx, proxy, module, query);
    if (!info) {
      facts.unresolvable = EXACT.test(query) ? `version ${query} doesn't exist${newest ? ` (the newest is ${newest})` : ''}` : `it has no tag, branch or commit named ${query}`;
      return facts;
    }
    version = info.version;
    time = Date.parse(info.time);
    const r = retraction(version);
    if (r) facts.yanked = r.rationale;
  } else {
    const candidates = goCandidates(doc, query, (v) => retraction(v) !== undefined);
    if (candidates.length === 0) {
      facts.unresolvable = query === '' ? 'it has no versions' : `no version matches "${query}"${newest ? ` (the newest is ${newest})` : ''}`;
      return facts;
    }
    const times = new Map<string, number>();
    if (doc.latest) times.set(doc.latest.version, Date.parse(doc.latest.time));
    const timeOf = async (v: string) => times.get(v) ?? Date.parse((await versionInfo(ctx, proxy, module, v))?.time ?? '');
    const cooldownMs = cooldownOf(ctx.policy);
    times.set(candidates[0]!, await timeOf(candidates[0]!));
    // shortcut: only the five versions below a fresh one are read; if all are fresh too, the newest is used and the cooldown check warns.
    const shortlist = candidates.slice(0, 6);
    if (cooldownMs > 0 && ctx.now.getTime() - times.get(candidates[0]!)! < cooldownMs) {
      const rest = await Promise.all(shortlist.slice(1).map(timeOf));
      rest.forEach((t, i) => times.set(shortlist[i + 1]!, t));
    }
    const res = pickWithCooldown(shortlist, (v) => times.get(v) ?? Number.NaN, ctx.now, cooldownMs);
    version = res.version!;
    if (res.skippedNewer) facts.skippedNewer = res.skippedNewer;
    time = times.get(version) ?? Number.NaN;
  }
  facts.version = version;
  if (Number.isNaN(time)) facts.release = { version };
  else {
    facts.versionPublishedAt = new Date(time);
    facts.release = { version, publishedAt: facts.versionPublishedAt };
  }
  const previous = doc.versions.find((v) => lt(v, version) && !isPre(v));
  if (previous) facts.previous = { version: previous };
  facts.releaseCount = doc.versions.length;
  return facts;
}

export const goAdapter: EcosystemAdapter = {
  ecosystem: 'go',
  popularNames: GO_POPULAR,
  parseSpec: parseGoSpec,
  lookup,
  pinnedSpec(request, facts) {
    if (facts.version === undefined) throw new Error(`No resolved version for ${facts.name}`);
    // The package path stays (golang.org/x/tools/cmd/stringer); the version is its module's.
    return `${request.name}@${facts.version}`;
  },
  installCommands(items, passthrough, client) {
    const install = client === 'go-install';
    if (items.length === 0) {
      throw new UsageError(
        install
          ? 'Name the command to install, e.g. "pkgsniff go install golang.org/x/tools/gopls@latest".'
          : 'Name at least one module, e.g. "pkgsniff go get github.com/google/uuid". To download what go.mod lists, run go mod download.',
      );
    }
    return [{ command: 'go', args: [install ? 'install' : 'get', ...passthrough, ...items.map((i) => i.spec)] }];
  },
};
