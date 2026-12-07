/**
 * Python version numbers and version specifiers (PEP 440): the subset pip uses to
 * pick a release. Written here rather than pulled in as a dependency, to keep a
 * supply-chain tool's own supply chain small.
 */

export interface Pep440Version {
  epoch: number;
  release: number[];
  pre?: ['a' | 'b' | 'rc', number];
  post?: number;
  dev?: number;
  local?: Array<string | number>;
}

const VERSION_RE =
  /^\s*v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(alpha|a|beta|b|preview|pre|c|rc)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?\s*$/i;

const PRE: Record<string, 'a' | 'b' | 'rc'> = { alpha: 'a', a: 'a', beta: 'b', b: 'b', preview: 'rc', pre: 'rc', c: 'rc', rc: 'rc' };

export function parseVersion(text: string): Pep440Version | undefined {
  const m = VERSION_RE.exec(text);
  if (!m) return undefined;
  const v: Pep440Version = { epoch: m[1] ? Number(m[1]) : 0, release: m[2]!.split('.').map(Number) };
  if (m[3]) v.pre = [PRE[m[3].toLowerCase()]!, m[4] ? Number(m[4]) : 0];
  if (m[5] !== undefined) v.post = Number(m[5]);
  else if (m[6]) v.post = m[7] ? Number(m[7]) : 0;
  if (m[8]) v.dev = m[9] ? Number(m[9]) : 0;
  if (m[10]) v.local = m[10].toLowerCase().split(/[-_.]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  return v;
}

export const isPrerelease = (v: Pep440Version): boolean => v.pre !== undefined || v.dev !== undefined;

/** Normal form with trailing release zeros dropped, so 1.0 and 1.0.0 give the same key. */
export function versionKey(text: string): string {
  const v = parseVersion(text);
  if (!v) return text.trim().toLowerCase();
  const release = [...v.release];
  while (release.length > 1 && release[release.length - 1] === 0) release.pop();
  return (
    (v.epoch ? `${v.epoch}!` : '') +
    release.join('.') +
    (v.pre ? `${v.pre[0]}${v.pre[1]}` : '') +
    (v.post !== undefined ? `.post${v.post}` : '') +
    (v.dev !== undefined ? `.dev${v.dev}` : '') +
    (v.local ? `+${v.local.join('.')}` : '')
  );
}

const sign = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0);

function compareNumbers(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return sign(d);
  }
  return 0;
}

const PRE_ORDER = { a: 0, b: 1, rc: 2 };

/** [-1] dev-only releases sort before pre-releases, [1] finals after them. */
function preKey(v: Pep440Version): number[] {
  if (v.pre) return [0, PRE_ORDER[v.pre[0]], v.pre[1]];
  return v.post === undefined && v.dev !== undefined ? [-1] : [1];
}

function compareLocal(a: Pep440Version['local'], b: Pep440Version['local']): number {
  if (!a || !b) return a ? 1 : b ? -1 : 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return sign(x - y);
    if (typeof x === 'number') return 1; // numbers sort after strings
    if (typeof y === 'number') return -1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: Pep440Version, b: Pep440Version, ignoreLocal = false): number {
  return (
    sign(a.epoch - b.epoch) ||
    compareNumbers(a.release, b.release) ||
    compareNumbers(preKey(a), preKey(b)) ||
    sign((a.post ?? -1) - (b.post ?? -1)) ||
    sign((a.dev ?? Number.POSITIVE_INFINITY) - (b.dev ?? Number.POSITIVE_INFINITY)) ||
    (ignoreLocal ? 0 : compareLocal(a.local, b.local))
  );
}

/** Sorts version strings newest first; strings that aren't versions go last. */
export function sortNewestFirst(versions: string[]): string[] {
  const parsed = versions.map((text) => ({ text, v: parseVersion(text) }));
  return parsed
    .sort((x, y) => (x.v && y.v ? compareVersions(y.v, x.v) : x.v ? -1 : y.v ? 1 : 0))
    .map((p) => p.text);
}

type Operator = '~=' | '==' | '!=' | '<=' | '>=' | '<' | '>' | '===';

export interface Specifier {
  op: Operator;
  /** The version as written, without a trailing ".*". */
  text: string;
  version?: Pep440Version;
  wildcard: boolean;
}

const SPEC_RE = /^(~=|===|==|!=|<=|>=|<|>)\s*(\S+)$/;

/** Parses "&gt;=2,<3" style specifier sets. "" is no restriction. Undefined when invalid. */
export function parseSpecifiers(text: string): Specifier[] | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  const out: Specifier[] = [];
  for (const part of trimmed.split(',')) {
    const m = SPEC_RE.exec(part.trim());
    if (!m) return undefined;
    const op = m[1] as Operator;
    let body = m[2]!;
    if (op === '===') {
      out.push({ op, text: body, wildcard: false });
      continue;
    }
    const wildcard = body.endsWith('.*');
    if (wildcard) {
      if (op !== '==' && op !== '!=') return undefined;
      body = body.slice(0, -2);
    }
    const version = parseVersion(body);
    if (!version) return undefined;
    if (op === '~=' && version.release.length < 2) return undefined;
    if (version.local && op !== '==' && op !== '!=') return undefined;
    out.push({ op, text: body, version, wildcard });
  }
  return out;
}

const sameRelease = (a: Pep440Version, b: Pep440Version): boolean =>
  a.epoch === b.epoch && compareNumbers(a.release, b.release) === 0;

function prefixMatch(candidate: Pep440Version, prefix: number[], epoch: number): boolean {
  return candidate.epoch === epoch && prefix.every((n, i) => (candidate.release[i] ?? 0) === n);
}

function matchesOne(candidate: Pep440Version, raw: string, spec: Specifier): boolean {
  if (spec.op === '===') return raw.trim().toLowerCase() === spec.text.toLowerCase();
  const v = spec.version!;
  const cmp = compareVersions(candidate, v, v.local === undefined);
  switch (spec.op) {
    case '==':
      return spec.wildcard ? prefixMatch(candidate, v.release, v.epoch) : cmp === 0;
    case '!=':
      return spec.wildcard ? !prefixMatch(candidate, v.release, v.epoch) : cmp !== 0;
    case '~=':
      return cmp >= 0 && prefixMatch(candidate, v.release.slice(0, -1), v.epoch);
    case '<=':
      return cmp <= 0;
    case '>=':
      return cmp >= 0;
    case '<':
      // "<3.0" doesn't let 3.0 pre-releases in, unless the bound is itself a pre-release.
      return cmp < 0 && !(isPrerelease(candidate) && !isPrerelease(v) && sameRelease(candidate, v));
    case '>':
      // ">1.0" doesn't let 1.0 post-releases in, unless the bound is itself a post-release.
      return cmp > 0 && !(candidate.post !== undefined && v.post === undefined && sameRelease(candidate, v));
  }
}

export function satisfies(raw: string, specs: Specifier[]): boolean {
  const candidate = parseVersion(raw);
  if (candidate === undefined) {
    // Legacy version strings can only be matched with "===".
    return specs.length > 0 && specs.every((s) => s.op === '===' && raw.trim().toLowerCase() === s.text.toLowerCase());
  }
  return specs.every((s) => matchesOne(candidate, raw, s));
}

/**
 * The versions pip would consider for `specs`: pre-releases only when a specifier
 * names one, or when nothing else matches.
 */
export function filterVersions(versions: string[], specs: Specifier[]): string[] {
  const matching = versions.filter((v) => satisfies(v, specs));
  const wantsPre = specs.some((s) => s.op !== '!=' && s.version !== undefined && isPrerelease(s.version));
  if (wantsPre) return matching;
  const finals = matching.filter((v) => {
    const parsed = parseVersion(v);
    return parsed === undefined || !isPrerelease(parsed);
  });
  return finals.length > 0 ? finals : matching;
}
