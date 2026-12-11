/**
 * Reads the packages a project's lockfiles pin, for `pkgsniff audit`. Only packages that come
 * from the public registries count: workspace members, links, local paths, git and URL sources
 * are left out, because OSV knows nothing about them and their names may belong to someone else
 * on the registry.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { parseToml, tableAt, type TomlTable, type TomlValue } from '../toml.js';

export type LockEcosystem = 'npm' | 'pypi' | 'crates';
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
];

/** requirements.txt, requirements-dev.txt, requirements_test.txt, ... */
const REQUIREMENTS_RE = /^requirements[\w.-]*\.txt$/i;

type Pin = [name: string, version: string];
type Reader = (text: string, base: string) => Pin[];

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
};

const baseName = (fileName: string): string => fileName.split(/[\\/]/).pop() ?? fileName;

function formatOf(base: string): { ecosystem: LockEcosystem; read: Reader } | undefined {
  if (Object.hasOwn(FORMATS, base)) return FORMATS[base];
  if (REQUIREMENTS_RE.test(base)) return { ecosystem: 'pypi', read: readRequirements };
  return undefined;
}

/** Which ecosystem a lockfile belongs to, from its file name; undefined if not a lockfile pkgsniff reads. */
export function lockfileEcosystem(fileName: string): LockEcosystem | undefined {
  return formatOf(baseName(fileName))?.ecosystem;
}

/**
 * The registry packages a lockfile pins (deduplicated name@version).
 * Throws Error with a clear message if the text can't be read.
 */
export function parseLockfile(fileName: string, text: string): LockedPackage[] {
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
  const seen = new Map<string, LockedPackage>();
  for (const [name, version] of format.read(text.replace(/^\uFEFF/, ''), base)) {
    const key = `${name}\0${version}`;
    if (!seen.has(key)) seen.set(key, { ecosystem: format.ecosystem, name, version });
  }
  return [...seen.values()];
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

/** npm-protocol registries (npmjs, yarnpkg, mirrors, Artifactory, Nexus...) all serve <name>/-/<file>.tgz. */
const isRegistryTarball = (url: string): boolean => /^https?:\/\//i.test(url) && url.includes('/-/');

function npmPin(out: Pin[], name: string, version: unknown): void {
  if (typeof version === 'string' && NPM_NAME_RE.test(name) && SEMVER_RE.test(version)) out.push([name, version]);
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

function tomlPin(out: Pin[], pkg: TomlTable): void {
  const { name, version } = pkg;
  if (typeof name === 'string' && typeof version === 'string' && name !== '' && version !== '') {
    out.push([name, version]);
  }
}

// ---------------------------------------------------------------------------------------------
// npm: package-lock.json / npm-shrinkwrap.json

function readPackageLock(text: string, base: string): Pin[] {
  const doc = readJson(text, base);
  const out: Pin[] = [];
  const fromRegistry = (resolved: unknown) => typeof resolved !== 'string' || isRegistryTarball(resolved);

  // lockfileVersion 2 and 3: a flat map keyed by install path.
  const packages = doc['packages'];
  if (isObject(packages)) {
    for (const [key, entry] of Object.entries(packages)) {
      const at = key.lastIndexOf('node_modules/');
      // "" is the project itself and keys outside node_modules are workspace folders.
      if (at < 0 || (at > 0 && key[at - 1] !== '/') || !isObject(entry) || entry['link'] === true) continue;
      if (!fromRegistry(entry['resolved'])) continue;
      // An alias ("str-cjs": "npm:string-width@4") is stored under the alias with the real name inside.
      const name = typeof entry['name'] === 'string' ? entry['name'] : key.slice(at + 'node_modules/'.length);
      npmPin(out, name, entry['version']);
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
      if (fromRegistry(entry['resolved'])) npmPin(out, name, version);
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

/** Registry packages have an integrity hash; git, directory and local tarball ones don't. */
function pnpmRegistryResolution(resolution: string): boolean {
  if (/\b(?:type|directory|repo|commit|path):/.test(resolution)) return false;
  const tarball = /\btarball:\s*['"]?([^\s,}'"]+)/.exec(resolution)?.[1];
  return tarball === undefined || isRegistryTarball(tarball);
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

function readPnpmLock(text: string, base: string): Pin[] {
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

  const out: Pin[] = [];
  for (const { key, body } of entries) {
    const pin = pnpmKeyPin(key, major);
    if (!pin) continue;
    // The resolution line, plus its nested lines if it is written as a block.
    const start = body.findIndex((l) => /^\s*resolution:/.test(l));
    if (start >= 0) {
      const indentOf = (l: string) => l.length - l.trimStart().length;
      const own = indentOf(body[start]!);
      let resolution = body[start]!;
      for (let i = start + 1; i < body.length && indentOf(body[i]!) > own; i++) resolution += ` ${body[i]!.trim()}`;
      if (!pnpmRegistryResolution(resolution)) continue;
    }
    npmPin(out, pin[0], pin[1]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// npm: yarn.lock (classic v1 and Berry v2+)

const unquote = (s: string): string =>
  s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s;

/** The npm package a Berry resolution points to: "a@npm:1.0.0", or the npm package inside a patch: one. */
function berryPin(resolution: string, inPatch = false): Pin | undefined {
  const spec = splitAt(resolution);
  if (!spec) return undefined;
  const [name, range] = spec;
  if (range.startsWith('npm:')) return [name, range.slice(4).split('::')[0]!]; // "::__archiveUrl=..." is metadata
  if (range.startsWith('patch:')) {
    // patch:<package, URL-encoded>#<patch file>, e.g. patch:resolve@npm%3A1.22.1#~builtin<compat/resolve>
    let inner: string;
    try {
      inner = decodeURIComponent(range.slice(6).split('#')[0]!);
    } catch {
      return undefined;
    }
    return berryPin(inner, true);
  }
  // Old Berry patches wrap a bare "name@1.2.3"; at the top level a bare version never occurs.
  if (inPatch && SEMVER_RE.test(range)) return [name, range];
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

function readYarnLock(text: string, base: string): Pin[] {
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

  const out: Pin[] = [];
  const berry = entries.some((e) => e.header === '__metadata');
  for (const { header, fields } of entries) {
    if (berry) {
      if (header === '__metadata') continue;
      const resolution = fields.get('resolution');
      const pin = resolution === undefined ? undefined : berryPin(resolution);
      if (pin) npmPin(out, pin[0], pin[1]);
      continue;
    }
    const spec = classicSpec(header);
    if (!spec) continue;
    const resolved = fields.get('resolved');
    // Without "resolved" (file: folders), only a plain semver range or tag means the registry.
    const registry = resolved !== undefined ? isRegistryTarball(resolved) : !/[:/]/.test(spec[1]);
    if (registry) npmPin(out, spec[0], fields.get('version'));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// npm: bun.lock (JSON with trailing commas)

/** Drops comments and trailing commas outside strings, so JSON.parse can read JSONC. */
function stripJsonc(text: string): string {
  const STRING = '"(?:[^"\\\\]|\\\\.)*"';
  return text
    .replace(new RegExp(`${STRING}|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, 'g'), (m) => (m.startsWith('"') ? m : ''))
    .replace(new RegExp(`${STRING}|,(\\s*[}\\]])`, 'g'), (m, close: string | undefined) => close ?? m);
}

function readBunLock(text: string, base: string): Pin[] {
  const doc = readJson(stripJsonc(text), base);
  const packages = doc['packages'];
  if (packages === undefined) return [];
  if (!isObject(packages)) throw new Error(`${base} could not be read: "packages" is not an object.`);
  const out: Pin[] = [];
  // "key": ["name@1.2.3", "<registry or ''>", {...}, "sha512-..."]; others are name@workspace:, @github:, @file:...
  for (const entry of Object.values(packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
    const spec = splitAt(entry[0]);
    if (spec) npmPin(out, spec[0], spec[1]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// PyPI

const PYPI_INDEX_RE = /^https?:\/\/(?:pypi\.org|pypi\.python\.org)\/(?:simple|pypi)\/?$/i;

function readPoetryLock(text: string, base: string): Pin[] {
  const out: Pin[] = [];
  for (const pkg of tomlPackages(text, base)) {
    // PyPI packages have no [package.source]; git, directory, file, url and private (legacy) indexes do.
    const source = tableAt(pkg, 'source');
    const url = source?.['url'];
    if (source && !(source['type'] === 'legacy' && typeof url === 'string' && PYPI_INDEX_RE.test(url))) continue;
    tomlPin(out, pkg);
  }
  return out;
}

function readUvLock(text: string, base: string): Pin[] {
  const out: Pin[] = [];
  for (const pkg of tomlPackages(text, base)) {
    // source = { registry = "https://pypi.org/simple" }; editable, virtual, directory, path, git and url aren't.
    if (typeof tableAt(pkg, 'source')?.['registry'] === 'string') tomlPin(out, pkg);
  }
  return out;
}

function readPipfileLock(text: string, base: string): Pin[] {
  const doc = readJson(text, base);
  const out: Pin[] = [];
  // "default" and "develop", plus any custom package categories (pipenv 2022.10+); _meta isn't one.
  for (const [group, deps] of Object.entries(doc)) {
    if (group === '_meta' || !isObject(deps)) continue;
    for (const [name, entry] of Object.entries(deps)) {
      if (!isObject(entry) || ['git', 'path', 'file'].some((k) => Object.hasOwn(entry, k))) continue;
      const version = entry['version'];
      const pinned = typeof version === 'string' ? /^===?\s*([^\s,;*]+)$/.exec(version.trim())?.[1] : undefined;
      if (pinned !== undefined) out.push([name, pinned]);
    }
  }
  return out;
}

/** pip's comment rule: # at the start of a line or after whitespace ("#egg=" in a URL is not one). */
const COMMENT_RE = /(?:^|\s)#.*$/;
/** name, optional [extras], == or ===, one exact version (no "*", no second specifier). */
const PINNED_RE = /^([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)\s*(?:\[[^\]]*\])?\s*===?\s*([a-z0-9][a-z0-9.+!_-]*)$/i;

function readRequirements(text: string): Pin[] {
  const out: Pin[] = [];
  const read = (line: string) => {
    // Drop the comment, then environment markers, then per-requirement options such as --hash.
    const req = line.replace(COMMENT_RE, '').split(';')[0]!.replace(/\s-.*$/, '').trim();
    if (req === '' || req.startsWith('-')) return; // -r, -c, -e, --index-url, ...
    const m = PINNED_RE.exec(req);
    if (m) out.push([m[1]!, m[2]!]);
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
  return out;
}

// ---------------------------------------------------------------------------------------------
// crates.io: Cargo.lock

const CRATES_IO_SOURCES = new Set([
  'registry+https://github.com/rust-lang/crates.io-index',
  'sparse+https://index.crates.io/',
]);

function readCargoLock(text: string, base: string): Pin[] {
  const out: Pin[] = [];
  // Workspace crates have no source; git and other registries have a different one.
  for (const pkg of tomlPackages(text, base)) {
    const source = pkg['source'];
    if (typeof source === 'string' && CRATES_IO_SOURCES.has(source)) tomlPin(out, pkg);
  }
  return out;
}
