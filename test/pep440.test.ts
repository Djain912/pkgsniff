import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  filterVersions,
  parseSpecifiers,
  parseVersion,
  satisfies,
  sortNewestFirst,
  versionKey,
} from '../src/adapters/pep440.js';

const cmp = (a: string, b: string) => compareVersions(parseVersion(a)!, parseVersion(b)!);
const ok = (version: string, spec: string) => satisfies(version, parseSpecifiers(spec)!);

describe('versions', () => {
  it('parses and normalises the PEP 440 forms', () => {
    expect(parseVersion('1!2.0.3rc1.post2.dev3+ubuntu.1')).toEqual({
      epoch: 1,
      release: [2, 0, 3],
      pre: ['rc', 1],
      post: 2,
      dev: 3,
      local: ['ubuntu', 1],
    });
    expect(versionKey('1.0.0')).toBe('1');
    expect(versionKey('v1.0-ALPHA.2')).toBe('1a2');
    expect(versionKey('2.0-1')).toBe('2.post1');
    expect(versionKey('1.0preview3')).toBe('1rc3');
    expect(parseVersion('not-a-version')).toBeUndefined();
  });

  it('orders releases the way pip does', () => {
    const ordered = ['1.0.dev1', '1.0a1', '1.0a2.dev1', '1.0a2', '1.0b1', '1.0rc1', '1.0', '1.0+local', '1.0.post1.dev1', '1.0.post1', '1.1', '1!0.5'];
    for (let i = 1; i < ordered.length; i++) expect(cmp(ordered[i - 1]!, ordered[i]!)).toBe(-1);
    expect(cmp('1.0', '1.0.0')).toBe(0);
    expect(sortNewestFirst(['1.2', 'junk', '1.10', '1.9'])).toEqual(['1.10', '1.9', '1.2', 'junk']);
  });
});

describe('specifiers', () => {
  it.each([
    ['2.31.0', '==2.31', true],
    ['2.31.1', '==2.31', false],
    ['2.31.1', '==2.31.*', true],
    ['2.32.0', '==2.31.*', false],
    ['2.31.0', '!=2.31.0', false],
    ['2.4.1', '~=2.4', true],
    ['3.0', '~=2.4', false],
    ['2.4.9', '~=2.4.1', true],
    ['2.5.0', '~=2.4.1', false],
    ['2.9', '>=2,<3', true],
    ['3.0a1', '<3.0', false],
    ['3.0a1', '<3.0rc1', true],
    ['1.0.post1', '>1.0', false],
    ['1.0.1', '>1.0', true],
    ['1.0+local', '==1.0', true],
    ['1.0+local', '==1.0+other', false],
    ['1.0+local', '>1.0', false],
    ['foo', '===foo', true],
  ])('%s against %s -> %s', (version, spec, expected) => {
    expect(ok(version, spec)).toBe(expected);
  });

  it('rejects invalid specifiers', () => {
    for (const bad of ['>=', '=>1.0', '~=1', '>=1.*', '<1.0+local', 'requests']) {
      expect(parseSpecifiers(bad)).toBeUndefined();
    }
    expect(parseSpecifiers('')).toEqual([]);
  });

  it('leaves pre-releases out unless asked for or nothing else matches', () => {
    const all = ['1.0', '1.1', '2.0b1'];
    expect(filterVersions(all, [])).toEqual(['1.0', '1.1']);
    expect(filterVersions(all, parseSpecifiers('>=2.0b1')!)).toEqual(['2.0b1']);
    expect(filterVersions(all, parseSpecifiers('>=1.5')!)).toEqual(['2.0b1']);
  });
});
