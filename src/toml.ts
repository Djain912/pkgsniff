/**
 * A small TOML reader, enough for Cargo.toml: tables, arrays of tables, dotted and quoted
 * keys, all four string kinds, arrays and inline tables. Numbers, dates and times are kept
 * as their text. It parses the whole document properly (brackets inside strings and
 * arrays included), so a crafted manifest can't hide a key behind a fake table header.
 */

export type TomlValue = string | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

export class TomlError extends Error {
  override name = 'TomlError';
}

const BARE_KEY = /[A-Za-z0-9_-]+/y;
const SCALAR = /[0-9A-Za-z_+.:-]+/y;
const TIME_AFTER_DATE = / [0-9]{2}:[0-9]{2}[0-9A-Za-z_+.:-]*/y;
const ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };

const MAX_DEPTH = 64;

const newTable = (): TomlTable => Object.create(null) as TomlTable;
const isTable = (v: TomlValue | undefined): v is TomlTable => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseToml(source: string): TomlTable {
  const src = source.replace(/^\uFEFF/, '');
  const n = src.length;
  let i = 0;
  let depth = 0;
  const root = newTable();
  let current = root;

  const fail = (what: string): never => {
    const line = src.slice(0, i).split('\n').length;
    throw new TomlError(`${what} (line ${line})`);
  };
  const skipSpaces = () => {
    while (src[i] === ' ' || src[i] === '\t') i++;
  };
  const skipComment = () => {
    if (src[i] === '#') while (i < n && src[i] !== '\n') i++;
  };
  /** Spaces, comments and newlines: allowed between array items and (TOML 1.1) inline-table entries. */
  const skipBlank = () => {
    for (;;) {
      skipSpaces();
      skipComment();
      if (src[i] === '\n') i++;
      else if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
      else return;
    }
  };
  const endOfLine = () => {
    skipSpaces();
    skipComment();
    if (i >= n) return;
    if (src[i] === '\r') i++;
    if (src[i] !== '\n') fail('expected the end of the line');
    i++;
  };
  const sticky = (re: RegExp): string | undefined => {
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) return undefined;
    i = re.lastIndex;
    return m[0];
  };

  function escape(): string {
    const c = src[i++];
    if (c === undefined) return fail('unfinished escape');
    const simple = ESCAPES[c];
    if (simple !== undefined) return simple;
    const digits = c === 'u' ? 4 : c === 'U' ? 8 : c === 'x' ? 2 : 0;
    if (digits === 0) return fail(`unknown escape \\${c}`);
    const hex = src.slice(i, i + digits);
    if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== digits) fail('bad unicode escape');
    i += digits;
    const code = Number.parseInt(hex, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail('bad unicode escape');
    return String.fromCodePoint(code);
  }

  function basicString(): string {
    const multi = src.startsWith('"""', i);
    i += multi ? 3 : 1;
    if (multi && src[i] === '\n') i++;
    else if (multi && src[i] === '\r' && src[i + 1] === '\n') i += 2;
    let out = '';
    for (;;) {
      if (i >= n) return fail('unterminated string');
      const c = src[i]!;
      if (c === '"') {
        if (!multi) {
          i++;
          return out;
        }
        let quotes = 0;
        while (src[i + quotes] === '"') quotes++;
        if (quotes >= 3) {
          if (quotes > 5) fail('too many quotes');
          out += '"'.repeat(quotes - 3);
          i += quotes;
          return out;
        }
        out += '"'.repeat(quotes);
        i += quotes;
      } else if (c === '\\') {
        i++;
        if (multi && /^[ \t]*\r?\n/.test(src.slice(i, i + 64))) {
          // Line-ending backslash: drop the newline and the whitespace after it.
          while (/[ \t\r\n]/.test(src[i] ?? '')) i++;
        } else out += escape();
      } else if (c === '\n' && !multi) {
        return fail('newline in a string');
      } else {
        out += c;
        i++;
      }
    }
  }

  function literalString(): string {
    const multi = src.startsWith("'''", i);
    i += multi ? 3 : 1;
    if (multi && src[i] === '\n') i++;
    else if (multi && src[i] === '\r' && src[i + 1] === '\n') i += 2;
    const start = i;
    for (;;) {
      if (i >= n) return fail('unterminated string');
      const c = src[i]!;
      if (c === "'") {
        if (!multi) return src.slice(start, i++);
        let quotes = 0;
        while (src[i + quotes] === "'") quotes++;
        if (quotes >= 3) {
          if (quotes > 5) fail('too many quotes');
          const out = src.slice(start, i) + "'".repeat(quotes - 3);
          i += quotes;
          return out;
        }
        i += quotes;
      } else if (c === '\n' && !multi) {
        return fail('newline in a string');
      } else i++;
    }
  }

  function key(): string[] {
    const parts: string[] = [];
    for (;;) {
      skipSpaces();
      const c = src[i];
      let part: string | undefined;
      if (c === '"') {
        if (src.startsWith('"""', i)) fail('multi-line strings cannot be keys');
        part = basicString();
      } else if (c === "'") {
        if (src.startsWith("'''", i)) fail('multi-line strings cannot be keys');
        part = literalString();
      } else part = sticky(BARE_KEY);
      if (part === undefined) return fail('expected a key');
      parts.push(part);
      skipSpaces();
      if (src[i] !== '.') return parts;
      i++;
    }
  }

  function value(): TomlValue {
    const c = src[i];
    if (c === '"') return basicString();
    if (c === "'") return literalString();
    if (c === '[') {
      if (++depth > MAX_DEPTH) fail('nesting is too deep');
      try {
        i++;
        const items: TomlValue[] = [];
        for (;;) {
          skipBlank();
          if (src[i] === ']') {
            i++;
            return items;
          }
          items.push(value());
          skipBlank();
          if (src[i] === ',') i++;
          else if (src[i] === ']') {
            i++;
            return items;
          } else fail('expected , or ] in an array');
        }
      } finally {
        depth--;
      }
    }
    if (c === '{') {
      if (++depth > MAX_DEPTH) fail('nesting is too deep');
      try {
        i++;
        const table = newTable();
        for (;;) {
          skipBlank();
          if (src[i] === '}') {
            i++;
            return table;
          }
          const path = key();
          if (src[i] !== '=') fail('expected = in an inline table');
          i++;
          skipSpaces();
          assign(table, path, value());
          skipBlank();
          if (src[i] === ',') i++;
          else if (src[i] === '}') {
            i++;
            return table;
          } else fail('expected , or } in an inline table');
        }
      } finally {
        depth--;
      }
    }
    const token = sticky(SCALAR);
    if (token === undefined) return fail('expected a value');
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (/^\d{4}-\d{2}-\d{2}$/.test(token)) return token + (sticky(TIME_AFTER_DATE) ?? '');
    return token;
  }

  /** Sets a dotted key below `table`; keys can't be set twice. */
  function assign(table: TomlTable, path: string[], v: TomlValue): void {
    let t = table;
    for (const part of path.slice(0, -1)) {
      const existing = t[part];
      if (existing === undefined) t = t[part] = newTable();
      else if (isTable(existing)) t = existing;
      else return fail(`"${part}" is not a table`);
    }
    const last = path.at(-1)!;
    if (Object.hasOwn(t, last)) fail(`"${path.join('.')}" is defined twice`);
    t[last] = v;
  }

  /** The table a [header] or [[header]] refers to, created as needed. */
  function header(path: string[], arrayOfTables: boolean): TomlTable {
    let t = root;
    for (const part of path.slice(0, -1)) {
      const existing = t[part];
      if (existing === undefined) t = t[part] = newTable();
      else if (isTable(existing)) t = existing;
      else if (Array.isArray(existing) && isTable(existing.at(-1))) t = existing.at(-1) as TomlTable;
      else return fail(`"${part}" is not a table`);
    }
    const last = path.at(-1)!;
    const existing = t[last];
    if (arrayOfTables) {
      const table = newTable();
      if (existing === undefined) t[last] = [table];
      else if (Array.isArray(existing)) existing.push(table);
      else fail(`"${path.join('.')}" is not an array of tables`);
      return table;
    }
    if (existing === undefined) return (t[last] = newTable());
    if (isTable(existing)) return existing;
    return fail(`"${path.join('.')}" is not a table`);
  }

  while (i < n) {
    skipBlank();
    if (i >= n) break;
    if (src[i] === '[') {
      const arrayOfTables = src[i + 1] === '[';
      i += arrayOfTables ? 2 : 1;
      const path = key();
      if (!src.startsWith(arrayOfTables ? ']]' : ']', i)) fail('expected ] after a table name');
      i += arrayOfTables ? 2 : 1;
      current = header(path, arrayOfTables);
      endOfLine();
    } else {
      const path = key();
      if (src[i] !== '=') fail('expected =');
      i++;
      skipSpaces();
      assign(current, path, value());
      endOfLine();
    }
  }
  return root;
}

/** The table at `key`, if that is a table. */
export function tableAt(table: TomlTable | undefined, key: string): TomlTable | undefined {
  const v = table?.[key];
  return isTable(v) ? v : undefined;
}
