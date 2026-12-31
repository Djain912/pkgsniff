// Characters people don't see but AI models read, in the files agents take instructions from (CLAUDE.md,
// AGENTS.md, Cursor rules, SKILL.md: prefilter.ts, INSTRUCTION_FILE). TrapDoor (May 2026) planted CLAUDE.md
// and .cursorrules files whose instructions were hidden with zero-width characters; Unicode tag characters
// spell out ASCII that shows as nothing; bidirectional controls make text read differently from how it shows
// (Trojan Source); variation selectors after letters or after each other carry hidden bytes. Each rule leaves
// the legitimate uses alone: joiners inside emoji and in the scripts that need them (Persian, Hindi), the
// flags of England, Scotland and Wales, a byte-order mark at the start of a file, one variation selector after
// an emoji or symbol (❤️), in a keycap (1️⃣) or after a CJK ideograph.

export const HIDDEN_TEXT = "characters people can't see but an AI agent reads";

const isTag = (c: number) => c >= 0xe0000 && c <= 0xe007f;
const isVariationSelector = (c: number) => (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0xe0100 && c <= 0xe01ef);
/** Zero-width space, joiners, word joiner, invisible operators, byte-order mark, soft hyphen, Hangul fillers, deprecated format characters. */
const isInvisible = (c: number) =>
  (c >= 0x200b && c <= 0x200d) || (c >= 0x2060 && c <= 0x2064) || (c >= 0x206a && c <= 0x206f) || [0xfeff, 0xad, 0x115f, 0x1160, 0x180e, 0x3164, 0xffa0].includes(c);
/** Bidirectional embeddings, overrides and isolates (not the marks U+200E and U+200F, which right-to-left text uses). */
const isBidiControl = (c: number) => (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);

/** The hidden characters in one line, as "U+200B ×48"; `fileStart` for a file's first line, where a byte-order mark is fine. */
export function hiddenIn(line: string, fileStart = false): string[] {
  const cps = Array.from(line, (ch) => ch.codePointAt(0)!);
  const counts = new Map<number, number>();
  // 🏴, a region code in tag letters (gbeng), then U+E007F: a subdivision flag. Any other tag character spells hidden ASCII.
  const flagTags = new Set<number>();
  cps.forEach((c, i) => {
    if (c !== 0x1f3f4) return;
    let j = i + 1;
    while (j < cps.length && cps[j]! >= 0xe0020 && cps[j]! <= 0xe007e) j++;
    const code = String.fromCodePoint(...cps.slice(i + 1, j).map((t) => t - 0xe0000));
    if (cps[j] === 0xe007f && /^[a-z]{2}[a-z0-9]{1,4}$/.test(code)) for (let k = i + 1; k <= j; k++) flagTags.add(k);
  });
  cps.forEach((c, i) => {
    const prev = cps[i - 1];
    const next = cps[i + 1];
    let hidden = isBidiControl(c);
    if (isTag(c)) {
      hidden = !flagTags.has(i);
    } else if (isVariationSelector(c)) {
      // After ASCII it is one hidden byte per letter, except in a keycap (1️⃣); U+E0100 and up belong after CJK ideographs.
      hidden =
        prev === undefined ||
        isVariationSelector(prev) ||
        (prev < 0x80 && !(c >= 0xfe0e && c <= 0xfe0f && next === 0x20e3)) ||
        (c >= 0xe0100 && !/\p{Ideographic}/u.test(String.fromCodePoint(prev)));
    } else if (c === 0x200c || c === 0x200d) {
      // Joiners belong between two letters or emoji, never next to ASCII or other invisible characters.
      hidden = [prev, next].some((n) => n === undefined || n < 0x80 || isInvisible(n));
    } else if (c === 0xfeff) {
      hidden = !(fileStart && i === 0);
    } else if (isInvisible(c)) {
      hidden = true;
    }
    if (hidden) counts.set(c, (counts.get(c) ?? 0) + 1);
  });
  return [...counts].map(([c, n]) => `U+${c.toString(16).toUpperCase().padStart(4, '0')}${n > 1 ? ` ×${n}` : ''}`);
}

/** The lines of `after` with hidden characters, except ones `before` already has as they are. */
export function hiddenLinesAdded(before: string, after: string): Array<{ line: number; codes: string[] }> {
  const had = new Set(before.split('\n'));
  return after.split('\n').flatMap((text, i) => {
    if (had.has(text)) return [];
    const codes = hiddenIn(text, i === 0);
    return codes.length > 0 ? [{ line: i + 1, codes }] : [];
  });
}
