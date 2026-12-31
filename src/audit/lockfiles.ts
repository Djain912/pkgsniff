/**
 * Reads the packages a project's lockfiles pin, for `pkgsniff audit`. Only packages that come
 * from the public registries count: workspace members, links, local paths, git and URL sources
 * are left out, because OSV knows nothing about them and their names may belong to someone else
 * on the registry.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { goPrivateMatch, goPrivatePatterns } from '../private-names.js';
import { parseToml, tableAt, type TomlTable, type TomlValue } from '../toml.js';

export type LockEcosystem = 'npm' | 'pypi' | 'crates' | 'rubygems' | 'go';
export interface LockedPackage {
  ecosystem: LockEcosystem;
  name: string;
  version: string;
}

/**
 * Lockfile names looked for in a folder, most specific first.
 * Within an ecosystem the order follows src/detect.ts (and npm-shrinkwrap.json wins over
 * package-lock.json, as in npm); requirements.txt pins the least of the Python files.
 */
export const LOCKFILE_NAMES: readonly string[] = [
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'uv.lock',
  'poetry.lock',
  'Pipfile.lock',
  'requirements.txt',
  'Cargo.lock',
  'Gemfile.lock',
  'gems.locked',
  'go.sum',
];

/** requirements.txt, requirements-dev.txt, requirements_test.txt, ... */
const REQUIREMENTS_RE = /^requirements[\w.-]*\.txt$/i;

type Pin = [name: string, version: string];
interface Found {
  pins: Pin[];
  /** Valid pins left out because their source isn't a known public registry. */
  skipped: Set<string>;
}

/** Whether a lockfile entry with no registry of its own comes from the public registry. */
export interface LockfileDefaults {
  /** pnpm: the default registry, from the nearest .npmrc, is the public one. */
  npmPublic: boolean;
  /** Bun: the default registry, from bunfig.toml (or .npmrc), is the public one. */
  bunPublic: boolean;
}

const ALL_PUBLIC: LockfileDefaults = { npmPublic: true, bunPublic: true };

type Reader = (text: string, base: string, defaults: LockfileDefaults) => Found;
const emptyFound = (): Found => ({ pins: [], skipped: new Set() });

const FORMATS: Record<string, { ecosystem: LockEcosystem; read: Reader }> = {
  'package-lock.json': { ecosystem: 'npm', read: readPackageLock },
  'npm-shrinkwrap.json': { ecosystem: 'npm', read: readPackageLock },
  'pnpm-lock.yaml': { ecosystem: 'npm', read: readPnpmLock },
  'yarn.lock': { ecosystem: 'npm', read: readYarnLock },
  'bun.lock': { ecosystem: 'npm', read: readBunLock },
  'poetry.lock': { ecosystem: 'pypi', read: readPoetryLock },
  'uv.lock': { ecosystem: 'pypi', read: readUvLock },
  'Pipfile.lock': { ecosystem: 'pypi', read: readPipfileLock },
  'Cargo.lock': { ecosystem: 'crates', read: readCargoLock },
  'Gemfile.lock': { ecosystem: 'rubygems', read: readGemfileLock },
  'gems.locked': { ecosystem: 'rubygems', read: readGemfileLock },
  'go.sum': { ecosystem: 'go', read: readGoSum },
};

const baseName = (fileName: string): string => fileName.split(/[\\/]/).pop() ?? fileName;

function formatOf(base: string): { ecosystem: LockEcosystem; read: Reader } | undefined {
  if (Object.hasOwn(FORMATS, base)) return FORMATS[base];
  if (REQUIREMENTS_RE.test(base)) return { ecosystem: 'pypi', read: readRequirements };
  // Gemfile.next.lock, gemfiles/rails_7.gemfile.lock: the locks of other Gemfiles.
  if (/^(?:.+\.gemfile|gemfile\..+)\.lock$/i.test(base)) return FORMATS['Gemfile.lock'];
  return undefined;
}

/** Which ecosystem a lockfile belongs to, from its file name; undefined if not a lockfile pkgsniff reads. */
export function lockfileEcosystem(fileName: string): LockEcosystem | undefined {
  return formatOf(baseName(fileName))?.ecosystem;
}

export interface LockfileScan {
  packages: LockedPackage[];
  /** Pinned packages left out because their source is not a known public registry, or was not recorded. */
  sourceSkipped: number;
}

/**
 * Reads a lockfile and keeps only packages explicitly from a public registry. Lockfiles can
 * name internal packages from private registries; sending those names to OSV.dev would leak
 * them, so a missing or non-public source is skipped rather than assumed public.
 */
export function scanLockfile(fileName: string, text: string, defaults: LockfileDefaults = ALL_PUBLIC): LockfileScan {
  const base = baseName(fileName);
  const format = formatOf(base);
  if (!format) {
    if (base === 'bun.lockb') {
      throw new Error(
        "bun.lockb is a binary lockfile pkgsniff can't read. " +
          'Bun 1.2+ writes a text bun.lock: run "bun install --save-text-lockfile".',
      );
    }
    throw new Error(`${base} is not a lockfile pkgsniff can read.`);
  }
  const read = format.read(text.replace(/^\uFEFF/, ''), base, defaults);
  const seen = new Map<string, LockedPackage>();
  for (const [name, version] of read.pins) {
    const key = `${name}\0${version}`;
    if (!seen.has(key)) seen.set(key, { ecosystem: format.ecosystem, name, version });
  }
  let sourceSkipped = 0;
  for (const key of read.skipped) if (!seen.has(key)) sourceSkipped++;
  return { packages: [...seen.values()], sourceSkipped };
}

/**
 * The public-registry packages a lockfile pins (deduplicated name@version).
 * Throws Error with a clear message if the text can't be read.
 */
export function parseLockfile(fileName: string, text: string): LockedPackage[] {
  return scanLockfile(fileName, text).packages;
}

const readFileText = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

/** From the lines "registry=<url>" of an .npmrc: whether the default registry is the public one; undefined if unset. */
function npmrcDefaultPublic(text: string): boolean | undefined {
  let result: boolean | undefined;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*registry\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#;]+))/i.exec(line);
    if (!m) continue;
    result = isPublicNpmRegistry(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return result;
}

/** The default npm registry, from the nearest .npmrc in `dir` or a parent folder. */
function npmDefaultPublic(dir: string): boolean {
  let current = path.resolve(dir);
  const { root } = path.parse(current);
  for (;;) {
    const text = readFileText(path.join(current, '.npmrc'));
    if (text !== undefined) {
      const value = npmrcDefaultPublic(text);
      if (value !== undefined) return value;
    }
    if (current === root || path.dirname(current) === current) break;
    current = path.dirname(current);
  }
  return true;
}

/** Bun's default registry from bunfig.toml; undefined when it does not set one. */
function bunDefaultPublic(dir: string): boolean | undefined {
  const text = readFileText(path.join(dir, 'bunfig.toml'));
  if (text === undefined) return undefined;
  let doc: TomlTable;
  try {
    doc = parseToml(text);
  } catch {
    return false; // unreadable config: don't assume the public registry
  }
  const registry = tableAt(doc, 'install')?.['registry'];
  return registry === undefined ? undefined : typeof registry === 'string' && isPublicNpmRegistry(registry);
}

/** Reads the local registry config that decides what blank lockfile sources point at. */
export function lockfileDefaultsFor(dir: string): LockfileDefaults {
  const npmPublic = npmDefaultPublic(dir);
  return { npmPublic, bunPublic: bunDefaultPublic(dir) ?? npmPublic };
}

/**
 * Lockfiles present directly in `dir` (absolute paths), in LOCKFILE_NAMES order.
 * Other requirements*.txt files (requirements-dev.txt, ...) follow requirements.txt, sorted by name.
 */
export function findLockfiles(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() || e.isSymbolicLink())
      .map((e) => e.name);
  } catch {
    return [];
  }
  const present = new Set(names);
  const moreRequirements = names.filter((n) => n !== 'requirements.txt' && REQUIREMENTS_RE.test(n)).sort();
  const found: string[] = [];
  for (const name of LOCKFILE_NAMES) {
    if (present.has(name)) found.push(path.resolve(dir, name));
    if (name === 'requirements.txt') for (const extra of moreRequirements) found.push(path.resolve(dir, extra));
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Shared helpers

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTomlTable = (v: TomlValue | undefined): v is TomlTable =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Exact npm versions only: ranges, tags, URLs and git specs never match. */
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NPM_NAME_RE = /^(?:@[^\s/@]+\/)?[^\s/@:]+$/;

const NPM_PUBLIC_REGISTRIES: ReadonlySet<string> = new Set(['registry.npmjs.org', 'registry.yarnpkg.com']);
const PYPI_PUBLIC_REGISTRIES: ReadonlySet<string> = new Set([
  'pypi.org',
  'pypi.python.org',
  'files.pythonhosted.org',
  'download.pytorch.org',
]);

/** An HTTPS URL on one of the public hosts for this ecosystem, with no userinfo or custom port. */
function publicRegistryUrl(raw: string, hosts: ReadonlySet<string>): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return undefined;
  return hosts.has(url.hostname.toLowerCase()) ? url : undefined;
}

const isPublicNpmTarball = (raw: string): boolean => publicRegistryUrl(raw, NPM_PUBLIC_REGISTRIES)?.pathname.includes('/-/') === true;
const isPublicNpmRegistry = (raw: string): boolean => publicRegistryUrl(raw, NPM_PUBLIC_REGISTRIES) !== undefined;
const isPublicPypiIndex = (raw: string): boolean => publicRegistryUrl(raw, PYPI_PUBLIC_REGISTRIES) !== undefined;

function npmPin(out: Found, name: string, version: unknown, sourcePublic: boolean): void {
  if (typeof version !== 'string' || !NPM_NAME_RE.test(name) || !SEMVER_RE.test(version)) return;
  if (sourcePublic) out.pins.push([name, version]);
  else out.skipped.add(`${name}\0${version}`);
}

/** Splits "name@range" at the @ after the name ("@scope/name@1.0.0" keeps its scope). */
function splitAt(spec: string): Pin | undefined {
  const at = spec.indexOf('@', 1);
  return at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : undefined;
}

function readJson(text: string, base: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(`${base} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(doc)) throw new Error(`${base} should hold a JSON object.`);
  return doc;
}

/** The [[package]] tables of a TOML lockfile (poetry.lock, uv.lock, Cargo.lock). */
function tomlPackages(text: string, base: string): TomlTable[] {
  let doc: TomlTable;
  try {
    doc = parseToml(text);
  } catch (err) {
    throw new Error(`${base} could not be read: ${(err as Error).message}`);
  }
  const list = doc['package'];
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error(`${base} could not be read: "package" is not a list of tables.`);
  return list.filter(isTomlTable);
}

function tomlPin(out: Found, pkg: TomlTable, sourcePublic: boolean): void {
  const { name, version } = pkg;
  if (typeof name === 'string' && typeof version === 'string' && name !== '' && version !== '') {
    if (sourcePublic) out.pins.push([name, version]);
    else out.skipped.add(`${name}\0${version}`);
  }
}

// ---------------------------------------------------------------------------------------------
// npm: package-lock.json / npm-shrinkwrap.json

function readPackageLock(text: string, base: string): Found {
  const doc = readJson(text, base);
  const out = emptyFound();
  const fromPublicRegistry = (resolved: unknown) => typeof resolved === 'string' && isPublicNpmTarball(resolved);

  // lockfileVersion 2 and 3: a flat map keyed by install path.
  const packages = doc['packages'];
  if (isObject(packages)) {
    for (const [key, entry] of Object.entries(packages)) {
      const at = key.lastIndexOf('node_modules/');
      // "" is the project itself and keys outside node_modules are workspace folders.
      if (at < 0 || (at > 0 && key[at - 1] !== '/') || !isObject(entry) || entry['link'] === true) continue;
      // An alias ("str-cjs": "npm:string-width@4") is stored under the alias with the real name inside.
      const name = typeof entry['name'] === 'string' ? entry['name'] : key.slice(at + 'node_modules/'.length);
      // Bundled and source-less entries have no resolved URL, so their registry can't be verified.
      npmPin(out, name, entry['version'], fromPublicRegistry(entry['resolved']));
    }
    return out;
  }

  // lockfileVersion 1: nested "dependencies", where version holds the spec for git, file and URL sources.
  const walk = (deps: unknown) => {
    if (!isObject(deps)) return;
    for (const [key, entry] of Object.entries(deps)) {
      if (!isObject(entry)) continue;
      let name = key;
      let version = entry['version'];
      if (typeof version === 'string' && version.startsWith('npm:')) {
        const real = splitAt(version.slice(4));
        if (real) [name, version] = real;
      }
      npmPin(out, name, version, fromPublicRegistry(entry['resolved']));
      walk(entry['dependencies']);
    }
  };
  walk(doc['dependencies']);
  return out;
}

// ---------------------------------------------------------------------------------------------
// npm: pnpm-lock.yaml (v5, v6, v9), read line by line

/** A mapping key from a block-YAML line: plain, 'single' or "double" quoted. */
function yamlKey(line: string, explicit: boolean): string | undefined {
  const end = explicit ? '$' : ':(?:\\s|$)';
  const single = new RegExp(`^'((?:[^']|'')*)'\\s*${end}`).exec(line);
  if (single) return single[1]!.replace(/''/g, "'");
  const double = new RegExp(`^"((?:[^"\\\\]|\\\\.)*)"\\s*${end}`).exec(line);
  if (double) return double[1]!.replace(/\\(.)/g, '$1');
  if (explicit) return line.trim();
  return /^(.*?):(?:\s|$)/.exec(line)?.[1]?.trim();
}

/**
 * Registry packages have an integrity hash; git, directory and local tarball ones don't.
 * True means a public registry, false a non-public tarball, undefined a non-registry source.
 */
function pnpmRegistryResolution(resolution: string, npmPublic: boolean): boolean | undefined {
  if (/\b(?:type|directory|repo|commit|path):/.test(resolution)) return undefined;
  const tarball = /\btarball:\s*['"]?([^\s,}'"]+)/.exec(resolution)?.[1];
  // An integrity-only resolution has no tarball URL: the package came from the default registry.
  return tarball === undefined ? npmPublic : isPublicNpmTarball(tarball);
}

/**
 * name and version from a key under packages:, peer suffix dropped:
 * v5 "/foo/1.2.3_react@18.2.0", v6 "/@s/foo@1.2.3(react@18.2.0)", v9 "@s/foo@1.2.3".
 */
function pnpmKeyPin(key: string, major: number): Pin | undefined {
  let k = key;
  if (k.startsWith('/')) k = k.slice(1);
  else if (major < 9) return undefined; // before v9 only registry keys start with "/"
  const nameStart = k.startsWith('@') ? k.indexOf('/') + 1 : 0;
  if (k.startsWith('@') && nameStart === 0) return undefined;
  const sep = k.slice(nameStart).search(/[/@]/);
  if (sep <= 0) return undefined;
  const name = k.slice(0, nameStart + sep);
  const version = k.slice(nameStart + sep + 1).replace(/[(_].*$/, '');
  return [name, version];
}

function readPnpmLock(text: string, base: string, defaults: LockfileDefaults): Found {
  const lines = text.split(/\r?\n/);
  let major: number | undefined;
  const entries: Array<{ key: string; body: string[] }> = [];
  let inPackages = false;
  let keyIndent = -1;
  let entry: { key: string; body: string[] } | undefined;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) {
      const version = /^lockfileVersion:\s*['"]?(\d+)/.exec(raw);
      if (version && major === undefined) major = Number(version[1]);
      // Only packages: holds one entry per package; v9's snapshots: repeats the keys with peer suffixes.
      inPackages = /^packages:\s*$/.test(raw);
      keyIndent = -1;
      entry = undefined;
      continue;
    }
    if (!inPackages) continue;
    if (keyIndent < 0) keyIndent = indent;
    if (indent === keyIndent) {
      // Keys over 1024 characters (long v6 peer suffixes) are written as "? key" then ":".
      if (trimmed === ':' || trimmed.startsWith(': ')) continue;
      const explicit = trimmed.startsWith('? ');
      const key = yamlKey(explicit ? trimmed.slice(2) : trimmed, explicit);
      entry = key === undefined ? undefined : { key, body: [] };
      if (entry) entries.push(entry);
    } else if (indent > keyIndent && entry) {
      entry.body.push(raw);
    }
  }
  if (major === undefined) throw new Error(`${base} has no lockfileVersion: it is not a pnpm lockfile.`);

  const out = emptyFound();
  for (const { key, body } of entries) {
    const pin = pnpmKeyPin(key, major);
    if (!pin) continue;
    // The resolution line, plus its nested lines if it is written as a block.
    const start = body.findIndex((l) => /^\s*resolution:/.test(l));
    let sourcePublic = false; // a registry-keyed package without a resolution cannot be verified
    if (start >= 0) {
      const indentOf = (l: string) => l.length - l.trimStart().length;
      const own = indentOf(body[start]!);
      let resolution = body[start]!;
      for (let i = start + 1; i < body.length && indentOf(body[i]!) > own; i++) resolution += ` ${body[i]!.trim()}`;
      const registry = pnpmRegistryResolution(resolution, defaults.npmPublic);
      if (registry === undefined) continue;
      sourcePublic = registry;
    }
    npmPin(out, pin[0], pin[1], sourcePublic);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// npm: yarn.lock (classic v1 and Berry v2+)

const unquote = (s: string): string =>
  s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s;

interface BerryPin {
  pin: Pin;
  sourcePublic: boolean;
}

/** __archiveUrl is Berry's record of a non-default registry tarball. */
function berryParamsPublic(params: string[]): boolean {
  for (const param of params) {
    for (const pair of param.split('&')) {
      const eq = pair.indexOf('=');
      if ((eq < 0 ? pair : pair.slice(0, eq)) !== '__archiveUrl') continue;
      if (eq < 0) return false;
      let archive: string;
      try {
        archive = decodeURIComponent(pair.slice(eq + 1));
      } catch {
        return false;
      }
      if (!isPublicNpmTarball(archive)) return false;
    }
  }
  return true;
}

/** The npm package a Berry resolution points to: "a@npm:1.0.0", or the npm package inside a patch: one. */
function berryPin(resolution: string, inPatch = false): BerryPin | undefined {
  const parts = resolution.split('::');
  const spec = splitAt(parts[0]!);
  if (!spec) return undefined;
  const [name, range] = spec;
  const sourcePublic = berryParamsPublic(parts.slice(1));
  if (range.startsWith('npm:')) return { pin: [name, range.slice(4)], sourcePublic };
  if (range.startsWith('patch:')) {
    // patch:<package, URL-encoded>#<patch file>, e.g. patch:resolve@npm%3A1.22.1#~builtin<compat/resolve>
    let inner: string;
    try {
      inner = decodeURIComponent(range.slice(6).split('#')[0]!);
    } catch {
      return undefined;
    }
    const patched = berryPin(inner, true);
    return patched && { pin: patched.pin, sourcePublic: sourcePublic && patched.sourcePublic };
  }
  // Old Berry patches wrap a bare "name@1.2.3"; at the top level a bare version never occurs.
  if (inPatch && SEMVER_RE.test(range)) return { pin: [name, range], sourcePublic };
  return undefined; // workspace:, link:, portal:, file:, exec:, git and http sources
}

/** The npm package a classic header names; aliases ("a@npm:b@^1") give the real name. */
function classicSpec(header: string): Pin | undefined {
  const first = /^\s*("(?:[^"\\]|\\.)*"|[^,]+)/.exec(header)?.[1];
  if (first === undefined) return undefined;
  const spec = splitAt(unquote(first.trim()));
  if (!spec) return undefined;
  const range = spec[1];
  if (!range.startsWith('npm:')) return spec;
  const real = range.slice(4);
  return splitAt(real) ?? [real, ''];
}

function readYarnLock(text: string, base: string): Found {
  const lines = text.split(/\r?\n/);
  const entries: Array<{ header: string; fields: Map<string, string> }> = [];
  let entry: { header: string; fields: Map<string, string> } | undefined;

  for (const [i, raw] of lines.entries()) {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(raw)) {
      // Berry writes keys over 1024 characters as "? key" then ":" on the next line.
      if (trimmed === ':') continue;
      let header: string | undefined;
      if (trimmed.startsWith('? ')) header = trimmed.slice(2);
      else if (trimmed.endsWith(':')) header = trimmed.slice(0, -1);
      if (header === undefined) {
        throw new Error(`${base} could not be read: unexpected text on line ${i + 1} (a merge conflict?).`);
      }
      entry = { header, fields: new Map() };
      entries.push(entry);
      continue;
    }
    // Only the entry's own fields matter, not its nested dependency lists.
    const field = /^ {2}([\w-]+):?\s+(.+)$/.exec(raw);
    if (field && entry && !entry.fields.has(field[1]!)) entry.fields.set(field[1]!, unquote(field[2]!.trim()));
  }

  const out = emptyFound();
  const berry = entries.some((e) => e.header === '__metadata');
  for (const { header, fields } of entries) {
    if (berry) {
      if (header === '__metadata') continue;
      const resolution = fields.get('resolution');
      const pin = resolution === undefined ? undefined : berryPin(resolution);
      if (pin) npmPin(out, pin.pin[0], pin.pin[1], pin.sourcePublic);
      continue;
    }
    const spec = classicSpec(header);
    if (!spec) continue;
    const resolved = fields.get('resolved');
    // A missing resolved URL is a workspace/link entry or unverifiable source: never assume public.
    const sourcePublic = resolved !== undefined && isPublicNpmTarball(resolved);
    npmPin(out, spec[0], fields.get('version'), sourcePublic);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// npm: bun.lock (JSON with trailing commas)

/** Drops comments and trailing commas outside strings, so JSON.parse can read JSONC. */
export function stripJsonc(text: string): string {
  const STRING = '"(?:[^"\\\\]|\\\\.)*"';
  return text
    .replace(new RegExp(`${STRING}|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, 'g'), (m) => (m.startsWith('"') ? m : ''))
    .replace(new RegExp(`${STRING}|,(\\s*[}\\]])`, 'g'), (m, close: string | undefined) => close ?? m);
}

function readBunLock(text: string, base: string, defaults: LockfileDefaults): Found {
  const doc = readJson(stripJsonc(text), base);
  const packages = doc['packages'];
  if (packages === undefined) return emptyFound();
  if (!isObject(packages)) throw new Error(`${base} could not be read: "packages" is not an object.`);
  const out = emptyFound();
  // "key": ["name@1.2.3", "<registry or ''>", {...}, "sha512-..."]; others are name@workspace:, @github:, @file:...
  for (const entry of Object.values(packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
    const spec = splitAt(entry[0]);
    if (!spec) continue;
    const registry = entry[1];
    // "" means the default registry from bunfig.toml or .npmrc, not necessarily the public one.
    const sourcePublic = typeof registry === 'string' && (registry === '' ? defaults.bunPublic : isPublicNpmRegistry(registry));
    npmPin(out, spec[0], spec[1], sourcePublic);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// PyPI

function readPoetryLock(text: string, base: string): Found {
  const out = emptyFound();
  for (const pkg of tomlPackages(text, base)) {
    // PyPI packages have no [package.source]; git, directory, file, url and private (legacy) indexes do.
    const source = tableAt(pkg, 'source');
    const url = source?.['url'];
    const fromPublicIndex = !source || (source['type'] === 'legacy' && typeof url === 'string' && isPublicPypiIndex(url));
    tomlPin(out, pkg, fromPublicIndex);
  }
  return out;
}

function readUvLock(text: string, base: string): Found {
  const out = emptyFound();
  for (const pkg of tomlPackages(text, base)) {
    // source = { registry = "https://pypi.org/simple" }; editable, virtual, directory, path, git and url aren't.
    const registry = tableAt(pkg, 'source')?.['registry'];
    tomlPin(out, pkg, typeof registry === 'string' && isPublicPypiIndex(registry));
  }
  return out;
}

/** Pipfile source names are resolved through _meta.sources; no index means Pipenv's default PyPI. */
function pipfileRegistryIsPublic(entry: Record<string, unknown>, sources: ReadonlyMap<string, string>): boolean {
  const index = entry['index'];
  if (index !== undefined) {
    if (typeof index !== 'string' || index.trim() === '') return false;
    const url = sources.get(index.trim().toLowerCase());
    return url !== undefined && isPublicPypiIndex(url);
  }
  const pypi = sources.get('pypi');
  return pypi === undefined || isPublicPypiIndex(pypi);
}

function readPipfileLock(text: string, base: string): Found {
  const doc = readJson(text, base);
  const out = emptyFound();
  const sources = new Map<string, string>();
  const meta = doc['_meta'];
  if (isObject(meta) && Array.isArray(meta['sources'])) {
    for (const source of meta['sources']) {
      if (isObject(source) && typeof source['name'] === 'string' && typeof source['url'] === 'string') {
        sources.set(source['name'].trim().toLowerCase(), source['url']);
      }
    }
  }
  // "default" and "develop", plus any custom package categories (pipenv 2022.10+); _meta isn't one.
  for (const [group, deps] of Object.entries(doc)) {
    if (group === '_meta' || !isObject(deps)) continue;
    for (const [name, entry] of Object.entries(deps)) {
      if (!isObject(entry)) continue;
      const version = entry['version'];
      const pinned = typeof version === 'string' ? /^===?\s*([^\s,;*]+)$/.exec(version.trim())?.[1] : undefined;
      if (pinned === undefined) continue;
      const nonRegistry = ['git', 'path', 'file'].some((k) => Object.hasOwn(entry, k));
      const sourcePublic = !nonRegistry && pipfileRegistryIsPublic(entry, sources);
      if (sourcePublic) out.pins.push([name, pinned]);
      else out.skipped.add(`${name}\0${pinned}`);
    }
  }
  return out;
}

/** pip's comment rule: # at the start of a line or after whitespace ("#egg=" in a URL is not one). */
const COMMENT_RE = /(?:^|\s)#.*$/;
/** name, optional [extras], == or ===, one exact version (no "*", no second specifier). */
const PINNED_RE = /^([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)\s*(?:\[[^\]]*\])?\s*===?\s*([a-z0-9][a-z0-9.+!_-]*)$/i;

const unquoteOption = (value: string): string =>
  value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ? value.slice(1, -1)
    : value;

/** Whether every source-changing option in a requirements option snippet is a public index. */
function requirementsSourceSafe(optionsText: string): { safe: boolean; sawSource: boolean } {
  const tokens = optionsText.trim().split(/\s+/).filter(Boolean);
  let safe = true;
  let sawSource = false;
  const checkIndex = (raw: string | undefined) => {
    sawSource = true;
    if (raw === undefined || !isPublicPypiIndex(unquoteOption(raw))) safe = false;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '--index-url' || token === '-i' || token === '--extra-index-url') {
      checkIndex(tokens[++i]);
    } else if (token.startsWith('--index-url=') || token.startsWith('--extra-index-url=')) {
      checkIndex(token.slice(token.indexOf('=') + 1));
    } else if (token.startsWith('-i') && token.length > 2) {
      checkIndex(token.slice(2).replace(/^=/, ''));
    } else if (token === '--no-index' || token === '--find-links' || token === '-f') {
      sawSource = true;
      safe = false;
    } else if (token.startsWith('--find-links=') || (token.startsWith('-f') && token.length > 2)) {
      sawSource = true;
      safe = false;
    }
  }
  return { safe, sawSource };
}

function readRequirements(text: string): Found {
  const out = emptyFound();
  const records: Array<{ pin: Pin; sourceSafe: boolean }> = [];
  let globalSourceSafe = true;

  const read = (line: string) => {
    const code = line.replace(COMMENT_RE, '').trim();
    if (code === '') return;
    const options = requirementsSourceSafe(code);
    if (code.startsWith('-')) {
      // Option-only lines, such as --index-url or --extra-index-url, apply to the whole file.
      if (options.sawSource && !options.safe) globalSourceSafe = false;
      return;
    }
    // Drop environment markers, then per-requirement options such as --hash.
    const req = code.split(';')[0]!.replace(/\s-.*$/, '').trim();
    if (req === '') return;
    const m = PINNED_RE.exec(req);
    if (m) records.push({ pin: [m[1]!, m[2]!], sourceSafe: options.safe });
  };
  // As pip does: a trailing backslash joins the next line, unless the line is a comment.
  let pending = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.endsWith('\\') && !COMMENT_RE.test(line)) {
      pending += `${line.slice(0, -1)} `;
      continue;
    }
    read(pending + line);
    pending = '';
  }
  if (pending !== '') read(pending);
  for (const { pin, sourceSafe } of records) {
    if (globalSourceSafe && sourceSafe) out.pins.push(pin);
    else out.skipped.add(`${pin[0]}\0${pin[1]}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// crates.io: Cargo.lock

const CRATES_IO_SOURCES = new Set([
  'registry+https://github.com/rust-lang/crates.io-index',
  'sparse+https://index.crates.io/',
]);

function readCargoLock(text: string, base: string): Found {
  const out = emptyFound();
  // Workspace crates have no source; git and other registries have a different one.
  for (const pkg of tomlPackages(text, base)) {
    const source = pkg['source'];
    tomlPin(out, pkg, typeof source === 'string' && CRATES_IO_SOURCES.has(source));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// rubygems.org: Gemfile.lock / gems.locked

/**
 * The gems a Gemfile.lock pins ("    name (version[-platform])" under specs:); only GEM sections whose remotes are
 * all rubygems.org count. A GEM section with no remote holds gems of a Gemfile with no source: local ones.
 */
function readGemfileLock(text: string): Found {
  const out = emptyFound();
  let section = '';
  let remotes = 0;
  let allRubygems = true;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\S/.test(line)) {
      section = line.trim();
      remotes = 0;
      allRubygems = true;
      continue;
    }
    const remote = /^ {2}remote: (\S+)/.exec(line);
    if (remote) {
      remotes++;
      allRubygems &&= /^https:\/\/(?:www\.)?rubygems\.org\/?$/i.test(remote[1]!);
    }
    const spec = /^ {4}([^\s(]+) \(([^)\s]+)\)$/.exec(line);
    if (!spec || !['GEM', 'GIT', 'PATH'].includes(section)) continue;
    // A platform build (nokogiri 1.18.9-x86_64-linux) is that version. Remotes come before the specs.
    const version = spec[2]!.replace(/-.*$/, '');
    if (section === 'GEM' && remotes > 0 && allRubygems) out.pins.push([spec[1]!, version]);
    else out.skipped.add(`${spec[1]}\0${version}`);
  }
  return out;
}

/**
 * go.sum: "<module> <version> h1:..." for each module whose code the build downloads ("<module> <version>/go.mod h1:..."
 * lines only hash a go.mod Go read to pick versions). GOPRIVATE modules aren't on the public proxy, and their names stay here.
 */
function readGoSum(text: string): Found {
  const out = emptyFound();
  const patterns = goPrivatePatterns();
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\S+) (v[^\s/]+) h1:/.exec(line);
    if (!m) continue;
    if (goPrivateMatch(m[1]!, patterns)) out.skipped.add(`${m[1]}\0${m[2]}`);
    else out.pins.push([m[1]!, m[2]!]);
  }
  return out;
}
