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

function nearest(
  name: string,
  candidates: ReadonlySet<string>,
  limitFor: (length: number) => number,
): string | undefined {
  if (candidates.has(name)) return undefined;
  const lower = name.toLowerCase();
  const squashed = squash(name);
  let best: { name: string; distance: number } | undefined;
  for (const candidate of candidates) {
    if (squash(candidate) === squashed) return candidate;
    const limit = limitFor(Math.min(lower.length, candidate.length));
    if (limit === 0 || Math.abs(candidate.length - lower.length) > limit) continue;
    const distance = editDistance(lower, candidate, limit);
    if (distance <= limit && (best === undefined || distance < best.distance)) {
      best = { name: candidate, distance };
    }
  }
  return best?.name;
}

/**
 * The popular package `name` seems to imitate, if any. Strict on purpose: short
 * names are skipped because many legitimate short names are one letter apart.
 */
export function findLookalike(name: string, popular: ReadonlySet<string>): string | undefined {
  return nearest(name, popular, (len) => (len < 5 ? 0 : len < 9 ? 1 : 2));
}

/** Looser match for "did you mean" hints on names that don't exist. */
export function suggestName(name: string, popular: ReadonlySet<string>): string | undefined {
  return nearest(name, popular, (len) => (len < 4 ? 1 : 2));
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
