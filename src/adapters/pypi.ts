import { PYPI_POPULAR } from '../data/pypi-popular.js';
import { UsageError, type EcosystemAdapter, type LookupContext, type PackageFacts, type PackageRequest } from '../types.js';
import { filterVersions, parseSpecifiers, parseVersion, satisfies, sortNewestFirst, versionKey } from './pep440.js';
import { fetchCount, fetchDoc, freshDoc, loadWithCache, pickWithCooldown, type Resolution } from './shared.js';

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
const HOUR = 3_600_000;

/** PEP 503: case and runs of - _ . don't matter. */
export const normalizePypiName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-');

const NAME_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const NON_REGISTRY_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|git\+|\.{1,2}(?:[\\/]|$)|[\\/~]|[a-z]:[\\/])/i;
const FILE_RE = /\.(?:whl|tar\.gz|tgz|zip|tar\.bz2|tar\.xz|tar|egg)$/i;
const SDIST_RE = /\.(?:tar\.gz|tgz|zip|tar\.bz2|tar\.xz|tar)$/i;

/**
 * Parses a requirement as pip, uv and poetry accept it: "requests", "requests==2.31",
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
}

export interface PypiProject {
  name: string;
  /** PEP 792: active, archived, quarantined or deprecated. */
  status?: string;
  statusReason?: string;
  releases: Record<string, PypiRelease>;
}

interface SimpleFile {
  filename?: string;
  'upload-time'?: string;
  'requires-python'?: string | null;
  yanked?: boolean | string;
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

  const releases: Record<string, PypiRelease> = {};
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
  platform: NodeJS.Platform;
  arch: string;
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
  if (plat === 'any') return true;
  const arch = ARCH[env.arch];
  if (!arch) return false;
  if (env.platform === 'win32') return arch.win.includes(plat);
  if (env.platform === 'darwin') {
    const m = /^macosx_\d+_\d+_(.+)$/.exec(plat);
    return m !== null && arch.mac.includes(m[1]!);
  }
  if (env.platform === 'linux') {
    const m = /^(?:manylinux(?:1|2010|2014|_\d+_\d+)|musllinux_\d+_\d+|linux)_(.+)$/.exec(plat);
    return m !== null && arch.linux.includes(m[1]!);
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
    const cooldownMs = ctx.policy.versionCooldownHours * HOUR;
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
    return facts;
  }

  return {
    ecosystem: 'pypi',
    popularNames: PYPI_POPULAR,
    parseSpec: parsePypiSpec,
    lookup,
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
        default:
          throw new Error(`${client} does not install Python packages`);
      }
    },
  };
}
