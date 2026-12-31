// Finds the registry dependencies a package.json, pyproject.toml, requirements file, Pipfile, Cargo.toml,
// Gemfile or gemspec declares, so the hook can check the ones an edit adds, as build-files.ts does for Java. Only
// dependencies pkgsniff can look up are returned: git, path, URL and workspace ones are left out.

import { crateKey, parseCrateSpec } from '../adapters/crate-spec.js';
import { parseNpmSpec } from '../adapters/npm.js';
import { parseVersion } from '../adapters/pep440.js';
import { isGemfile, isRequirementsFile, REMOTE_SOURCE, sourceFlagProblem } from '../args.js';
import { normalizePypiName, parsePypiSpec } from '../adapters/pypi.js';
import { goModDirectives } from '../adapters/go.js';
import { parseGemSpec, RUBYGEMS_URL } from '../adapters/rubygems.js';
import { parseToml, tableAt, type TomlTable, type TomlValue } from '../toml.js';

export type ManifestKind = 'package.json' | 'pyproject' | 'requirements' | 'pipfile' | 'cargo' | 'gemfile' | 'gomod';

export interface ManifestDependency {
  ecosystem: 'npm' | 'pypi' | 'crates' | 'rubygems' | 'go';
  /** The registry name (the real name for npm aliases and renamed crates). */
  name: string;
  /** The version requirement as written, '' when none. */
  spec: string;
  /** A spec pkgsniff's own parser accepts for this ecosystem, e.g. "lodash@^4.17.0", "requests>=2,<3", "serde@1.0". */
  raw: string;
}

export function manifestKind(filePath: string): ManifestKind | undefined {
  const parts = filePath.toLowerCase().split(/[\\/]/);
  const base = parts.at(-1) ?? '';
  // A package.json under node_modules belongs to an installed package, not to the project.
  if (base === 'package.json') return parts.includes('node_modules') ? undefined : 'package.json';
  if (base === 'pyproject.toml') return 'pyproject';
  if (base === 'pipfile') return 'pipfile';
  if (base === 'cargo.toml') return 'cargo';
  if (base === 'go.mod' || base === 'go.work') return 'gomod';
  if (isGemfile(filePath)) return 'gemfile';
  return isRequirementsFile(filePath) ? 'requirements' : undefined;
}

/** The first candidate `parse` accepts. */
function firstAccepted(parse: (raw: string) => unknown, candidates: string[]): string | undefined {
  for (const raw of candidates) {
    try {
      parse(raw);
      return raw;
    } catch {
      // try the next one
    }
  }
  return undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTable = (v: TomlValue | undefined): v is TomlTable => typeof v === 'object' && v !== null && !Array.isArray(v);

function toml(text: string): TomlTable | undefined {
  try {
    return parseToml(text);
  } catch {
    return undefined;
  }
}

// --- package.json ------------------------------------------------------------------------------

const NPM_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/**
 * Specs that don't come from the registry: protocols (file:, link:, workspace:, portal:, catalog:,
 * patch:, git+, git:, github:, gitlab:, bitbucket:, gist:, http(s):, jsr:, ...), local paths,
 * tarballs and GitHub shorthand (user/repo). Ranges and dist-tags never contain : / or \.
 */
const NPM_NOT_REGISTRY = /[:/\\]|^\.\.?$|\.(?:tgz|tar\.gz|tar)$/i;

function npmDependency(key: string, value: unknown): ManifestDependency | undefined {
  if (typeof value !== 'string') return undefined;
  let name = key;
  let spec = value.trim();
  if (spec.startsWith('npm:')) {
    // An alias, "x": "npm:real@^1": what gets installed is `real`.
    const target = spec.slice(4).trim();
    const at = target.indexOf('@', target.startsWith('@') ? 1 : 0);
    name = at === -1 ? target : target.slice(0, at);
    spec = at === -1 ? '' : target.slice(at + 1).trim();
  }
  if (NPM_NOT_REGISTRY.test(spec)) return undefined;
  const any = spec === '' || spec === '*' || spec === 'latest';
  // A spec npm would reject still names a package worth checking.
  const raw = firstAccepted(parseNpmSpec, any ? [name] : [`${name}@${spec}`, name]);
  return raw === undefined ? undefined : { ecosystem: 'npm', name, spec, raw };
}

/**
 * The package a selector in npm overrides, pnpm overrides or Yarn resolutions names: "foo@^1",
 * "@scope/pkg", pnpm's "parent>child" and Yarn's "parent/(any depth)/child": the child comes last.
 */
function npmSelectorName(key: string): string | undefined {
  // Split at a ">" that starts a package name, not one in a range ("foo@>=1").
  const parts = key.trim().split(/>(?=[@A-Za-z_])/).pop()!.trim().split('/');
  const scoped = parts.length >= 2 && parts[parts.length - 2]!.startsWith('@');
  let text = scoped ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[parts.length - 1]!;
  const at = text.indexOf('@', text.startsWith('@') ? 1 : 0);
  if (at > 0) text = text.slice(0, at); // drop the version selector ("foo@^1")
  return text === '' || text === '.' ? undefined : text;
}

/** Dependencies named in overrides/resolutions trees: keys name packages, string values carry specs. */
function overrideDependencies(entries: Record<string, unknown>, out: ManifestDependency[]): void {
  for (const [key, value] of Object.entries(entries)) {
    if (isObject(value)) {
      for (const [childKey, childValue] of Object.entries(value)) {
        overrideDependencies({ [childKey === '.' ? key : childKey]: childValue }, out);
      }
    } else if (typeof value === 'string') {
      const spec = value.trim();
      if (spec.startsWith('$') || spec === '-') continue; // a reference to a direct dependency, checked there; pnpm's "-" removes one
      const name = npmSelectorName(key);
      if (name === undefined) continue;
      const d = npmDependency(name, spec);
      if (d) out.push(d);
    }
  }
}

/** String specs in an overrides/resolutions tree, for the source check. */
function overrideSpecs(entries: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const value of Object.values(entries)) {
    if (isObject(value)) out.push(...overrideSpecs(value));
    else if (typeof value === 'string') out.push(value.trim());
  }
  return out;
}

function packageJsonDependencies(text: string): ManifestDependency[] | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  if (!isObject(doc)) return undefined;
  const out: ManifestDependency[] = [];
  for (const section of NPM_SECTIONS) {
    const deps = doc[section];
    if (!isObject(deps)) continue;
    for (const [key, value] of Object.entries(deps)) {
      const d = npmDependency(key, value);
      if (d) out.push(d);
    }
  }
  // Transitive swaps: overrides, resolutions, pnpm overrides.
  for (const tree of [doc.overrides, doc.resolutions, isObject(doc.pnpm) ? doc.pnpm.overrides : undefined]) {
    if (isObject(tree)) overrideDependencies(tree, out);
  }
  return out;
}

// --- Python: PEP 508 strings, requirements files, Poetry ---------------------------------------

const PYPI_FILE = /\.(?:whl|tar\.gz|tgz|zip|tar\.bz2|tar\.xz|tar|egg)$/i;
const REQUIREMENT = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[([^\]]*)\])?\s*(.*)$/s;

const extrasOf = (text: string | undefined): string[] =>
  (text ?? '').split(',').map((e) => e.trim()).filter(Boolean);

/**
 * A PyPI dependency. `pep440` is the requirement as PEP 440 specifiers ('' for any version),
 * undefined when it has no equivalent: then the name alone is checked.
 */
function pypiDependency(
  name: string,
  extras: string[],
  spec: string,
  pep440: string | undefined,
): ManifestDependency | undefined {
  const base = extras.length > 0 ? `${name}[${extras.join(',')}]` : name;
  const raw = firstAccepted(parsePypiSpec, [...(pep440 ? [base + pep440] : []), base, name]);
  return raw === undefined ? undefined : { ecosystem: 'pypi', name, spec, raw };
}

/** A PEP 508 requirement, e.g. "requests[socks]>=2; python_version>'3.8'". */
function pep508Dependency(text: string): ManifestDependency | undefined {
  // Markers only say where it gets installed, not what.
  const requirement = (text.split(';')[0] ?? '').trim();
  // name @ url, URLs, paths and archive files don't come from the index.
  if (/[@:/\\]/.test(requirement) || PYPI_FILE.test(requirement)) return undefined;
  const m = REQUIREMENT.exec(requirement);
  if (!m) return undefined;
  let spec = (m[3] ?? '').trim();
  if (spec.startsWith('(') && spec.endsWith(')')) spec = spec.slice(1, -1).trim(); // the old "name (>=1.0)" form
  return pypiDependency(m[1]!, extrasOf(m[2]), spec, spec.replace(/\s+/g, ''));
}

/** A requirements file's lines as pip reads them, comments removed, each split into words. */
function requirementLines(text: string): string[][] {
  // A backslash at the end of a line continues it (long --hash lists), except on comment lines, as pip reads them.
  const lines: string[] = [];
  let pending = '';
  for (let line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const comment = /^\s*#/.test(line);
    if (comment) line = ` ${line}`;
    if (!comment && line.endsWith('\\')) {
      pending += line.slice(0, -1);
      continue;
    }
    lines.push(pending + line);
    pending = '';
  }
  if (pending) lines.push(pending);
  return lines.map((line) => line.replace(/(?:^|\s)#.*$/, '').trim().split(/\s+/)).filter((t) => t[0] !== '');
}

function requirementsDependencies(text: string): ManifestDependency[] {
  const out: ManifestDependency[] = [];
  for (const tokens of requirementLines(text)) {
    // Options start at the first token beginning with "-": a whole option line (-r, -e, --index-url, ...)
    // or per-requirement options after the requirement (--hash=..., --config-settings ...).
    const options = tokens.findIndex((t) => t.startsWith('-'));
    const requirement = tokens.slice(0, options === -1 ? undefined : options).join(' ');
    if (requirement === '') continue;
    const d = pep508Dependency(requirement);
    if (d) out.push(d);
  }
  return out;
}

/** The PEP 440 version that ends a caret or tilde range: `index` goes up by one, the parts after it become 0. */
function bump(release: number[], index: number): string {
  return release.map((n, i) => (i < index ? n : i === index ? n + 1 : 0)).join('.');
}

/**
 * Poetry's version constraints as PEP 440 specifiers: ^1.2.3 is >=1.2.3,<2.0.0, ~1.2.3 is
 * >=1.2.3,<1.3.0 and a bare 1.2.3 is ==1.2.3. Undefined when there's no equivalent (e.g. "1.2 || 1.4").
 */
function poetryToPep440(constraint: string): string | undefined {
  const text = constraint.trim();
  if (text === '' || text === '*') return '';
  if (text.includes('|')) return undefined;
  const parts: string[] = [];
  for (const part of text.split(',')) {
    const p = part.replace(/\s+/g, '');
    const range = /^(\^|~(?!=))(.+)$/.exec(p);
    if (range) {
      const lower = range[2]!;
      const v = parseVersion(lower);
      if (!v || v.epoch !== 0) return undefined;
      const { release } = v;
      let index: number;
      if (range[1] === '^') {
        // The first non-zero part may not change; ^0.0 and ^0 bump the last part given.
        index = release.findIndex((n) => n !== 0);
        if (index === -1) index = release.length - 1;
      } else index = release.length > 1 ? 1 : 0;
      parts.push(`>=${lower}`, `<${bump(release, index)}`);
    } else if (/^v?\d/.test(p)) parts.push(`==${p}`);
    else parts.push(p);
  }
  return parts.join(',');
}

/** Keys that make a Poetry dependency come from somewhere other than PyPI. */
const POETRY_NOT_PYPI = ['git', 'path', 'url', 'develop'];

const poetryFromPypi = (v: TomlValue): v is TomlTable =>
  isTable(v) &&
  !POETRY_NOT_PYPI.some((k) => k in v) &&
  // A named source is another index, unless it is PyPI itself.
  (v.source === undefined || (typeof v.source === 'string' && v.source.toLowerCase() === 'pypi'));

function poetryDependency(name: string, value: TomlValue): ManifestDependency | undefined {
  if (normalizePypiName(name) === 'python') return undefined; // the Python version the project needs
  if (typeof value === 'string') return pypiDependency(name, [], value.trim(), poetryToPep440(value));
  if (Array.isArray(value)) {
    // Several constraints, each for some platform or Python version: check the name.
    return value.some(poetryFromPypi) ? pypiDependency(name, [], '', '') : undefined;
  }
  if (!poetryFromPypi(value)) return undefined;
  const version = typeof value.version === 'string' ? value.version.trim() : '';
  const extras = Array.isArray(value.extras) ? value.extras.filter((e): e is string => typeof e === 'string') : [];
  return pypiDependency(name, extras, version, poetryToPep440(version));
}

function pyprojectDependencies(text: string): ManifestDependency[] | undefined {
  const doc = toml(text);
  if (!doc) return undefined;
  const out: Array<ManifestDependency | undefined> = [];
  // Lists of PEP 508 strings; PEP 735's {include-group = "..."} entries only point at another group.
  const strings = (list: TomlValue | undefined) => {
    if (Array.isArray(list)) for (const item of list) if (typeof item === 'string') out.push(pep508Dependency(item));
  };

  const project = tableAt(doc, 'project');
  strings(project?.dependencies);
  for (const list of Object.values(tableAt(project, 'optional-dependencies') ?? {})) strings(list);
  for (const list of Object.values(tableAt(doc, 'dependency-groups') ?? {})) strings(list);
  const tool = tableAt(doc, 'tool');
  const uv = tableAt(tool, 'uv');
  strings(uv?.['dev-dependencies']);
  // Build-time requirements can run code before any dependency is installed.
  strings(tableAt(doc, 'build-system')?.requires);
  strings(uv?.['override-dependencies']);
  strings(uv?.['constraint-dependencies']);

  const poetry = tableAt(tool, 'poetry');
  const poetryTables = [tableAt(poetry, 'dependencies'), tableAt(poetry, 'dev-dependencies')];
  for (const group of Object.values(tableAt(poetry, 'group') ?? {})) {
    if (isTable(group)) poetryTables.push(tableAt(group, 'dependencies'));
  }
  for (const table of poetryTables) {
    for (const [name, value] of Object.entries(table ?? {})) out.push(poetryDependency(name, value));
  }
  return out.filter((d): d is ManifestDependency => d !== undefined);
}

// --- Pipfile (pipenv) ----------------------------------------------------------------------------

/** Top-level Pipfile tables that aren't package categories; every other table is one ([packages], [dev-packages], ...). */
const PIPFILE_NOT_PACKAGES = new Set(['source', 'requires', 'pipenv', 'scripts']);
/** Keys that make a Pipfile package come from somewhere other than an index. */
const PIPFILE_NOT_INDEX = ['path', 'file', 'git', 'hg', 'svn', 'bzr'];

function pipfileDependencies(text: string): ManifestDependency[] | undefined {
  const doc = toml(text);
  if (!doc) return undefined;
  const sources = Array.isArray(doc.source) ? doc.source.filter(isTable) : [];
  // index = "name" picks one of the [[source]] entries: checked only when that one is PyPI.
  const fromPypi = (index: TomlValue | undefined): boolean => {
    if (index === undefined) return true;
    if (typeof index !== 'string') return false;
    const url = sources.find((s) => s.name === index)?.url;
    return typeof url === 'string' ? /^https?:\/\/(?:[\w-]+\.)?pypi\.org(?:[:/]|$)/i.test(url) : index.toLowerCase() === 'pypi';
  };
  const out: Array<ManifestDependency | undefined> = [];
  for (const [category, table] of Object.entries(doc)) {
    if (PIPFILE_NOT_PACKAGES.has(category) || !isTable(table)) continue;
    for (const [name, value] of Object.entries(table)) {
      if (typeof value === 'string') {
        const spec = value.trim();
        out.push(pypiDependency(name, [], spec, spec === '*' ? '' : spec.replace(/\s+/g, '')));
      } else if (isTable(value) && !PIPFILE_NOT_INDEX.some((k) => k in value) && fromPypi(value.index)) {
        const spec = typeof value.version === 'string' ? value.version.trim() : '';
        const extras = Array.isArray(value.extras) ? value.extras.filter((e): e is string => typeof e === 'string') : [];
        out.push(pypiDependency(name, extras, spec, spec === '*' ? '' : spec.replace(/\s+/g, '')));
      }
    }
  }
  return out.filter((d): d is ManifestDependency => d !== undefined);
}

// --- Cargo.toml --------------------------------------------------------------------------------

// The underscore spellings are older ones Cargo still reads.
const CARGO_SECTIONS = [
  'dependencies',
  'dev-dependencies',
  'build-dependencies',
  'dev_dependencies',
  'build_dependencies',
];

/** Keys that make a dependency come from somewhere other than crates.io, or from [workspace.dependencies]. */
const CARGO_NOT_CRATES_IO = ['git', 'path', 'registry-index', 'workspace'];

function crateDependency(key: string, value: TomlValue): ManifestDependency | undefined {
  let name = key;
  let spec: string;
  if (typeof value === 'string') spec = value.trim();
  else if (isTable(value)) {
    if (CARGO_NOT_CRATES_IO.some((k) => k in value)) return undefined;
    if (value.registry !== undefined && value.registry !== 'crates-io') return undefined;
    if (typeof value.package === 'string') name = value.package.trim(); // a renamed crate
    spec = typeof value.version === 'string' ? value.version.trim() : '';
  } else return undefined;
  const any = spec === '' || spec === '*';
  // A requirement pkgsniff can't read still names a crate worth checking.
  const raw = firstAccepted((r) => parseCrateSpec(r, 'add'), any ? [name] : [`${name}@${spec}`, name]);
  return raw === undefined ? undefined : { ecosystem: 'crates', name, spec, raw };
}

/** Every dependency table of a Cargo.toml, target-specific and [workspace.dependencies] included. */
function cargoTables(doc: TomlTable): Array<TomlTable | undefined> {
  const tables: Array<TomlTable | undefined> = [];
  const sections = (parent: TomlTable | undefined) => {
    for (const section of CARGO_SECTIONS) tables.push(tableAt(parent, section));
  };
  sections(doc);
  // [target.'cfg(windows)'.dependencies] and [target.x86_64-pc-windows-msvc.dev-dependencies]
  for (const target of Object.values(tableAt(doc, 'target') ?? {})) if (isTable(target)) sections(target);
  tables.push(tableAt(tableAt(doc, 'workspace'), 'dependencies'));
  return tables;
}

function cargoDependencies(text: string): ManifestDependency[] | undefined {
  const doc = toml(text);
  if (!doc) return undefined;
  const out: ManifestDependency[] = [];
  for (const table of cargoTables(doc)) {
    // [dependencies.serde] is the same table as serde = { ... } under [dependencies].
    for (const [key, value] of Object.entries(table ?? {})) {
      const d = crateDependency(key, value);
      if (d) out.push(d);
    }
  }
  return out;
}

// --- Ruby: Gemfile, gems.rb and gemspecs --------------------------------------------------------

/** gem options that take a gem from somewhere other than rubygems.org; git_source(:name) adds more. */
const GEM_NOT_RUBYGEMS = ['git', 'github', 'gitlab', 'bitbucket', 'gist', 'path', 'source'];
/** gem and plugin lines (Bundler installs plugins from rubygems.org too), and gemspec dependencies. */
const GEM_CALL = /^(?:gem|plugin|\w+\.add_(?:runtime_|development_)?dependency)\b\s*\(?\s*(['"])([^'"]+)\1(.*)$/;
/** An option name in any spelling Bundler takes: git: "x", git:"x", :git => "x", "git" => "x", {git: "x"}. */
const GEM_OPTION = /(?:^|[,({\s]):?['"]?(\w+)['"]?(?::(?!:)|\s*=>)/g;
/** Lines that name where gems come from, with a string or not (source ENV.fetch(...), eval_gemfile File.join(...)). */
const SOURCE_LINE = /^(?:source|path|git|github|gitlab|bitbucket|gist|eval_gemfile|instance_eval)\b/;

/** One statement split where a gem line follows a block opener on the same line (group :test do gem "x" end). */
function statements(code: string): string[] {
  const opener = /^(.*?(?:\bdo(?:\s*\|[^|]*\|)?|\bthen|\{(?:\s*\|[^|]*\|)?))\s+((?:gem|plugin)\b.*)$/.exec(code);
  const parts = opener ? [opener[1]!, opener[2]!] : [code];
  const tail = /^(?!end\b)(.*\S)\s+end$/.exec(parts.at(-1)!);
  if (tail) parts.splice(-1, 1, tail[1]!, 'end');
  return parts;
}

/**
 * Ruby statements without comments (# outside a string, =begin...=end), split on ";", with a line that
 * ends in a comma or "(" joined to the next.
 */
function rubyLines(text: string): string[] {
  const out: string[] = [];
  let pending = '';
  let doc = false;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (doc || /^=begin\b/.test(line)) {
      doc = !/^=end\b/.test(line);
      continue;
    }
    const parts: string[] = [];
    let from = 0;
    let to = line.length;
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (quote) {
        if (c === '\\') i++;
        else if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '#') {
        to = i;
        break;
      } else if (c === ';') {
        parts.push(line.slice(from, i));
        from = i + 1;
      }
    }
    parts.push(line.slice(from, to));
    parts.forEach((part, k) => {
      const code = `${k === 0 ? pending : ''} ${part.trim()}`.trim();
      if (k === 0) pending = '';
      if (k === parts.length - 1 && /[,(]$/.test(code)) pending = code;
      else if (code) out.push(...statements(code));
    });
  }
  if (pending) out.push(...statements(pending));
  return out;
}

/**
 * The gems a Gemfile or gemspec takes from rubygems.org, and the lines that take gems from anywhere else.
 * shortcut: reads gem lines, not Ruby: a gem named through a variable or an old %q<name> is not seen.
 */
function gemfileScan(text: string): { deps: ManifestDependency[]; sources: string[] } {
  const deps: ManifestDependency[] = [];
  const sources: string[] = [];
  const notRubygems = new Set(GEM_NOT_RUBYGEMS);
  // Per open block: whether its gems come from somewhere other than rubygems.org (git "url" do ... end).
  const blocks: boolean[] = [];
  for (const code of rubyLines(text)) {
    if (/^end\b/.test(code)) {
      blocks.pop();
      continue;
    }
    const opens = /\bdo(?:\s*\|[^|]*\|)?$/.test(code) || (/^(?:if|unless|case|while|until|begin)\b/.test(code) && !/\bend$/.test(code));
    const custom = /^git_source\s*\(?\s*:?['"]?(\w+)/.exec(code);
    if (custom) notRubygems.add(custom[1]!);
    const header = /^(\w+)\s*\(?\s*(['"])([^'"]*)\2(.*)$/.exec(code);
    const named = header && (notRubygems.has(header[1]!) || header[1] === 'eval_gemfile');
    if (named || (!header && SOURCE_LINE.test(code)) || /^instance_eval\b/.test(code)) {
      // source "https://rubygems.org", type: "x" installs a Bundler plugin for the source type.
      const elsewhere = !named || header![1] !== 'source' || !RUBYGEMS_URL.test(header![3]!) || /\btype\s*(?::|=>)/.test(header![4]!);
      if (elsewhere) sources.push(code);
      if (opens) blocks.push(elsewhere);
      continue;
    }
    const call = GEM_CALL.exec(code);
    if (call) {
      const rest = call[3]!;
      // source: "https://rubygems.org" on a gem is rubygems.org.
      const valueAfter = (m: RegExpExecArray) => /^\s*(['"])([^'"]*)\1/.exec(rest.slice(m.index + m[0].length))?.[2] ?? '';
      const options = [...rest.matchAll(GEM_OPTION)];
      if (options.some((m) => notRubygems.has(m[1]!) && !(m[1] === 'source' && RUBYGEMS_URL.test(valueAfter(m))))) sources.push(code);
      else if (!blocks.includes(true)) {
        // The requirements are the strings (or an array of them) right after the name: not an option or "if ENV[...]".
        const head = /^(?:\s*,\s*(?:\[[^\]]*\]|(['"])[^'"]*\1))*/.exec(rest)![0];
        const requirements = [...head.matchAll(/(['"])([^'"]*)\1/g)].map((m) => m[2]!.trim());
        const name = call[2]!.trim();
        const raw = firstAccepted(parseGemSpec, [...(requirements.length > 0 ? [`${name}:${requirements.join(', ')}`] : []), name]);
        if (raw !== undefined) deps.push({ ecosystem: 'rubygems', name, spec: requirements.join(', '), raw });
      }
    }
    if (opens) blocks.push(false);
  }
  return { deps, sources };
}

// --- package sources pkgsniff can't check ------------------------------------------------------

/** npm's GitHub shorthand, "user/repo" or "user/repo#ref". */
const NPM_SHORTHAND = /^[^@./\\:][^:]*\/[^/]+$/;
/** pip options that point at another index, or at a folder or page of files. */
const PIP_INDEX_OPTION = /^(?:-i|--index-url|--extra-index-url|-f|--find-links)(?:=|$)|^-[if]\S/;
/** PyPI itself, the index pkgsniff checks; TestPyPI and look-alike hosts are not it. */
const isPypi = (url: unknown): boolean => typeof url === 'string' && /^https:\/\/pypi\.org(?:\/|$)/i.test(url);

/**
 * The dependencies and package indexes a manifest names that pkgsniff can't check: URLs, git
 * repositories, other indexes, and requirements files the hook doesn't watch. Local paths and
 * registries named in the user's own config are left out. Undefined when the text can't be parsed.
 */
export function sourcesIn(text: string, kind: ManifestKind): string[] | undefined {
  const out: string[] = [];
  const remote = (label: string, spec: unknown) => {
    if (typeof spec === 'string' && REMOTE_SOURCE.test(spec)) out.push(`${label} = ${spec}`);
  };
  const tableKeys = (label: string, value: TomlValue | undefined, keys: string[]) => {
    if (isTable(value) && keys.some((k) => k in value)) out.push(`${label} = ${JSON.stringify(value)}`);
  };
  if (kind === 'gemfile') return gemfileScan(text).sources;
  // A replace with another module is checked as a dependency (goModDependencies); one with a local path fetches nothing.
  if (kind === 'gomod') return [];
  if (kind === 'package.json') {
    let doc: unknown;
    try {
      doc = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      return undefined;
    }
    if (!isObject(doc)) return undefined;
    for (const section of NPM_SECTIONS) {
      for (const [name, spec] of Object.entries(isObject(doc[section]) ? doc[section] : {})) {
        if (typeof spec === 'string' && (REMOTE_SOURCE.test(spec) || NPM_SHORTHAND.test(spec.trim()))) out.push(`${name}: ${spec}`);
      }
    }
    for (const tree of [doc.overrides, doc.resolutions, isObject(doc.pnpm) ? doc.pnpm.overrides : undefined]) {
      if (!isObject(tree)) continue;
      for (const spec of overrideSpecs(tree)) if (REMOTE_SOURCE.test(spec) || NPM_SHORTHAND.test(spec)) out.push(`override = ${spec}`);
    }
    return out;
  }
  if (kind === 'requirements') {
    for (const tokens of requirementLines(text)) {
      const line = tokens.join(' ');
      if (tokens[0]!.startsWith('-')) {
        if (PIP_INDEX_OPTION.test(tokens[0]!) || sourceFlagProblem('pip', tokens)) out.push(line);
      } else if (REMOTE_SOURCE.test(line)) out.push(line);
    }
    return out;
  }
  const doc = toml(text);
  if (!doc) return undefined;
  if (kind === 'pyproject') {
    const project = tableAt(doc, 'project');
    const tool = tableAt(doc, 'tool');
    const uv = tableAt(tool, 'uv');
    const poetry = tableAt(tool, 'poetry');
    const lists = [project?.dependencies, ...Object.values(tableAt(project, 'optional-dependencies') ?? {})];
    lists.push(
      ...Object.values(tableAt(doc, 'dependency-groups') ?? {}),
      uv?.['dev-dependencies'],
      tableAt(doc, 'build-system')?.requires,
      uv?.['override-dependencies'],
      uv?.['constraint-dependencies'],
    );
    for (const list of lists) if (Array.isArray(list)) for (const item of list) remote('dependency', item);
    for (const key of ['index-url', 'extra-index-url', 'find-links']) {
      for (const url of [uv?.[key]].flat()) if (url !== undefined && !isPypi(url)) out.push(`tool.uv.${key} = ${String(url)}`);
    }
    const indexes = [uv?.index, poetry?.source, tableAt(tool, 'pdm')?.source].flat();
    for (const index of indexes) if (isTable(index) && !isPypi(index.url)) out.push(`index = ${String(index.url)}`);
    for (const [name, value] of Object.entries(tableAt(uv, 'sources') ?? {})) {
      for (const v of [value].flat()) tableKeys(`tool.uv.sources.${name}`, v, ['git', 'url', 'index']);
    }
    const poetryTables = [tableAt(poetry, 'dependencies'), tableAt(poetry, 'dev-dependencies')];
    for (const group of Object.values(tableAt(poetry, 'group') ?? {})) if (isTable(group)) poetryTables.push(tableAt(group, 'dependencies'));
    for (const table of poetryTables) {
      for (const [name, value] of Object.entries(table ?? {})) for (const v of [value].flat()) tableKeys(name, v, ['git', 'url', 'source']);
    }
    return out;
  }
  if (kind === 'pipfile') {
    for (const source of Array.isArray(doc.source) ? doc.source : []) {
      if (isTable(source) && !isPypi(source.url)) out.push(`[[source]] url = ${String(source.url)}`);
    }
    for (const [category, table] of Object.entries(doc)) {
      if (PIPFILE_NOT_PACKAGES.has(category) || !isTable(table)) continue;
      for (const [name, value] of Object.entries(table)) {
        tableKeys(name, value, ['git', 'hg', 'svn', 'bzr']);
        if (isTable(value)) remote(name, value.file);
      }
    }
    return out;
  }
  for (const deps of cargoTables(doc)) {
    for (const [name, value] of Object.entries(deps ?? {})) tableKeys(name, value, ['git', 'registry-index']);
  }
  return out;
}

/** Sources `after` names that `before` doesn't; unparseable `after` gives []. */
export function sourcesAdded(before: string, after: string, kind: ManifestKind): string[] {
  const old = new Set(sourcesIn(before, kind) ?? []);
  return (sourcesIn(after, kind) ?? []).filter((s) => !old.has(s));
}

// --- what an edit adds -------------------------------------------------------------------------

/** go.mod: each require, and each replace whose target is another module at a version (a local path has none). */
function goModDependencies(text: string): ManifestDependency[] {
  return goModDirectives(text).flatMap(({ verb, args }) => {
    const [name, version] = verb === 'require' ? args : verb === 'replace' && args.includes('=>') ? args.slice(args.indexOf('=>') + 1) : [];
    return name && version ? [{ ecosystem: 'go' as const, name, spec: version, raw: `${name}@${version}` }] : [];
  });
}

/** Names as the registry compares them. */
function nameKey(d: ManifestDependency): string {
  if (d.ecosystem === 'pypi') return normalizePypiName(d.name);
  if (d.ecosystem === 'crates') return crateKey(d.name);
  if (d.ecosystem === 'rubygems') return d.name.toLowerCase();
  return d.name;
}

const specKey = (spec: string) => spec.replace(/\s+/g, '');

/** Registry dependencies the manifest declares; undefined when the text can't be parsed. */
export function dependenciesIn(text: string, kind: ManifestKind): ManifestDependency[] | undefined {
  const found =
    kind === 'package.json'
      ? packageJsonDependencies(text)
      : kind === 'pyproject'
        ? pyprojectDependencies(text)
        : kind === 'requirements'
          ? requirementsDependencies(text)
          : kind === 'pipfile'
            ? pipfileDependencies(text)
            : kind === 'gemfile'
              ? gemfileScan(text).deps
              : kind === 'gomod'
                ? goModDependencies(text)
                : cargoDependencies(text);
  if (!found) return undefined;
  // The same requirement in two sections (devDependencies and peerDependencies) is one dependency.
  const seen = new Set<string>();
  return found.filter((d) => {
    const k = `${nameKey(d)} ${specKey(d.spec)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Dependencies `after` declares that `before` doesn't, or whose spec changed.
 * Unparseable `before` counts as empty; unparseable `after` gives [].
 */
export function addedDependencies(before: string, after: string, kind: ManifestKind): ManifestDependency[] {
  const now = dependenciesIn(after, kind);
  if (!now) return [];
  const old = new Map<string, Set<string>>();
  for (const d of dependenciesIn(before, kind) ?? []) {
    const specs = old.get(nameKey(d)) ?? new Set<string>();
    specs.add(specKey(d.spec));
    old.set(nameKey(d), specs);
  }
  return now.filter((d) => !old.get(nameKey(d))?.has(specKey(d.spec)));
}
