// Finds the Maven artifacts a pom.xml, Gradle build file or version catalog declares, so the
// hook can check the ones an edit adds. Java has no "add" command to intercept: agents add
// dependencies by editing these files.

import { parseToml, tableAt, type TomlTable, type TomlValue } from '../toml.js';

export type BuildFileKind = 'pom' | 'gradle' | 'catalog';

/** A declared artifact. `version` is missing when it is managed elsewhere (a BOM, a parent) or not a literal. */
export interface Declared {
  group: string;
  artifact: string;
  version?: string;
}

export function buildFileKind(filePath: string): BuildFileKind | undefined {
  const base = (filePath.split(/[\\/]/).pop() ?? '').toLowerCase();
  if (base === 'pom.xml') return 'pom';
  if (/^(?:build|settings)\.gradle(?:\.kts)?$/.test(base)) return 'gradle';
  if (base.endsWith('.versions.toml')) return 'catalog';
  return undefined;
}

const LITERAL_VERSION = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
const PART = /^[A-Za-z][A-Za-z0-9_.-]*$/;

function declared(group: string, artifact: string, version: string | undefined): Declared | undefined {
  if (!PART.test(group) || !PART.test(artifact)) return undefined;
  // Dynamic (1.+), ranges ([1,2)), "latest.release" and interpolated versions aren't one version.
  const literal = version !== undefined && LITERAL_VERSION.test(version) && !/^latest\.|\+$/.test(version);
  return literal ? { group, artifact, version } : { group, artifact };
}

// --- pom.xml ------------------------------------------------------------------------------

/** Elements of a pom that name an artifact, keyed by their parent element. */
const POM_ARTIFACTS: Record<string, string> = { dependency: 'dependencies', plugin: 'plugins', extension: 'extensions', parent: 'project' };

/**
 * Reads a pom leniently, the way you'd scan it by eye: comments and CDATA are skipped,
 * mismatched tags don't stop it. ${properties} defined in the file are filled in.
 * `fragment`: also count elements whose parent isn't in the text (a piece of a pom).
 */
export function pomArtifacts(xml: string, fragment = false): { artifacts: Declared[]; ownGroup?: string } {
  const text = xml.replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, '');
  const stack: string[] = [];
  const props = new Map<string, string>();
  const raw: Array<{ fields: Record<string, string>; kind: string }> = [];
  let current: { fields: Record<string, string>; kind: string; depth: number } | undefined;
  let ownGroup: string | undefined;
  let parentGroup: string | undefined;

  for (const m of text.matchAll(/<(\/?)([A-Za-z_][\w.-]*)[^>]*?(\/?)>|([^<]+)/g)) {
    const [, closing, name, selfClosing, body] = m;
    if (body !== undefined) {
      const value = body.trim();
      if (value === '' || stack.length === 0) continue;
      const element = stack.at(-1)!;
      const parent = stack.at(-2);
      if (current && stack.length === current.depth + 1) current.fields[element] = value;
      if (parent === 'properties' && stack.at(-3) === 'project') props.set(element, value);
      if (stack.length === 2 && stack[0] === 'project' && element === 'groupId') ownGroup = value;
      if (stack.length === 3 && stack[0] === 'project' && parent === 'parent' && element === 'groupId') parentGroup = value;
      continue;
    }
    if (closing) {
      const at = stack.lastIndexOf(name!);
      if (at === -1) continue;
      if (current && at === current.depth - 1) {
        raw.push({ fields: current.fields, kind: current.kind });
        current = undefined;
      }
      stack.length = at;
      continue;
    }
    if (selfClosing) continue;
    stack.push(name!);
    const expectedParent = POM_ARTIFACTS[name!];
    if (current === undefined && expectedParent !== undefined) {
      const parent = stack.at(-2);
      if (parent === expectedParent || (fragment && parent === undefined)) current = { fields: {}, kind: name!, depth: stack.length };
    }
  }

  const project = ownGroup ?? parentGroup;
  if (project) props.set('project.groupId', project);
  const fill = (value: string | undefined): string | undefined => {
    let v = value;
    for (let i = 0; i < 5 && v?.includes('${'); i++) v = v.replace(/\$\{([^}]+)\}/g, (all, key: string) => props.get(key) ?? all);
    return v;
  };
  const artifacts: Declared[] = [];
  for (const { fields, kind } of raw) {
    const version = fields.version;
    // ${project.version} / ${revision}: a module of this same build, not something from a repository.
    if (version && /\$\{(?:project\.version|revision|version)\}/.test(version)) continue;
    const group = fill(fields.groupId ?? (kind === 'plugin' ? 'org.apache.maven.plugins' : undefined));
    const artifact = fill(fields.artifactId);
    if (!group || !artifact || group.includes('${') || artifact.includes('${')) continue;
    if (fields.scope === 'system') continue; // a jar file on disk
    const d = declared(group, artifact, fill(version));
    if (d) artifacts.push(d);
  }
  return { artifacts, ownGroup: project };
}

// --- Gradle build files ------------------------------------------------------------------

/** Dependency configurations: implementation, api, testImplementation, kapt, classpath, ... */
const CONFIGURATION =
  /^(?:implementation|api|compileOnly|compileOnlyApi|runtimeOnly|annotationProcessor|kapt|ksp|classpath|compile|testCompile|runtime|testRuntime|developmentOnly|testAndDevelopmentOnly|coreLibraryDesugaring|lintChecks|detektPlugins|[a-z][A-Za-z0-9]*(?:Implementation|Api|CompileOnly|RuntimeOnly|AnnotationProcessor|Kapt|Ksp))$/;
const WRAPPERS = new Set(['platform', 'enforcedPlatform', 'testFixtures']);
const COORDINATE = /^([A-Za-z][\w.-]*):([A-Za-z0-9][\w.-]*)(?::([^:@\s]*))?(?::[\w.-]+)?(?:@\w+)?$/;

interface StringLiteral {
  value: string;
  start: number;
}

/** String literals of Groovy or Kotlin code, skipping comments. */
function stringLiterals(code: string): StringLiteral[] {
  const out: StringLiteral[] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n') i++;
    } else if (c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 1;
    } else if (c === '"' || c === "'") {
      const triple = code.startsWith(c.repeat(3), i);
      const quote = triple ? c.repeat(3) : c;
      const start = i;
      let j = i + quote.length;
      let value = '';
      while (j < code.length && !code.startsWith(quote, j)) {
        if (code[j] === '\\' && !triple) j++;
        else if (!triple && code[j] === '\n') break;
        value += code[j] ?? '';
        j++;
      }
      out.push({ value, start });
      i = j + quote.length - 1;
    }
  }
  return out;
}

/** The identifier of the call a string at `start` is the first argument of: implementation("x"), api 'x'. */
function callName(code: string, start: number): string | undefined {
  let i = start - 1;
  while (i >= 0 && /\s/.test(code[i]!)) i--;
  if (code[i] === '(') {
    i--;
    while (i >= 0 && /\s/.test(code[i]!)) i--;
  }
  let end = i + 1;
  while (i >= 0 && /[\w$]/.test(code[i]!)) i--;
  const name = code.slice(i + 1, end);
  if (!WRAPPERS.has(name)) return name || undefined;
  // implementation(platform("g:a:v")): the configuration is the call around the wrapper.
  return callName(code, i + 1);
}

export function gradleArtifacts(code: string): Declared[] {
  const out: Declared[] = [];
  for (const { value, start } of stringLiterals(code)) {
    const m = COORDINATE.exec(value);
    if (!m) continue;
    const name = callName(code, start);
    if (name === undefined || !CONFIGURATION.test(name)) continue;
    const d = declared(m[1]!, m[2]!, m[3] || undefined);
    if (d) out.push(d);
  }
  // implementation group: 'g', name: 'a', version: 'v'  /  implementation(group = "g", name = "a", version = "v")
  const map = /\bgroup\s*[:=]\s*(["'])([^"']+)\1\s*,\s*name\s*[:=]\s*(["'])([^"']+)\3(?:\s*,\s*version\s*[:=]\s*(["'])([^"']+)\5)?/g;
  for (const m of code.matchAll(map)) {
    const d = declared(m[2]!, m[4]!, m[6]);
    if (d) out.push(d);
  }
  return out;
}

// --- version catalogs (gradle/libs.versions.toml) ----------------------------------------------

export function catalogArtifacts(toml: string): Declared[] {
  let doc: TomlTable;
  try {
    doc = parseToml(toml);
  } catch {
    return []; // Gradle won't load a broken catalog either
  }
  const versions = tableAt(doc, 'versions') ?? {};
  const versionOf = (v: TomlValue | undefined): string | undefined => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (typeof v.ref === 'string') return versionOf(versions[v.ref]);
      for (const key of ['strictly', 'require', 'prefer']) if (typeof v[key] === 'string') return v[key] as string;
    }
    return undefined;
  };
  const out: Declared[] = [];
  for (const entry of Object.values(tableAt(doc, 'libraries') ?? {})) {
    let d: Declared | undefined;
    if (typeof entry === 'string') {
      const m = COORDINATE.exec(entry);
      if (m) d = declared(m[1]!, m[2]!, m[3] || undefined);
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const module = typeof entry.module === 'string' ? entry.module.split(':') : [entry.group, entry.name];
      const [group, artifact] = module;
      const version = versionOf(entry.version);
      if (typeof group === 'string' && typeof artifact === 'string') d = declared(group, artifact, version);
    }
    if (d) out.push(d);
  }
  return out;
}

// --- what an edit adds -------------------------------------------------------------------------

const key = (d: Declared) => `${d.group}:${d.artifact}:${d.version ?? ''}`;

export function artifactsIn(text: string, kind: BuildFileKind, fragment = false): { artifacts: Declared[]; ownGroup?: string } {
  if (kind === 'pom') return pomArtifacts(text, fragment);
  if (kind === 'gradle') {
    const own = /^\s*group\s*=\s*["']([^"']+)["']/m.exec(text)?.[1];
    return { artifacts: gradleArtifacts(text), ownGroup: own };
  }
  return { artifacts: catalogArtifacts(text) };
}

/**
 * Artifacts declared in `after` that `before` didn't declare (a new artifact, or a new
 * version of one), leaving out the project's own modules (its own groupId and subgroups)
 * and `privateGroups`.
 */
export function addedArtifacts(
  before: string,
  after: string,
  kind: BuildFileKind,
  privateGroups: string[] = [],
  fragment = false,
): Declared[] {
  const old = new Set(artifactsIn(before, kind).artifacts.map(key));
  const now = artifactsIn(after, kind, fragment);
  const internal = [...privateGroups, ...(now.ownGroup ? [now.ownGroup] : [])];
  const seen = new Set<string>();
  return now.artifacts.filter((d) => {
    const k = key(d);
    if (old.has(k) || seen.has(k)) return false;
    seen.add(k);
    return !internal.some((g) => d.group === g || d.group.startsWith(`${g}.`));
  });
}
