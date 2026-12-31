/**
 * Edit distance counting insertions, deletions, substitutions and swaps of two
 * neighbouring letters (optimal string alignment). Stops early once every path
 * exceeds `max` and returns max + 1.
 */
export function editDistance(a: string, b: string, max = Number.POSITIVE_INFINITY): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prevPrev: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, prevPrev[j - 2]! + 1);
      }
      row.push(d);
      rowMin = Math.min(rowMin, d);
    }
    if (rowMin > max) return max + 1;
    prevPrev = prev;
    prev = row;
  }
  return prev[b.length]!;
}

/** Lowercase and drop separators, so "Cross_Env", "crossenv" and "cross-env" compare equal. */
const squash = (name: string): string => name.toLowerCase().replace(/[-_.]/g, '');

function nearestMatch(
  name: string,
  candidates: ReadonlySet<string>,
  limitFor: (length: number) => number,
): { name: string; sameLetters: boolean } | undefined {
  if (candidates.has(name)) return undefined;
  const lower = name.toLowerCase();
  const squashed = squash(name);
  let best: { name: string; distance: number } | undefined;
  for (const candidate of candidates) {
    if (squash(candidate) === squashed) return { name: candidate, sameLetters: true };
    const limit = limitFor(Math.min(lower.length, candidate.length));
    if (limit === 0 || Math.abs(candidate.length - lower.length) > limit) continue;
    const distance = editDistance(lower, candidate, limit);
    if (distance <= limit && (best === undefined || distance < best.distance)) {
      best = { name: candidate, distance };
    }
  }
  return best && { name: best.name, sameLetters: false };
}

const nearest = (name: string, candidates: ReadonlySet<string>, limitFor: (length: number) => number): string | undefined =>
  nearestMatch(name, candidates, limitFor)?.name;

/** Typo limits for the curated list: short names are skipped, since many real ones are a letter apart. */
const CURATED_LIMIT = (len: number) => (len < 5 ? 0 : len < 9 ? 1 : 2);
/** The long list holds many more names that are close to each other: one edit, long names only. */
const EXTENDED_LIMIT = (len: number) => (len < 7 ? 0 : 1);

/**
 * The popular package `name` seems to imitate, if any. Strict on purpose: short
 * names are skipped because many legitimate short names are one letter apart.
 */
export function findLookalike(name: string, popular: ReadonlySet<string>): string | undefined {
  return nearest(name, popular, CURATED_LIMIT);
}

/** Looser match for "did you mean" hints on names that don't exist. `long`: the long list, matched more strictly. */
export function suggestName(name: string, popular: ReadonlySet<string>, long = false): string | undefined {
  return nearest(name, popular, long ? (len) => (len < 4 ? 0 : len < 8 ? 1 : 2) : (len) => (len < 4 ? 1 : 2));
}

// --- more ways to imitate a name ------------------------------------------------------------

/** How a name imitates a popular one. `strong`: a near-copy, blocked unless the package is well used. */
export interface Lookalike {
  target: string;
  how: 'typo' | 'same-letters' | 'look-alike' | 'reordered' | 'added-word' | 'scope' | 'host';
  /** For added-word: what was added ("-utils", "py-"). */
  extra?: string;
  strong: boolean;
}

/** Characters that read alike in a terminal or a font: "rn" for "m", "1" or "I" for "l", "0" for "o". */
const CONFUSABLE: ReadonlyArray<[RegExp, string]> = [
  [/rn/g, 'm'],
  [/vv/g, 'w'],
  [/[1il|]/g, 'l'],
  [/0/g, 'o'],
];
const skeleton = (name: string): string => CONFUSABLE.reduce((s, [re, to]) => s.replace(re, to), squash(name));

const tokensOf = (name: string): string[] => name.toLowerCase().split(/[-_./@]+/).filter(Boolean);

/** Words attackers add to a popular name (combosquatting): "requests-py", "lodash-utils", "node-fetch-js". */
const ADDED_WORDS: ReadonlySet<string> = new Set([
  'js', 'node', 'nodejs', 'py', 'py3', 'python', 'python3', 'lib', 'dev', 'util', 'utils', 'tool', 'tools', 'cli',
  'sdk', 'api', 'core', 'plus', 'pro', 'official', 'secure', 'safe', 'new', 'fix', 'fixed', 'latest', 'helper',
  'helpers', 'client', 'wrapper', 'v2', 'v3', 'next', 'beta', 'fork', 'lite', 'extra', 'update', 'updated', 'patch',
  'patched', 'rs', 'rust',
]);

interface NameIndex {
  squashed: Map<string, string>;
  skeleton: Map<string, string>;
  /** Words in sorted order -> name, for names of two or more words. */
  reordered: Map<string, string>;
  /** npm "@scope/name" squashed together -> the scoped name. */
  unscoped: Map<string, string>;
}

const indexes = new WeakMap<ReadonlySet<string>, NameIndex>();

/** Built once per list, on first use; ~10 ms for the long lists. */
function indexOf(names: ReadonlySet<string>): NameIndex {
  let idx = indexes.get(names);
  if (idx) return idx;
  idx = { squashed: new Map(), skeleton: new Map(), reordered: new Map(), unscoped: new Map() };
  for (const n of names) {
    const sq = squash(n);
    if (!idx.squashed.has(sq)) idx.squashed.set(sq, n);
    const sk = skeleton(n);
    if (!idx.skeleton.has(sk)) idx.skeleton.set(sk, n);
    const words = tokensOf(n);
    if (words.length >= 2 && !n.startsWith('@')) {
      const key = [...words].sort().join(' ');
      if (!idx.reordered.has(key)) idx.reordered.set(key, n);
    }
    const scoped = /^@([^/]+)\/(.+)$/.exec(n);
    if (scoped) idx.unscoped.set(squash(scoped[1]! + scoped[2]!), n);
  }
  indexes.set(names, idx);
  return idx;
}

/** A popular name with one of ADDED_WORDS put in front of it or after it. */
function addedWord(name: string, idx: NameIndex): { target: string; extra: string } | undefined {
  const words = tokensOf(name);
  if (words.length < 2 || name.startsWith('@')) return undefined;
  const first = words[0]!;
  const last = words[words.length - 1]!;
  const tryRest = (rest: string[], extra: string) => {
    const target = idx.squashed.get(rest.join(''));
    return target !== undefined && target.length >= 4 && squash(target) !== squash(name) ? { target, extra } : undefined;
  };
  return (
    (ADDED_WORDS.has(last) ? tryRest(words.slice(0, -1), `-${last}`) : undefined) ??
    (ADDED_WORDS.has(first) ? tryRest(words.slice(1), `${first}-`) : undefined)
  );
}

/**
 * The popular package `name` seems to imitate, and how. `popular` is the curated list (typos
 * and same letters there are strong); `extended` the long list of widely used names, matched
 * more strictly and reported as weaker. Names on either list are never lookalikes.
 */
export function findLookalikeDetailed(
  name: string,
  popular: ReadonlySet<string>,
  extended: ReadonlySet<string> | undefined,
  ecosystem: string,
): Lookalike | undefined {
  if (popular.has(name) || extended?.has(name)) return undefined;
  const curated = nearestMatch(name, popular, CURATED_LIMIT);
  if (curated) return { target: curated.name, how: curated.sameLetters ? 'same-letters' : 'typo', strong: true };

  const lists = extended ? [popular, extended] : [popular];
  const sq = squash(name);
  const sk = skeleton(name);
  if (sk.length >= 4) {
    for (const list of lists) {
      const target = indexOf(list).skeleton.get(sk);
      if (target !== undefined && squash(target) !== sq) return { target, how: 'look-alike', strong: true };
    }
  }
  if (extended) {
    const target = indexOf(extended).squashed.get(sq);
    if (target !== undefined && target !== name) return { target, how: 'same-letters', strong: false };
  }
  const words = tokensOf(name);
  if (words.length >= 2 && !name.startsWith('@')) {
    const key = [...words].sort().join(' ');
    for (const list of lists) {
      const target = indexOf(list).reordered.get(key);
      if (target !== undefined && squash(target) !== sq) return { target, how: 'reordered', strong: false };
    }
  }
  for (const list of lists) {
    const added = addedWord(name, indexOf(list));
    if (added) return { ...added, how: 'added-word', strong: false };
  }
  if (ecosystem === 'npm' && !name.startsWith('@')) {
    for (const list of lists) {
      const target = indexOf(list).unscoped.get(sq);
      if (target !== undefined) return { target, how: 'scope', strong: false };
    }
  }
  if (extended) {
    const typo = nearestMatch(name, extended, EXTENDED_LIMIT);
    if (typo) return { target: typo.name, how: 'typo', strong: false };
  }
  return undefined;
}

const artifactOf = (coordinate: string): string => coordinate.slice(coordinate.indexOf(':') + 1);

/**
 * Maven artifactIds that are distinctive enough to compare across groups: not short or
 * generic ("core", "api"), and used by only one popular group.
 */
function distinctiveArtifacts(popular: ReadonlySet<string>): Map<string, string> {
  const groupsByArtifact = new Map<string, string[]>();
  for (const c of popular) groupsByArtifact.set(artifactOf(c), [...(groupsByArtifact.get(artifactOf(c)) ?? []), c]);
  const out = new Map<string, string>();
  for (const [artifact, coords] of groupsByArtifact) if (coords.length === 1 && artifact.length >= 6) out.set(artifact, coords[0]!);
  return out;
}

/**
 * The popular Maven artifact `coordinate` (groupId:artifactId) seems to imitate: the same
 * artifactId under another groupId (com.fasterxml.jackson:jackson-databind), or a
 * coordinate an edit or two away.
 */
export function findMavenLookalike(coordinate: string, popular: ReadonlySet<string>): string | undefined {
  if (popular.has(coordinate)) return undefined;
  return distinctiveArtifacts(popular).get(artifactOf(coordinate)) ?? findLookalike(coordinate, popular);
}

/** "Did you mean" for a Maven coordinate that doesn't exist; a wrong groupId is the usual mistake. */
export function suggestMavenName(coordinate: string, popular: ReadonlySet<string>): string | undefined {
  const artifact = artifactOf(coordinate);
  for (const c of popular) if (artifactOf(c) === artifact && c !== coordinate) return c;
  return suggestName(coordinate, popular);
}

/** A Go module path without its major-version suffix: github.com/jackc/pgx/v5 is github.com/jackc/pgx. */
export const goModuleBase = (path: string): string => path.replace(/\/v\d+$/, '');

/** Hosts where anyone can create an owner: their module paths are host/owner/repo, and only there can someone else copy one. */
export const SHARED_GO_HOSTS: ReadonlySet<string> = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org', 'gitee.com']);

/** Owners or repository names that read alike: the same but for capitals and separators, or a typo apart (long names only). */
function nearPart(a: string, b: string): 'same-letters' | 'typo' | undefined {
  if (squash(a) === squash(b)) return 'same-letters';
  const limit = CURATED_LIMIT(Math.min(a.length, b.length));
  return limit > 0 && editDistance(a.toLowerCase(), b.toLowerCase(), limit) <= limit ? 'typo' : undefined;
}

/**
 * The popular Go module `path` seems to imitate. Only under another owner, since no one else can publish
 * under the real one: the same repository under a lookalike owner (github.com/boltdb-go/bolt), a lookalike
 * repository under one, the path in other capitals, or the same owner and repository on another shared
 * host. Every major version of a popular module is that module.
 */
export function findGoLookalike(path: string, popular: ReadonlySet<string>): Lookalike | undefined {
  const base = goModuleBase(path);
  if (popular.has(base)) return undefined;
  const [host = '', owner = '', repo = '', ...sub] = base.split('/');
  if (!SHARED_GO_HOSTS.has(host) || repo === '') return undefined;
  for (const target of popular) {
    const [h = '', o = '', r = '', ...s] = target.split('/');
    if (!SHARED_GO_HOSTS.has(h) || s.join('/').toLowerCase() !== sub.join('/').toLowerCase()) continue;
    const sameOwner = o.toLowerCase() === owner.toLowerCase();
    const sameRepo = r.toLowerCase() === repo.toLowerCase();
    if (sameOwner && sameRepo) return { target, how: h === host ? 'same-letters' : 'host', strong: true };
    if (h !== host || sameOwner || !(sameRepo || nearPart(repo, r))) continue;
    const near = nearPart(owner, o);
    if (near) return { target, how: near, strong: true };
    const at = owner.toLowerCase().indexOf(o.toLowerCase());
    if (o.length >= 4 && at !== -1) return { target, how: 'added-word', extra: owner.slice(0, at) + owner.slice(at + o.length), strong: true };
  }
  return undefined;
}

/** "Did you mean" for a Go module that doesn't exist: a lookalike, or a popular module of the same name (github.com/gin/gin: github.com/gin-gonic/gin). */
export function suggestGoName(path: string, popular: ReadonlySet<string>): string | undefined {
  const parts = goModuleBase(path).split('/');
  // The path as given, then its likely module on a shared host (github.com/gin/gin/binding: github.com/gin/gin).
  for (const guess of [parts.join('/'), parts.slice(0, 3).join('/')]) {
    const name = guess.slice(guess.lastIndexOf('/') + 1).toLowerCase();
    const hit = findGoLookalike(guess, popular)?.target ?? [...popular].find((p) => p !== guess && p.slice(p.lastIndexOf('/') + 1).toLowerCase() === name);
    if (hit) return hit;
  }
  return suggestName(parts.join('/'), popular);
}
