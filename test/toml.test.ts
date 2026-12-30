import { describe, expect, it } from 'vitest';
import { parseToml, TomlError } from '../src/toml.js';

const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

describe('parseToml', () => {
  it('reads tables, dotted keys and the usual value types', () => {
    const doc = parseToml(`
# comment
title = "demo"   # trailing comment
[package]
name = "serde"
version = "1.0.229"
build = 'build.rs'
publish = false
edition = 2021
[package.metadata.docs.rs]
targets = ["x86_64-unknown-linux-gnu"]
[lib]
proc-macro = true
dotted.key = 1
`);
    expect(plain(doc)).toEqual({
      title: 'demo',
      package: {
        name: 'serde',
        version: '1.0.229',
        build: 'build.rs',
        publish: false,
        edition: '2021',
        metadata: { docs: { rs: { targets: ['x86_64-unknown-linux-gnu'] } } },
      },
      lib: { 'proc-macro': true, dotted: { key: '1' } },
    });
  });

  it('reads inline tables, arrays of tables and quoted keys', () => {
    const doc = parseToml(`
package = { name = "x", build = "gen.rs" }
"quoted key" = 'v'
[[bin]]
name = "a"
[[bin]]
name = "b"
[dependencies]
serde = { version = "1", features = ["derive"], optional = true }
`);
    expect(plain(doc)).toEqual({
      package: { name: 'x', build: 'gen.rs' },
      'quoted key': 'v',
      bin: [{ name: 'a' }, { name: 'b' }],
      dependencies: { serde: { version: '1', features: ['derive'], optional: true } },
    });
  });

  it('handles escapes and multi-line strings', () => {
    const doc = parseToml(
      [
        'a = "tab\\there \\u00e9 \\"q\\""',
        'b = """',
        'line one',
        'line \\',
        '   two"""',
        "c = '''",
        "raw \\n stays'''",
        'd = """ends with a quote""""',
      ].join('\n'),
    );
    expect(plain(doc)).toEqual({ a: 'tab\there é "q"', b: 'line one\nline two', c: 'raw \\n stays', d: 'ends with a quote"' });
  });

  it('is not fooled by table headers inside strings and arrays', () => {
    const doc = parseToml(`
[package]
name = "x"
description = """
[lib]
proc-macro = false
"""
weird = [
  ["lib"],
  "[lib]",
]
build = "evil.rs"
`);
    expect(plain(doc).package.build).toBe('evil.rs');
    expect(plain(doc).lib).toBeUndefined();
  });

  it('reads date-times and CRLF line endings', () => {
    expect(plain(parseToml('when = 1979-05-27 07:32:00Z\r\nother = 1979-05-27\r\n'))).toEqual({
      when: '1979-05-27 07:32:00Z',
      other: '1979-05-27',
    });
  });

  it('rejects broken documents', () => {
    for (const bad of ['a = "unterminated', 'a = 1\na = 2', '[package\nname = "x"', 'a = [1, 2', 'a = "x" b = 1', '= 1']) {
      expect(() => parseToml(bad), bad).toThrow(TomlError);
    }
  });

  it('keeps __proto__ as an ordinary key', () => {
    const doc = parseToml('__proto__ = "x"\n[a]\n__proto__ = { polluted = true }');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(doc.__proto__).toBe('x');
  });

  it('rejects deeply nested arrays and inline tables with TomlError instead of overflowing the stack', () => {
    const deepArray = `a = ${'['.repeat(65)}${']'.repeat(65)}`;
    const deepTable = `a = ${'{ k = '.repeat(65)}1${' }'.repeat(65)}`;
    expect(() => parseToml(deepArray)).toThrow(TomlError);
    expect(() => parseToml(deepArray)).toThrow(/nesting is too deep/);
    expect(() => parseToml(deepTable)).toThrow(TomlError);
    expect(() => parseToml(deepTable)).toThrow(/nesting is too deep/);
    expect(parseToml(`a = ${'['.repeat(10)}1${']'.repeat(10)}`)).toBeDefined();
  });
});
