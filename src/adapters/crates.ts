import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { loadSoon, lt, prerelease, rcompare, satisfies, valid } from '../semver.js';
import { CRATES_MOST_DOWNLOADED_NAMES, CRATES_POPULAR_NAMES } from '../data/crates-popular.js';
import { cargoRange, crateKey, parseCrateSpec, type CargoMode } from './crate-spec.js';
import { parseToml, tableAt, type TomlTable } from '../toml.js';
import {
  RegistryError,
  UsageError,
  type EcosystemAdapter,
  type InstallItem,
  type LookupContext,
  type PackageFacts,
  type PackageRequest,
  type ReleaseFacts,
} from '../types.js';
import {
  cooldownOf,
  errorText,
  fetchCount,
  fetchDoc,
  hostOf,
  loadWithCache,
  pickWithCooldown,
  request,
  type DocEntry,
  type FetchResult,
  type Resolution,
} from './shared.js';

export { cargoRange, crateKey, parseCrateSpec, type CargoMode } from './crate-spec.js';

export const CRATES_IO = 'https://crates.io';
/** The sparse index Cargo itself reads: every version with its publish time, served from a CDN. */
export const CRATES_INDEX = 'https://index.crates.io';
export const CRATES_DL = 'https://static.crates.io/crates';
export const CRATES_API = 'https://crates.io/api/v1/crates';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** crates.io caps uploads at 10 MB; a much bigger download is not a normal crate. */
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;

const gunzipAsync = promisify(gunzip);
const utf8 = new TextDecoder();

/** Popular crates, in crateKey form so either spelling matches. */
export const CRATES_POPULAR: ReadonlySet<string> = new Set(CRATES_POPULAR_NAMES.map(crateKey));
/** crates.io's download-count API takes about a second; for these its answer is never in doubt. */
export const CRATES_MOST_DOWNLOADED: ReadonlySet<string> = new Set(CRATES_MOST_DOWNLOADED_NAMES.map(crateKey));

let extendedKeys: Promise<ReadonlySet<string>> | undefined;
/** The long list of widely used crates, compared the way crates.io does (case and - vs _ ignored). */
const cratesExtendedKeys = (): Promise<ReadonlySet<string>> =>
  (extendedKeys ??= import('../data/crates-extended.js').then((m) => new Set([...m.cratesExtended()].map(crateKey))));
const MOST_DOWNLOADED_NOTE = 'one of the 400 most downloaded crates';

/** Where a crate's file lives in the sparse index: se/rd/serde, 3/s/syn, 2/cc. */
export function indexPath(name: string): string {
  const n = name.toLowerCase();
  if (n.length <= 2) return `${n.length}/${n}`;
  if (n.length === 3) return `3/${n[0]}/${n}`;
  return `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

/** One version from the index, reduced to what the checks need. */
export interface CrateRelease {
  pubtime?: string;
  yanked?: true;
  /** The minimum Rust version it declares. */
  rustVersion?: string;
  /** sha256 of the .crate file; Cargo checks downloads against it, and so does pkgsniff. */
  cksum?: string;
  /** crates.io dependencies it builds with (normal and build, not dev): real crate name -> requirement. */
  deps?: Record<string, string>;
}

export interface CrateIndex {
  /** The registered spelling, e.g. "serde_json" for a request for "serde-json". */
  name: string;
  releases: Record<string, CrateRelease>;
}

/** crates.io dependencies of one index entry; renamed ones under their real name, other registries left out. */
function depsOf(entry: Record<string, unknown>): Record<string, string> | undefined {
  if (!Array.isArray(entry.deps)) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>; // names come from the index
  for (const d of entry.deps as Array<Record<string, unknown>>) {
    if (d?.kind === 'dev' || (typeof d?.registry === 'string' && d.registry !== '')) continue;
    const name = typeof d?.package === 'string' ? d.package : d?.name;
    if (typeof name === 'string' && typeof d?.req === 'string') out[name] = d.req;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The index file is one JSON line per version; feature lists are dropped, dependencies kept for the dependency checks. */
export function slimCrateIndex(text: string): CrateIndex {
  let name = '';
  const releases: Record<string, CrateRelease> = Object.create(null) as Record<string, CrateRelease>;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const e = JSON.parse(line) as Record<string, unknown>;
    if (typeof e.name === 'string') name = e.name;
    if (typeof e.vers !== 'string' || valid(e.vers) === null) continue;
    const r: CrateRelease = {};
    if (typeof e.pubtime === 'string') r.pubtime = e.pubtime;
    if (e.yanked === true) r.yanked = true;
    if (typeof e.rust_version === 'string') r.rustVersion = e.rust_version;
    if (typeof e.cksum === 'string') r.cksum = e.cksum;
    const deps = depsOf(e);
    if (deps) r.deps = deps;
    releases[e.vers] = r;
  }
  if (name === '') throw new Error('index file without a crate name');
  return { name, releases };
}

/** Does Rust `have` meet a crate's declared minimum? Unreadable minimums don't count against it. */
export function rustSupports(have: string, required: string | undefined): boolean {
  if (required === undefined || !/^\d+(?:\.\d+){0,2}$/.test(required)) return true;
  const a = have.split('.').map(Number);
  const b = required.split('.').map(Number);
  for (let k = 0; k < 3; k++) {
    const x = a[k] ?? 0;
    const y = b[k] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/**
 * Picks the version Cargo would use for `req`: newest non-yanked match, stable unless
 * asked otherwise, preferring versions that support `rust` (falling back when none
 * does), with the same version cooldown as the other ecosystems.
 */
export function resolveCrateVersion(
  index: CrateIndex,
  req: string,
  mode: CargoMode,
  now: Date,
  cooldownMs: number,
  rust?: string,
): Resolution {
  const releases = index.releases;
  const all = Object.keys(releases);
  if (all.length === 0) return { reason: 'it has no published versions' };
  const range = req === '' ? '' : cargoRange(req, mode);
  if (range === undefined) return { reason: `"${req}" is not a valid version requirement` };
  const live = all.filter((v) => !releases[v]!.yanked);

  let matching: string[];
  if (range === '') {
    if (live.length === 0) return { reason: 'every version was yanked' };
    const stable = live.filter((v) => prerelease(v) === null);
    matching = stable.length > 0 ? stable : live;
  } else {
    matching = live.filter((v) => satisfies(v, range));
    if (matching.length === 0) {
      const yanked = all.some((v) => releases[v]!.yanked && satisfies(v, range));
      return { reason: yanked ? `the versions matching "${req}" were yanked` : `no version matches "${req}"` };
    }
  }
  if (rust !== undefined) {
    const fits = matching.filter((v) => rustSupports(rust, releases[v]!.rustVersion));
    if (fits.length > 0) matching = fits;
  }
  matching.sort(rcompare);
  const publishedAt = (v: string): number => {
    const t = releases[v]?.pubtime;
    return t ? Date.parse(t) : Number.NaN;
  };
  return pickWithCooldown(matching, publishedAt, now, cooldownMs);
}

/** What runs on the machine when the crate is built. */
export interface BuildInfo {
  /** Path of its build script, when it has one. */
  buildScript?: string;
  /** Native library it links (package.links). */
  links?: string;
  procMacro: boolean;
  /** Size of the .crate archive in bytes. */
  size?: number;
  /** A Cargo.toml in the archive could not be read; treated as running a build script. */
  unreadable?: boolean;
}

export interface TarEntry {
  path: string;
  /** Tar type flag: "0" file, "5" directory, "2" symlink, ... */
  type: string;
  data: Uint8Array;
}

function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return utf8.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

function tarSize(field: Uint8Array): number {
  if (field[0]! & 0x80) {
    // GNU base-256 for big files.
    let n = field[0]! & 0x7f;
    for (let k = 1; k < field.length; k++) n = n * 256 + field[k]!;
    return n;
  }
  const text = cString(field).trim();
  const n = text === '' ? 0 : Number.parseInt(text, 8);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('bad tar header');
  return n;
}

/** The "path" record of a pax extended header. */
function paxPath(data: Uint8Array): string | undefined {
  let found: string | undefined;
  for (let pos = 0; pos < data.length; ) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) break;
    const length = Number(utf8.decode(data.subarray(pos, space)));
    if (!Number.isSafeInteger(length) || length <= space - pos) break;
    const record = utf8.decode(data.subarray(space + 1, pos + length - 1));
    const eq = record.indexOf('=');
    if (eq !== -1 && record.slice(0, eq) === 'path') found = record.slice(eq + 1);
    pos += length;
  }
  return found;
}

/** Entries of an uncompressed tar archive: ustar, GNU long names and pax paths. */
export function* tarEntries(tar: Uint8Array): Generator<TarEntry> {
  let longName: string | undefined;
  let extendedPath: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) return;
    const size = tarSize(header.subarray(124, 136));
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') {
      longName = cString(data);
      continue;
    }
    if (type === 'x') {
      extendedPath = paxPath(data) ?? extendedPath;
      continue;
    }
    if (type === 'g') continue;
    // POSIX ustar ("ustar\0") has a prefix field; in GNU headers those bytes mean something else.
    const ustar = cString(header.subarray(257, 263)) === 'ustar' && header[262] === 0;
    const prefix = ustar ? cString(header.subarray(345, 500)) : '';
    const name = cString(header.subarray(0, 100));
    yield { path: longName ?? extendedPath ?? (prefix ? `${prefix}/${name}` : name), type, data };
    longName = undefined;
    extendedPath = undefined;
  }
}

/** Build script, links and proc-macro settings from the crate's Cargo.toml file(s). */
export function buildInfoOf(manifests: string[], hasRootBuildRs: boolean): BuildInfo {
  const info: BuildInfo = { procMacro: false };
  let optedOut = true; // every manifest says build = false
  for (const text of manifests) {
    let doc: TomlTable;
    try {
      doc = parseToml(text);
    } catch {
      info.unreadable = true;
      continue;
    }
    const pkg = tableAt(doc, 'package') ?? tableAt(doc, 'project');
    const build = pkg?.build;
    if (typeof build === 'string') info.buildScript ??= build;
    else if (build === true) info.buildScript ??= 'build.rs';
    if (build !== false) optedOut = false;
    const links = pkg?.links;
    if (typeof links === 'string') info.links ??= links;
    const lib = tableAt(doc, 'lib');
    if (lib?.['proc-macro'] === true || lib?.proc_macro === true) info.procMacro = true;
  }
  // Without a build key, Cargo runs build.rs from the crate's root folder if there is one.
  if (info.buildScript === undefined && hasRootBuildRs && !optedOut) info.buildScript = 'build.rs';
  return info;
}

/**
 * Reads a downloaded .crate (a gzipped tar) the way Cargo would unpack it. Every
 * entry is looked at, not just the first ones, and names are compared ignoring case:
 * on Windows and macOS a "Build.rs" or "CARGO.TOML" is what Cargo ends up reading.
 */
export async function inspectCrate(archive: Uint8Array, name: string, version: string): Promise<BuildInfo> {
  const what = `the ${name} ${version} archive`;
  let tar: Uint8Array;
  try {
    tar = await gunzipAsync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch {
    throw new RegistryError(`Could not unpack ${what}`);
  }
  const root = `${name}-${version}`.toLowerCase();
  const manifests: string[] = [];
  let hasRootBuildRs = false;
  try {
    for (const entry of tarEntries(tar)) {
      if (entry.type === '5') continue;
      const parts = entry.path.split('/').filter((p) => p !== '' && p !== '.');
      if (parts.length !== 2 || parts[0]!.toLowerCase() !== root) continue; // Cargo refuses files outside the crate folder
      const file = parts[1]!.toLowerCase();
      if (file === 'cargo.toml') manifests.push(utf8.decode(entry.data));
      else if (file === 'build.rs') hasRootBuildRs = true;
    }
  } catch {
    throw new RegistryError(`Could not read ${what}`);
  }
  if (manifests.length === 0) throw new RegistryError(`${what[0]!.toUpperCase()}${what.slice(1)} has no Cargo.toml`);
  return buildInfoOf(manifests, hasRootBuildRs);
}

async function downloadCrate(ctx: LookupContext, name: string, version: string, cksum?: string): Promise<Uint8Array> {
  const url = `${CRATES_DL}/${encodeURIComponent(name)}/${encodeURIComponent(version)}/download`;
  const host = hostOf(url);
  let bytes: Uint8Array;
  try {
    const res = await request(ctx, url, { headers: { accept: 'application/octet-stream' } });
    if (!res.ok) throw new RegistryError(`${host} answered HTTP ${res.status} for ${name} ${version}`);
    if (Number(res.headers.get('content-length')) > MAX_ARCHIVE_BYTES) {
      throw new RegistryError(`${name} ${version} is too large to inspect`);
    }
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    if (err instanceof RegistryError) throw err;
    throw new RegistryError(`Could not download ${name} ${version} from ${host}: ${errorText(err)}`);
  }
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new RegistryError(`${name} ${version} is too large to inspect`);
  // Inspect exactly the bytes Cargo will accept: it checks the same index checksum.
  if (cksum !== undefined && createHash('sha256').update(bytes).digest('hex') !== cksum.toLowerCase()) {
    throw new RegistryError(`The ${name} ${version} download doesn't match the checksum in the crates.io index`);
  }
  return bytes;
}

/** Spellings to try: as typed, all underscores, all hyphens. Only one of them can be registered. */
function nameVariants(name: string): string[] {
  const lower = name.toLowerCase();
  return [...new Set([lower, lower.replace(/-/g, '_'), lower.replace(/_/g, '-')])];
}

/**
 * Asks the index for each spelling at once and takes the one that exists. A request
 * for a name that doesn't exist costs one round trip either way.
 */
async function fetchIndex(ctx: LookupContext, names: string[], etag?: string): Promise<FetchResult<CrateIndex>> {
  const stop = new AbortController();
  const attempts = names.map((n) =>
    fetchDoc(
      ctx,
      `${CRATES_INDEX}/${indexPath(n)}`,
      { name: n, accept: 'text/plain', etag, cancel: stop.signal, parse: (text) => text },
      (raw) => slimCrateIndex(raw as string),
    ).then((result) => {
      if (result.status !== 'missing') stop.abort();
      return result;
    }),
  );
  const settled = await Promise.allSettled(attempts);
  for (const s of settled) if (s.status === 'fulfilled' && s.value.status !== 'missing') return s.value;
  for (const s of settled) if (s.status === 'rejected') throw s.reason;
  return { status: 'missing' };
}

async function findIndex(ctx: LookupContext, name: string): Promise<FetchResult<CrateIndex>> {
  const result = await fetchIndex(ctx, nameVariants(name));
  if (result.status !== 'missing' || !(name.includes('-') && name.includes('_'))) return result;
  // Mixed separators (a-b_c): only the API knows which spelling is registered.
  const api = await fetchDoc(
    ctx,
    `${CRATES_API}/${encodeURIComponent(name)}?include=`,
    { name, accept: 'application/json' },
    (raw) => (raw as { crate?: { name?: unknown } }).crate?.name,
  );
  return api.status === 'found' && typeof api.doc === 'string' ? fetchIndex(ctx, [api.doc]) : result;
}

/** Downloads in the 7 full days before today, from the per-day counts crates.io publishes. */
export function weeklyFromDaily(body: unknown, now: Date): number | undefined {
  const b = body as { version_downloads?: unknown; meta?: { extra_downloads?: unknown } } | null;
  const lists = [b?.version_downloads, b?.meta?.extra_downloads].filter(Array.isArray);
  if (lists.length === 0) return undefined;
  const today = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 7 * DAY).toISOString().slice(0, 10);
  let sum = 0;
  for (const row of lists.flat() as Array<{ date?: unknown; downloads?: unknown }>) {
    if (typeof row?.date === 'string' && typeof row.downloads === 'number' && row.date >= from && row.date < today) {
      sum += row.downloads;
    }
  }
  return sum;
}

function scriptsOf(info: BuildInfo): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  if (info.unreadable) out['build script'] = 'unknown: its Cargo.toml could not be read';
  else if (info.buildScript !== undefined) {
    out['build script'] = info.links ? `${info.buildScript}, links the native library "${info.links}"` : info.buildScript;
  }
  if (info.procMacro) out['proc macro'] = 'runs inside the compiler wherever it is used';
  return out;
}

/** The release before `version` in version order (a stable one for a stable release). */
export function previousCrateVersion(index: CrateIndex, version: string): string | undefined {
  const stable = prerelease(version) === null;
  return Object.keys(index.releases)
    .filter((v) => lt(v, version) && (!stable || prerelease(v) === null))
    .sort(rcompare)[0];
}

/** What the takeover and dependency checks compare, from the index alone. */
export function crateHistory(
  index: CrateIndex,
  version: string,
  build?: BuildInfo,
): Pick<PackageFacts, 'release' | 'previous' | 'lastReleaseBefore' | 'releaseCount'> {
  const describe = (v: string): ReleaseFacts => {
    const r: ReleaseFacts = { version: v };
    const t = index.releases[v]?.pubtime;
    if (t) r.publishedAt = new Date(t);
    r.dependencies = index.releases[v]?.deps ?? {};
    return r;
  };
  const out: ReturnType<typeof crateHistory> = { release: describe(version), releaseCount: Object.keys(index.releases).length };
  if (build?.size !== undefined) out.release!.size = build.size;
  const before = previousCrateVersion(index, version);
  if (before !== undefined) out.previous = describe(before);
  const at = out.release!.publishedAt?.getTime();
  if (at !== undefined) {
    let last: number | undefined;
    for (const [v, r] of Object.entries(index.releases)) {
      const t = r.pubtime ? Date.parse(r.pubtime) : Number.NaN;
      if (v !== version && t < at && (last === undefined || t > last)) last = t;
    }
    if (last !== undefined) out.lastReleaseBefore = new Date(last);
  }
  return out;
}

/** A dependency as the index lists it (a Cargo requirement). */
export function crateDependencyRequest(name: string, requirement: string): PackageRequest | undefined {
  try {
    return parseCrateSpec(requirement.trim() === '' || requirement.trim() === '*' ? name : `${name}@${requirement}`, 'add');
  } catch {
    return undefined;
  }
}

function earliestPublish(index: CrateIndex): Date | undefined {
  let min = Number.POSITIVE_INFINITY;
  for (const r of Object.values(index.releases)) {
    const t = r.pubtime ? Date.parse(r.pubtime) : Number.NaN;
    if (t < min) min = t;
  }
  return Number.isFinite(min) ? new Date(min) : undefined;
}

/**
 * cargo add matches a per-crate feature ("-F serde/derive") against the crate argument
 * exactly as written, so once "serde" becomes "serde@=1.0.229" the feature has to say
 * "serde@=1.0.229/derive". Rewrites -F/--features values to the new crate arguments.
 */
export function retargetFeatures(args: string[], items: InstallItem[], crateSpecs: string[]): string[] {
  const renamed = new Map<string, string>();
  items.forEach((item, k) => {
    renamed.set(item.request.name, crateSpecs[k]!);
    renamed.set(item.request.raw.trim(), crateSpecs[k]!);
  });
  const fix = (list: string): string =>
    list
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((feature) => {
        const slash = feature.indexOf('/');
        if (slash === -1) return feature;
        const dep = feature.slice(0, slash);
        const weak = dep.endsWith('?'); // "dep?/feature"
        const spec = renamed.get(weak ? dep.slice(0, -1) : dep);
        return spec === undefined ? feature : `${spec}${weak ? '?' : ''}${feature.slice(slash)}`;
      })
      .join(',');
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!;
    if ((arg === '-F' || arg === '--features') && k + 1 < args.length) out.push(arg, fix(args[++k]!));
    else if (arg.startsWith('--features=')) out.push(`--features=${fix(arg.slice('--features='.length))}`);
    else if (/^-F./.test(arg)) out.push(`-F${fix(arg.slice(2).replace(/^=/, ''))}`);
    else out.push(arg);
  }
  return out;
}

export interface CratesEnv {
  mode: CargoMode;
  /** The Rust to pick versions for: the project's rust-version, else the installed rustc. */
  rustVersion(ctx: LookupContext): Promise<string | undefined>;
}

/** Runs at most `max` tasks at once. */
function limiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

export function createCratesAdapter(env: CratesEnv): EcosystemAdapter {
  // crates.io asks API clients to keep their request rate low; checking many crates at once
  // shouldn't burst dozens of requests at it.
  const apiSlot = limiter(4);

  async function buildInfo(ctx: LookupContext, index: CrateIndex, version: string): Promise<{ info: BuildInfo; cached: boolean }> {
    // Published crates never change, so this is never stale (the cache deletes it after 30 days unused).
    const key = `crates:build:${crateKey(index.name)}@${version}`;
    const hit = ctx.cache?.get<BuildInfo>(key);
    if (hit) return { info: hit.value, cached: true };
    const archive = await downloadCrate(ctx, index.name, version, index.releases[version]?.cksum);
    const info = { ...(await inspectCrate(archive, index.name, version)), size: archive.byteLength };
    ctx.cache?.set(key, info, ctx.now);
    return { info, cached: false };
  }

  async function lookup(req: PackageRequest, ctx: LookupContext): Promise<PackageFacts> {
    const cooldownMs = cooldownOf(ctx.policy);
    const rust = env.rustVersion(ctx);
    loadSoon(); // needed to pick the version; loads while the index answers
    const docKey = `crates:index:${crateKey(req.name)}`;
    const cached = ctx.cache?.get<DocEntry<CrateIndex>>(docKey)?.value;
    const knownName = cached?.status === 'found' ? cached.doc.name : undefined;

    // The takeover checks compare with the version before; its archive is read at the same time.
    const comparing =
      !ctx.nested && (ctx.policy.checks.has('new-install-script') || ctx.policy.checks.has('size-jump'));
    // Picking the version and reading its archive start as soon as the index is in,
    // alongside the slower download-count request.
    const examine = async (index: CrateIndex) => {
      const res = resolveCrateVersion(index, req.range, env.mode, ctx.now, cooldownMs, await rust);
      if (res.version === undefined) return { res };
      const before = comparing ? previousCrateVersion(index, res.version) : undefined;
      // A failure to read the older archive only means there is nothing to compare with.
      const earlier = before === undefined ? undefined : buildInfo(ctx, index, before).catch(() => undefined);
      return { res, build: await buildInfo(ctx, index, res.version), before, earlier: await earlier };
    };
    let examined: ReturnType<typeof examine> | undefined;
    const mostDownloaded = CRATES_MOST_DOWNLOADED.has(crateKey(req.name));

    const loaded = await loadWithCache<CrateIndex>(ctx, {
      key: docKey,
      fetchDoc: (etag) => (etag && knownName ? fetchIndex(ctx, [knownName], etag) : findIndex(ctx, req.name)),
      stale: (index) => resolveCrateVersion(index, req.range, env.mode, ctx.now, cooldownMs).version === undefined,
      downloads: mostDownloaded
        ? undefined
        : {
            key: `crates:downloads:${crateKey(req.name)}`,
            fetch: (cancel) =>
              apiSlot(() =>
                fetchCount(ctx, `${CRATES_API}/${encodeURIComponent(req.name)}/downloads`, cancel, (body) =>
                  weeklyFromDaily(body, ctx.now),
                ),
              ),
          },
      onDoc: (index) => {
        examined = examine(index);
        examined.catch(() => {}); // awaited below; this only stops an early failure counting as unhandled
      },
    });

    const index = loaded.doc;
    const facts: PackageFacts = {
      ecosystem: 'crates',
      name: index?.name ?? req.name,
      registry: CRATES_IO,
      exists: index !== null,
      weeklyDownloads: loaded.weeklyDownloads,
      installScripts: {},
      fromCache: loaded.fromCache,
    };
    if (index === null) return facts;
    if (mostDownloaded) facts.knownPopular = MOST_DOWNLOADED_NOTE;

    facts.createdAt = earliestPublish(index);
    const { res, build, before, earlier } = await (examined ?? examine(index));
    if (res.version === undefined) {
      facts.unresolvable = res.reason;
      return facts;
    }
    const pubtime = index.releases[res.version]?.pubtime;
    facts.version = res.version;
    if (pubtime) facts.versionPublishedAt = new Date(pubtime);
    if (res.skippedNewer) facts.skippedNewer = res.skippedNewer;
    if (build) {
      facts.installScripts = scriptsOf(build.info);
      if (!build.cached) facts.fromCache = false;
    }
    Object.assign(facts, crateHistory(index, res.version, build?.info));
    if (before !== undefined && facts.previous) {
      if (earlier) {
        facts.previous.installScripts = scriptsOf(earlier.info);
        if (earlier.info.size !== undefined) facts.previous.size = earlier.info.size;
      }
    }
    return facts;
  }

  return {
    ecosystem: 'crates',
    popularNames: CRATES_POPULAR,
    parseSpec: (raw) => parseCrateSpec(raw, env.mode),
    lookup,
    extendedNames: cratesExtendedKeys,
    dependencyRequest: crateDependencyRequest,
    pinnedSpec(_request, facts) {
      if (facts.version === undefined) throw new Error(`No resolved version for ${facts.name}`);
      // cargo install takes a bare version as exact; cargo add needs "=".
      return env.mode === 'install' ? `${facts.name}@${facts.version}` : `${facts.name}@=${facts.version}`;
    },
    installCommands(items, passthroughArgs, client) {
      if (items.length === 0) {
        throw new UsageError(
          client === 'cargo-install'
            ? 'Name the crate to install, e.g. "pkgsniff cargo install ripgrep".'
            : 'Name at least one crate, e.g. "pkgsniff cargo add serde". To fetch what Cargo.toml already lists, run cargo fetch or cargo build.',
        );
      }
      const specs = items.map((i) => i.spec);
      if (client === 'cargo-install') return [{ command: 'cargo', args: ['install', ...passthroughArgs, ...specs] }];
      if (client !== 'cargo') throw new Error(`${client} does not install crates`);

      // Step 1 locks exactly the checked versions ("=1.2.3"). Step 2 rewrites Cargo.toml to
      // the requirement asked for (or a plain "1.2.3", as cargo add writes it); Cargo keeps
      // the locked version because it still matches.
      const manifestSpecs = items.map((i) => {
        const at = i.spec.indexOf('@=');
        return `${i.spec.slice(0, at)}@${i.request.range.trim() || i.spec.slice(at + 2)}`;
      });
      const add = (crateSpecs: string[], extra: string[] = []) => ({
        command: 'cargo',
        args: ['add', ...retargetFeatures(passthroughArgs, items, crateSpecs), ...extra, ...crateSpecs],
      });
      const steps = [add(specs)];
      if (manifestSpecs.some((s, k) => s !== specs[k])) {
        const verbose = passthroughArgs.some((a) => /^-v+$|^--verbose$/.test(a));
        const quiet = verbose || passthroughArgs.some((a) => a === '-q' || a === '--quiet') ? [] : ['--quiet'];
        steps.push(add(manifestSpecs, quiet));
      }
      return steps;
    },
  };
}
