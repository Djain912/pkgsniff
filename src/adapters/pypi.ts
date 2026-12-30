import { PYPI_POPULAR } from '../data/pypi-popular.js';
import { UsageError, type EcosystemAdapter, type LookupContext, type PackageFacts, type PackageRequest, type ReleaseFacts } from '../types.js';
import {
  compareVersions,
  filterVersions,
  isPrerelease,
  parseSpecifiers,
  parseVersion,
  satisfies,
  sortNewestFirst,
  versionKey,
  type Pep440Version,
} from './pep440.js';
import { cooldownOf, fetchCount, fetchDoc, freshDoc, loadWithCache, pickWithCooldown, type Resolution } from './shared.js';

export const PYPI_INDEX = 'https://pypi.org/simple';
const STATS_API = 'https://pypistats.org/api/packages';
/**
 * The 15,000 most downloaded projects with their downloads over 30 days, from PyPI's public
 * BigQuery data, refreshed monthly (github.com/hugovk/top-pypi-packages). It is served from
 * a CDN in tens of milliseconds, where pypistats.org takes most of a second.
 */
export const TOP_PYPI = 'https://hugovk.dev/top-pypi-packages/top-pypi-packages.min.json';
const TOP_PYPI_KEY = 'pypi:top-projects';
/** PEP 691: the simple index as JSON, with upload times (PEP 700) and project status (PEP 792). */
const SIMPLE_JSON = 'application/vnd.pypi.simple.v1+json';

/** PEP 503: case and runs of - _ . don't matter. */
export const normalizePypiName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-');

const NAME_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const NON_REGISTRY_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|git\+|\.{1,2}(?:[\\/]|$)|[\\/~]|[a-z]:[\\/])/i;
const FILE_RE = /\.(?:whl|tar\.gz|tgz|zip|tar\.bz2|tar\.xz|tar|egg)$/i;
const SDIST_RE = /\.(?:tar\.gz|tgz|zip|tar\.bz2|tar\.xz|tar)$/i;

/**
 * Parses a requirement as pip, uv, poetry and pipenv accept it: "requests", "requests==2.31",
 * "requests[socks]>=2,<3", and "requests@2.31.0" (poetry style, exact versions only).
 */
export function parsePypiSpec(raw: string): PackageRequest {
  const arg = raw.trim();
  const notRegistry = () =>
    new UsageError(`"${raw}" is not a PyPI package (URL, path or file). pkgsniff can only verify packages from the index.`);
  if (NON_REGISTRY_RE.test(arg) || FILE_RE.test(arg)) throw notRegistry();
  if (arg.includes(';')) {
    throw new UsageError(`Environment markers ("${raw}") are not supported. Install the package without the marker.`);
  }
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[([^\]]*)\])?\s*(.*)$/.exec(arg);
  const name = m?.[1];
  if (!m || name === undefined || !NAME_RE.test(name)) throw new UsageError(`"${raw}" is not a valid Python package name.`);
  const extras = (m[2] ?? '').split(',').map((e) => e.trim()).filter(Boolean);
  if (extras.some((e) => !NAME_RE.test(e))) throw new UsageError(`"${raw}" has an invalid extra.`);

  let range = (m[3] ?? '').trim();
  if (range.startsWith('@')) {
    const after = range.slice(1).trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(after) || after.includes('/')) throw notRegistry(); // name @ https://...
    if (after === '' || after === 'latest') range = '';
    else if (parseVersion(after)) range = `==${after}`;
    else {
      throw new UsageError(
        `"${raw}": only exact versions work after @ (name@1.2.3). For ranges use specifiers, e.g. "${name}>=1.2,<2".`,
      );
    }
  }
  if (range.startsWith('(') && range.endsWith(')')) range = range.slice(1, -1).trim();
  if (parseSpecifiers(range) === undefined) throw new UsageError(`"${range}" in "${raw}" is not a valid version specifier.`);
  return { raw, name, range, ...(extras.length > 0 ? { extras } : {}) };
}

/** One release, reduced to what the checks need. */
export interface PypiRelease {
  /** Earliest upload time of its files. */
  uploadedAt?: string;
  sdist: boolean;
  /** Wheel tags, "python-abi-platform", e.g. "py3-none-any". */
  wheels: string[];
  requiresPython?: string;
  /** Set when every file was yanked: the reason, or "". */
  yanked?: string;
  /** Some file has a PEP 740 attestation (built and signed by a CI pipeline). */
  attested?: true;
  /** Size of its largest file, in bytes. */
  size?: number;
}

export interface PypiProject {
  name: string;
  /** PEP 792: active, archived, quarantined or deprecated. */
  status?: string;
  statusReason?: string;
  /** The index reports attestations at all (PyPI does; mirrors may not), so a missing one means something. */
  attestations?: true;
  releases: Record<string, PypiRelease>;
}

interface SimpleFile {
  filename?: string;
  'upload-time'?: string;
  'requires-python'?: string | null;
  yanked?: boolean | string;
  provenance?: string | null;
  size?: number;
}

interface SimpleIndex {
  name?: string;
  versions?: string[];
  files?: SimpleFile[];
  'project-status'?: { status?: string; reason?: string };
}

/** Groups the index's file list into releases. boto3's 2 MB answer becomes a small cache entry. */
export function slimSimpleIndex(raw: unknown): PypiProject {
  const doc = raw as SimpleIndex;
  const byKey = new Map<string, string>();
  for (const v of doc.versions ?? []) byKey.set(versionKey(v), v);

  const releases: Record<string, PypiRelease> = Object.create(null) as Record<string, PypiRelease>;
  const counts = new Map<string, { files: number; yanked: number; reason: string }>();
  for (const file of doc.files ?? []) {
    const filename = file.filename ?? '';
    let version: string | undefined;
    let wheelTag: string | undefined;
    if (/\.whl$/i.test(filename)) {
      // name-version(-build)?-python-abi-platform.whl; names and versions contain no "-".
      const parts = filename.slice(0, -4).split('-');
      if (parts.length < 5) continue;
      version = byKey.get(versionKey(parts[1]!)) ?? parts[1]!;
      wheelTag = parts.slice(-3).join('-').toLowerCase();
    } else if (SDIST_RE.test(filename)) {
      // name-version.tar.gz, where the name itself may contain "-": match against the listed versions.
      const parts = filename.replace(SDIST_RE, '').split('-');
      for (let i = 1; i < parts.length && version === undefined; i++) version = byKey.get(versionKey(parts.slice(i).join('-')));
      if (version === undefined) continue;
    } else {
      continue; // eggs and installers: pip doesn't use them
    }

    const release = (releases[version] ??= { sdist: false, wheels: [] });
    if (wheelTag === undefined) release.sdist = true;
    else if (!release.wheels.includes(wheelTag)) release.wheels.push(wheelTag);
    const uploaded = file['upload-time'];
    if (typeof uploaded === 'string' && (release.uploadedAt === undefined || Date.parse(uploaded) < Date.parse(release.uploadedAt))) {
      release.uploadedAt = uploaded;
    }
    const requires = file['requires-python'];
    if (release.requiresPython === undefined && typeof requires === 'string' && requires.trim() !== '') {
      release.requiresPython = requires.trim();
    }
    if (typeof file.provenance === 'string' && file.provenance !== '') release.attested = true;
    if (typeof file.size === 'number' && file.size > (release.size ?? 0)) release.size = file.size;
    const c = counts.get(version) ?? { files: 0, yanked: 0, reason: '' };
    c.files++;
    if (file.yanked) {
      c.yanked++;
      if (typeof file.yanked === 'string') c.reason = file.yanked;
    }
    counts.set(version, c);
  }
  for (const [version, c] of counts) if (c.yanked === c.files) releases[version]!.yanked = c.reason;

  const project: PypiProject = { name: doc.name ?? '', releases };
  if ((doc.files ?? []).some((f) => 'provenance' in f)) project.attestations = true;
  const status = doc['project-status'];
  if (status?.status) project.status = status.status;
  if (status?.reason) project.statusReason = status.reason;
  return project;
}

/** The machine a package is installed on. */
export interface PythonEnv {
  /** Interpreter to run pip with. */
  python: string;
  pythonVersion?: string;
  /** 'any': every wheel fits (a lockfile pins packages for every platform it supports). */
  platform: NodeJS.Platform | 'any';
  arch: string;
  /** Linux C library the machine uses, when known: musllinux wheels only install on musl, manylinux only on glibc. */
  libc?: 'glibc' | 'musl';
  /** glibc version on Linux when known ("2.35"), so a wheel needing a newer one is ruled out. */
  glibcVersion?: string;
}

/** The adapter's environment: the Python version may still be on its way (it means starting Python). */
export interface PypiAdapterEnv extends Omit<PythonEnv, 'pythonVersion'> {
  pythonVersion?: string | Promise<string | undefined>;
}

/** Weekly downloads by normalised name, from the top-projects list (30-day counts scaled to 7 days). */
export function slimTopProjects(raw: unknown): Record<string, number> {
  const rows = (raw as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) throw new Error('no rows');
  const weekly: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const row of rows as Array<{ project?: unknown; download_count?: unknown }>) {
    if (typeof row?.project === 'string' && typeof row.download_count === 'number' && row.download_count >= 0) {
      weekly[normalizePypiName(row.project)] = Math.round((row.download_count * 7) / 30);
    }
  }
  if (Object.keys(weekly).length === 0) throw new Error('no rows');
  return weekly;
}

/** The top-projects list, cached like a registry document; undefined when it can't be had. */
async function topProjects(ctx: LookupContext, cancel: AbortSignal): Promise<Record<string, number> | undefined> {
  try {
    const loaded = await loadWithCache<Record<string, number>>(ctx, {
      key: TOP_PYPI_KEY,
      fetchDoc: (etag) =>
        fetchDoc(ctx, TOP_PYPI, { name: 'the list of popular PyPI projects', accept: 'application/json', etag, cancel }, slimTopProjects),
      stale: () => false,
    });
    return loaded.doc ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Weekly downloads for a project on pypi.org. Popular projects are answered by the
 * top-projects list; others by pypistats.org, which is asked at the same time so a
 * project missing from the list costs no extra wait. Whichever answers first with a
 * count wins. Never fails: null means unknown.
 */
async function pypiWeeklyDownloads(ctx: LookupContext, name: string, cancel: AbortSignal): Promise<number | null> {
  const countIn = (top: Record<string, number> | undefined) => (top && Object.hasOwn(top, name) ? top[name] : undefined);
  const askStats = (signal: AbortSignal) =>
    fetchCount(ctx, `${STATS_API}/${name}/recent`, signal, (body) => (body as { data?: { last_week?: unknown } }).data?.last_week);

  const cached = freshDoc<Record<string, number>>(ctx, TOP_PYPI_KEY);
  if (cached) return countIn(cached) ?? askStats(cancel);

  const stop = new AbortController();
  const signal = AbortSignal.any([cancel, stop.signal]);
  const stats = askStats(signal);
  const listed: Promise<number | null> = topProjects(ctx, signal).then((top) => countIn(top) ?? stats);
  try {
    return await Promise.race([listed, stats.then((n) => (n === null ? listed : n))]);
  } finally {
    stop.abort();
  }
}

const ARCH: Record<string, { linux: string[]; mac: string[]; win: string[] }> = {
  x64: { linux: ['x86_64'], mac: ['x86_64', 'universal2', 'universal', 'intel', 'fat64', 'fat3'], win: ['win_amd64'] },
  arm64: { linux: ['aarch64'], mac: ['arm64', 'universal2'], win: ['win_arm64'] },
  ia32: { linux: ['i686'], mac: ['i386', 'fat', 'fat3', 'universal', 'intel'], win: ['win32'] },
  arm: { linux: ['armv7l'], mac: [], win: [] },
};

function platformOk(plat: string, env: PythonEnv): boolean {
  if (plat === 'any' || env.platform === 'any') return true;
  const arch = ARCH[env.arch];
  if (!arch) return false;
  if (env.platform === 'win32') return arch.win.includes(plat);
  if (env.platform === 'darwin') {
    const m = /^macosx_\d+_\d+_(.+)$/.exec(plat);
    return m !== null && arch.mac.includes(m[1]!);
  }
  if (env.platform === 'linux') {
    const musl = /^musllinux_\d+_\d+_(.+)$/.exec(plat);
    if (musl) return env.libc !== 'glibc' && arch.linux.includes(musl[1]!); // libc unknown: don't rule it out
    const legacy = /^manylinux(1|2010|2014)_(.+)$/.exec(plat);
    const modern = /^manylinux_(\d+)_(\d+)_(.+)$/.exec(plat);
    if (legacy || modern) {
      if (env.libc === 'musl') return false;
      const machine = legacy ? legacy[2]! : modern![3]!;
      if (!arch.linux.includes(machine)) return false;
      const need = legacy ? (legacy[1] === '1' ? [2, 5] : legacy[1] === '2010' ? [2, 12] : [2, 17]) : [Number(modern![1]), Number(modern![2])];
      const have = /^(\d+)\.(\d+)/.exec(env.glibcVersion ?? '');
      if (!have) return true; // glibc version unknown: don't rule the wheel out
      return Number(have[1]) > need[0]! || (Number(have[1]) === need[0]! && Number(have[2]) >= need[1]!);
    }
    const plain = /^linux_(.+)$/.exec(plat);
    return plain !== null && arch.linux.includes(plain[1]!);
  }
  return false;
}

function pythonOk(pyTag: string, abi: string, env: PythonEnv): boolean {
  if (!env.pythonVersion) return true;
  const [major, minor] = env.pythonVersion.split('.').map(Number) as [number, number];
  return pyTag
    .split('.')
    .some(
      (t) =>
        t === `py${major}` ||
        t === `py${major}${minor}` ||
        t === `cp${major}${minor}` ||
        (abi === 'abi3' && /^cp3\d+$/.test(t) && major === 3 && Number(t.slice(3)) <= minor),
    );
}

/** Roughly pip's wheel tag matching, for CPython: can this wheel install here? */
export function wheelSupported(tag: string, env: PythonEnv): boolean {
  const [py, abi, plat] = tag.split('-');
  if (!py || !abi || !plat) return false;
  return pythonOk(py, abi, env) && plat.split('.').some((p) => platformOk(p, env));
}

const pythonNote = (env: PythonEnv) => (env.pythonVersion ? ` on Python ${env.pythonVersion}` : '');

/**
 * Picks the release pip would install for `range` on this machine (requires-python,
 * platform wheels, pre-releases and yanked releases as pip treats them), with the
 * same version cooldown as npm.
 */
export function resolvePypiVersion(
  project: PypiProject,
  range: string,
  now: Date,
  cooldownMs: number,
  env: PythonEnv,
): Resolution {
  const releases = project.releases;
  const installable = Object.keys(releases).filter((v) => {
    const r = releases[v]!;
    return parseVersion(v) !== undefined && (r.sdist || r.wheels.some((w) => wheelSupported(w, env)));
  });
  if (installable.length === 0) {
    return {
      reason:
        Object.keys(releases).length === 0
          ? 'it has no releases'
          : `no release has a file that installs here (${env.platform}/${env.arch}${pythonNote(env)})`,
    };
  }
  let pool = installable;
  const py = env.pythonVersion;
  if (py) {
    pool = installable.filter((v) => {
      const requires = releases[v]!.requiresPython;
      const specs = requires ? parseSpecifiers(requires) : [];
      return specs === undefined || satisfies(py, specs);
    });
    if (pool.length === 0) return { reason: `no release supports Python ${py}` };
  }

  const specs = parseSpecifiers(range) ?? [];
  const only = specs[0];
  const pinned = specs.length === 1 && only !== undefined && ((only.op === '==' && !only.wildcard) || only.op === '===');
  let matching = filterVersions(pool, specs);
  // pip skips yanked releases unless one is pinned exactly.
  if (!pinned) matching = matching.filter((v) => releases[v]!.yanked === undefined);
  if (matching.length === 0) {
    return { reason: range ? `no release matches "${range}"${pythonNote(env)}` : 'every release was yanked' };
  }
  const uploadedAt = (v: string): number => {
    const t = releases[v]?.uploadedAt;
    return t ? Date.parse(t) : Number.NaN;
  };
  return pickWithCooldown(sortNewestFirst(matching), uploadedAt, now, cooldownMs);
}

/** The release before `version` in version order (a final release is compared with the final one before it). */
export function previousPypiVersion(project: PypiProject, version: string): string | undefined {
  const current = parseVersion(version);
  if (!current) return undefined;
  const final = !isPrerelease(current);
  let best: { text: string; v: Pep440Version } | undefined;
  for (const text of Object.keys(project.releases)) {
    const v = parseVersion(text);
    if (!v || compareVersions(v, current) >= 0 || (final && isPrerelease(v))) continue;
    if (best === undefined || compareVersions(v, best.v) > 0) best = { text, v };
  }
  return best?.text;
}

/** What the takeover checks compare, from the index alone. */
export function pypiHistory(
  project: PypiProject,
  version: string,
  hasWheel: (release: PypiRelease) => boolean,
): Pick<PackageFacts, 'release' | 'previous' | 'lastReleaseBefore' | 'releaseCount'> {
  const describe = (v: string): ReleaseFacts => {
    const r = project.releases[v]!;
    const out: ReleaseFacts = { version: v };
    if (r.uploadedAt) out.publishedAt = new Date(r.uploadedAt);
    if (project.attestations) out.provenance = r.attested === true;
    if (r.size !== undefined) out.size = r.size;
    out.installScripts = hasWheel(r) ? {} : { 'source build': 'no wheel for this machine' };
    return out;
  };
  const out: ReturnType<typeof pypiHistory> = { release: describe(version), releaseCount: Object.keys(project.releases).length };
  const before = previousPypiVersion(project, version);
  if (before !== undefined) out.previous = describe(before);
  const at = out.release!.publishedAt?.getTime();
  if (at !== undefined) {
    let last: number | undefined;
    for (const [v, r] of Object.entries(project.releases)) {
      const t = r.uploadedAt ? Date.parse(r.uploadedAt) : Number.NaN;
      if (v !== version && t < at && (last === undefined || t > last)) last = t;
    }
    if (last !== undefined) out.lastReleaseBefore = new Date(last);
  }
  return out;
}

/** PEP 685 extra names compare without case or separator differences. */
const normalizeExtra = (extra: string): string => extra.toLowerCase().replace(/[-_.]+/g, '-');

/** What PEP 508's platform markers are on this machine; python_version and the rest stay unknown. */
function platformValues(env: Pick<PythonEnv, 'platform' | 'arch'>): Record<string, string[]> | undefined {
  if (env.platform !== 'win32' && env.platform !== 'darwin' && env.platform !== 'linux') return undefined;
  const machine: Record<string, string[]> = { x64: ['x86_64', 'amd64'], arm64: ['arm64', 'aarch64'], ia32: ['i386', 'i686', 'x86'] };
  return {
    platform_system: [{ win32: 'windows', darwin: 'darwin', linux: 'linux' }[env.platform]],
    sys_platform: [env.platform],
    os_name: [env.platform === 'win32' ? 'nt' : 'posix'],
    ...(machine[env.arch] ? { platform_machine: machine[env.arch]! } : {}),
  };
}

/**
 * Whether a marker is plainly false here: platform_system == "Linux" on Windows. Anything it can't
 * judge (python_version, implementation_name) counts as maybe, so the requirement is still checked:
 * a hijacked release could add evil; python_version >= "3".
 */
export function markerFalseHere(marker: string, env: Pick<PythonEnv, 'platform' | 'arch'>, extras: readonly string[] = []): boolean {
  const known: Record<string, string[]> = { ...(platformValues(env) ?? {}) };
  // extra is known whenever the marker mentions it (empty extras: installing the base package).
  if (extras.length > 0 || /\bextra\b/.test(marker)) known['extra'] = extras.map(normalizeExtra);
  const tokens = marker.match(/\(|\)|\band\b|\bor\b|not\s+in\b|\bin\b|[=!<>~]=?=?|"[^"]*"|'[^']*'|[\w.]+/g) ?? [];
  let at = 0;
  // true, false, or undefined for "can't tell".
  const value = (t: string | undefined) => (t && /^["']/.test(t) ? { text: t.slice(1, -1).toLowerCase() } : t && known[t] ? { have: known[t]! } : undefined);
  const compare = (): boolean | undefined => {
    if (tokens[at] === '(') {
      at++;
      const v = or();
      if (tokens[at] !== ')') return undefined; // unbalanced: the marker can't be judged
      at++;
      return v;
    }
    const [left, op, right] = [value(tokens[at]), tokens[at + 1], value(tokens[at + 2])];
    // PEP 685: metadata may spell an extra "Google_Auth"; it is the same extra as google-auth.
    const extra = tokens[at] === 'extra' || tokens[at + 2] === 'extra';
    at += 3;
    const have = left?.have ?? right?.have;
    const raw = left?.text ?? right?.text;
    const text = extra && raw !== undefined ? normalizeExtra(raw) : raw;
    if (!have || text === undefined) return undefined;
    if (op === '==' || op === '===') return have.includes(text);
    if (op === '!=') return !have.includes(text);
    // platform_machine in "x86_64 AMD64"; the other way round, the string is looked for in the value.
    const inside = have.some((h) => (left?.have ? text.includes(h) : h.includes(text)));
    if (op === 'in') return inside;
    if (op?.startsWith('not')) return !inside;
    return undefined;
  };
  const and = (): boolean | undefined => {
    let v = compare();
    while (tokens[at] === 'and') {
      at++;
      const w = compare();
      v = v === false || w === false ? false : v === true && w === true ? true : undefined;
    }
    return v;
  };
  const or = (): boolean | undefined => {
    let v = and();
    while (tokens[at] === 'or') {
      at++;
      const w = and();
      v = v === true || w === true ? true : v === false && w === false ? false : undefined;
    }
    return v;
  };
  return or() === false && at >= tokens.length;
}

/**
 * Requires-Dist lines as name -> specifier, for the base install plus any requested extras
 * ("extras" from requests[socks]). Direct URLs and, given the machine, requirements whose
 * markers rule this machine out are left out. An extra's requirement is included only when
 * that extra was requested.
 */
export function parseRequiresDist(lines: unknown, env?: Pick<PythonEnv, 'platform' | 'arch'>, extras: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = Object.create(null); // names come from the index
  if (!Array.isArray(lines)) return out;
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    const [requirement = '', marker = ''] = line.split(';');
    if (marker.trim() && markerFalseHere(marker, env ?? { platform: 'any', arch: '' }, extras)) continue;
    const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(requirement);
    if (!m || /^@/.test(m[2]!.trim())) continue; // a direct URL reference
    out[normalizePypiName(m[1]!)] = m[2]!.trim().replace(/^\((.*)\)$/, '$1').trim();
  }
  return out;
}

/** A dependency as Requires-Dist lists it. */
export function pypiDependencyRequest(name: string, requirement: string): PackageRequest | undefined {
  try {
    return parsePypiSpec(`${name}${requirement}`);
  } catch {
    return undefined;
  }
}

const PYPI_JSON = 'https://pypi.org/pypi';

function earliestUpload(project: PypiProject): Date | undefined {
  let min = Number.POSITIVE_INFINITY;
  for (const r of Object.values(project.releases)) {
    const t = r.uploadedAt ? Date.parse(r.uploadedAt) : Number.NaN;
    if (t < min) min = t;
  }
  return Number.isFinite(min) ? new Date(min) : undefined;
}

export function createPypiAdapter(adapterEnv: PypiAdapterEnv): EcosystemAdapter {
  async function lookup(req: PackageRequest, ctx: LookupContext): Promise<PackageFacts> {
    const index = (ctx.registry ?? PYPI_INDEX).replace(/\/+$/, '');
    const name = normalizePypiName(req.name);
    const cooldownMs = cooldownOf(ctx.policy);
    // Only awaited once a release has to be picked, so starting Python overlaps the requests.
    const envReady = Promise.resolve(adapterEnv.pythonVersion).then((pythonVersion): PythonEnv => ({ ...adapterEnv, pythonVersion }));
    const resolve = async (p: PypiProject) => resolvePypiVersion(p, req.range, ctx.now, cooldownMs, await envReady);

    const loaded = await loadWithCache<PypiProject>(ctx, {
      key: `pypi:project:${index}:${name}`,
      fetchDoc: (etag) => fetchDoc(ctx, `${index}/${name}/`, { name: req.name, accept: SIMPLE_JSON, etag }, slimSimpleIndex),
      stale: async (p) => (await resolve(p)).version === undefined,
      // PyPI has no download counts of its own; others publish them for pypi.org.
      downloads:
        index === PYPI_INDEX
          ? { key: `pypi:downloads:${name}`, fetch: (cancel) => pypiWeeklyDownloads(ctx, name, cancel) }
          : undefined,
    });
    const env = await envReady;

    const facts: PackageFacts = {
      ecosystem: 'pypi',
      name: req.name,
      registry: index,
      exists: loaded.doc !== null,
      weeklyDownloads: loaded.weeklyDownloads,
      installScripts: {},
      fromCache: loaded.fromCache,
    };
    const project = loaded.doc;
    if (project === null) return facts;
    // pypistats.org rate-limits; a well-known name shouldn't look obscure when it does.
    if (index === PYPI_INDEX && facts.weeklyDownloads === null && PYPI_POPULAR.has(name)) {
      facts.knownPopular = 'download count unavailable; on the list of popular PyPI projects';
    }

    facts.createdAt = earliestUpload(project);
    if (project.status === 'quarantined') {
      facts.removedForSecurity = true;
      return facts;
    }
    const reason = project.statusReason ? `: ${project.statusReason}` : '';
    if (project.status === 'deprecated') facts.deprecated = `the project is marked deprecated on PyPI${reason}`;
    if (project.status === 'archived') facts.deprecated = `the project is archived on PyPI and gets no more updates${reason}`;

    const res = await resolve(project);
    if (res.version === undefined) {
      facts.unresolvable = res.reason;
      return facts;
    }
    const release = project.releases[res.version]!;
    facts.version = res.version;
    if (release.uploadedAt) facts.versionPublishedAt = new Date(release.uploadedAt);
    if (res.skippedNewer) facts.skippedNewer = res.skippedNewer;
    if (release.yanked !== undefined) facts.yanked = release.yanked;
    if (!release.wheels.some((w) => wheelSupported(w, env))) {
      // No usable wheel: the installer builds the source distribution, running its own code.
      facts.installScripts = {
        'source build': `no wheel for ${env.platform}/${env.arch}${pythonNote(env)}, so its setup.py or build backend runs`,
      };
    }
    Object.assign(facts, pypiHistory(project, res.version, (r) => r.wheels.some((w) => wheelSupported(w, env))));
    return facts;
  }

  /** Requires-Dist from pypi.org's JSON API; published releases never change, so it's cached for good. */
  async function dependenciesOf(facts: PackageFacts, version: string, ctx: LookupContext, extras: readonly string[] = []): Promise<Record<string, string> | undefined> {
    if (facts.registry !== PYPI_INDEX) return undefined; // other indexes have no JSON API
    const name = normalizePypiName(facts.name);
    // What's left out depends on the machine (and a lockfile's "any" leaves nothing out), and on the extras asked for.
    const extraKey = extras.length > 0 ? `:${[...new Set(extras.map(normalizeExtra))].sort().join(',')}` : '';
    const key = `pypi:requires:${name}@${version}:${adapterEnv.platform}/${adapterEnv.arch}${extraKey}`;
    const hit = ctx.cache?.get<Record<string, string>>(key);
    if (hit) return hit.value;
    try {
      const result = await fetchDoc(
        ctx,
        `${PYPI_JSON}/${name}/${encodeURIComponent(version)}/json`,
        { name: `${name} ${version}`, accept: 'application/json' },
        (raw) => parseRequiresDist((raw as { info?: { requires_dist?: unknown } }).info?.requires_dist, adapterEnv, extras),
      );
      if (result.status !== 'found') return undefined;
      ctx.cache?.set(key, result.doc, ctx.now);
      return result.doc;
    } catch {
      return undefined;
    }
  }

  return {
    ecosystem: 'pypi',
    popularNames: PYPI_POPULAR,
    parseSpec: parsePypiSpec,
    lookup,
    dependenciesOf,
    dependencyRequest: pypiDependencyRequest,
    extendedNames: async () => (await import('../data/pypi-extended.js')).pypiExtended(),
    pinnedSpec(request, facts) {
      if (facts.version === undefined) throw new Error(`No resolved version for ${facts.name}`);
      const extras = request.extras?.length ? `[${request.extras.join(',')}]` : '';
      return `${request.name}${extras}==${facts.version}`;
    },
    installCommands(items, passthroughArgs, client) {
      const specs = items.map((i) => i.spec);
      const adding = specs.length > 0;
      switch (client) {
        case 'pip':
          return [{ command: adapterEnv.python, args: ['-m', 'pip', 'install', ...passthroughArgs, ...specs] }];
        case 'uv':
          return [{ command: 'uv', args: [adding ? 'add' : 'sync', ...passthroughArgs, ...specs] }];
        case 'uv-pip':
          return [{ command: 'uv', args: ['pip', 'install', ...passthroughArgs, ...specs] }];
        case 'poetry':
          return [{ command: 'poetry', args: [adding ? 'add' : 'install', ...passthroughArgs, ...specs] }];
        case 'pipenv':
          return [{ command: 'pipenv', args: ['install', ...passthroughArgs, ...specs] }];
        default:
          throw new Error(`${client} does not install Python packages`);
      }
    },
  };
}
