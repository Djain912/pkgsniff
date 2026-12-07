// Maven's version ordering (org.apache.maven.artifact.versioning.ComparableVersion):
// 1.0-alpha1 < 1.0-beta < 1.0-M1 < 1.0-rc1 < 1.0-SNAPSHOT < 1.0 = 1.0.0 = 1.0-ga < 1.0-sp1 < 1.0-foo < 1.0.1.

type Item = { kind: 'int'; value: bigint } | { kind: 'string'; value: string } | { kind: 'list'; items: Item[] };

const QUALIFIERS = ['alpha', 'beta', 'milestone', 'rc', 'snapshot', '', 'sp'];
const ALIASES: Record<string, string> = { ga: '', final: '', release: '', cr: 'rc' };
const RELEASE = String(QUALIFIERS.indexOf(''));

/** Sort key of a qualifier; unknown qualifiers sort after "sp", alphabetically. */
function qualifierKey(q: string): string {
  const i = QUALIFIERS.indexOf(q);
  return i === -1 ? `${QUALIFIERS.length}-${q}` : String(i);
}

function stringItem(text: string, followedByDigit: boolean): Item {
  let value = text;
  if (followedByDigit && value.length === 1) value = value === 'a' ? 'alpha' : value === 'b' ? 'beta' : value === 'm' ? 'milestone' : value;
  return { kind: 'string', value: ALIASES[value] ?? value };
}

function parseItem(isDigit: boolean, text: string): Item {
  return isDigit ? { kind: 'int', value: BigInt(text) } : stringItem(text, false);
}

function isNull(item: Item): boolean {
  if (item.kind === 'int') return item.value === 0n;
  if (item.kind === 'string') return qualifierKey(item.value) === RELEASE;
  return item.items.length === 0;
}

/** Drops trailing zeros and release qualifiers: 1.0.0 == 1, 1-ga == 1. */
function normalize(list: Item & { kind: 'list' }): void {
  for (let i = list.items.length - 1; i >= 0; i--) {
    const last = list.items[i]!;
    if (isNull(last)) list.items.splice(i, 1);
    else if (last.kind !== 'list') break;
  }
}

function parse(version: string): Item & { kind: 'list' } {
  const v = version.toLowerCase();
  const root: Item & { kind: 'list' } = { kind: 'list', items: [] };
  let list = root;
  const stack = [root];
  let isDigit = false;
  let start = 0;
  const push = (item: Item) => list.items.push(item);
  const sublist = () => {
    const next: Item & { kind: 'list' } = { kind: 'list', items: [] };
    push(next);
    list = next;
    stack.push(next);
  };

  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (c === '.' || c === '-') {
      push(i === start ? { kind: 'int', value: 0n } : parseItem(isDigit, v.slice(start, i)));
      start = i + 1;
      if (c === '-') sublist();
    } else if (c >= '0' && c <= '9') {
      if (!isDigit && i > start) {
        // "rc1": the letters become a qualifier, the number starts a sublist.
        push(stringItem(v.slice(start, i), true));
        start = i;
        sublist();
      }
      isDigit = true;
    } else {
      if (isDigit && i > start) {
        push(parseItem(true, v.slice(start, i)));
        start = i;
        sublist();
      }
      isDigit = false;
    }
  }
  if (v.length > start) push(parseItem(isDigit, v.slice(start)));
  while (stack.length > 0) normalize(stack.pop()!);
  return root;
}

/** Compares an item with "nothing there" (a shorter version). */
function compareWithNull(item: Item): number {
  if (item.kind === 'int') return item.value === 0n ? 0 : 1;
  if (item.kind === 'string') return qualifierKey(item.value) < RELEASE ? -1 : qualifierKey(item.value) > RELEASE ? 1 : 0;
  return item.items.length === 0 ? 0 : compareWithNull(item.items[0]!);
}

function compareItems(a: Item, b: Item): number {
  if (a.kind === 'int') {
    if (b.kind === 'int') return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
    return 1; // numbers sort after qualifiers and sublists
  }
  if (a.kind === 'string') {
    if (b.kind === 'string') {
      const x = qualifierKey(a.value);
      const y = qualifierKey(b.value);
      return x < y ? -1 : x > y ? 1 : 0;
    }
    return -1;
  }
  if (b.kind === 'int') return -1;
  if (b.kind === 'string') return 1;
  const n = Math.max(a.items.length, b.items.length);
  for (let i = 0; i < n; i++) {
    const x = a.items[i];
    const y = b.items[i];
    const r = x === undefined ? (y === undefined ? 0 : -compareWithNull(y)) : y === undefined ? compareWithNull(x) : compareItems(x, y);
    if (r !== 0) return r;
  }
  return 0;
}

/** Negative when a < b, as Maven orders versions. */
export function compareMavenVersions(a: string, b: string): number {
  return compareItems(parse(a), parse(b));
}

const PRE_RELEASE = new Set(['alpha', 'beta', 'milestone', 'rc', 'cr', 'snapshot', 'preview', 'pre', 'ea', 'eap', 'dev', 'incubating', 'nightly']);

/** "1.0-RC1", "2.0.0-M3", "1.1-beta-2", "3.0-SNAPSHOT": versions people don't get unless they ask. */
export function isMavenPreRelease(version: string): boolean {
  const tokens = version.toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  return tokens.some((t, i) => PRE_RELEASE.has(t) || (/^[abm]$/.test(t) && /^\d/.test(tokens[i + 1] ?? '')));
}
