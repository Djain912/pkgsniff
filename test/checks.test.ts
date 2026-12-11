import { describe, expect, it } from 'vitest';
import { evaluate, verdictOf } from '../src/checks.js';
import { NPM_POPULAR } from '../src/data/npm-popular.js';
import type { PackageFacts } from '../src/types.js';
import { daysAgo, facts, hoursAgo, NOW, policy } from './helpers.js';

const run = (f: PackageFacts, strict = false, relaxed = false) => {
  const findings = evaluate(f, policy({ strict, relaxed }), NOW, NPM_POPULAR);
  return { findings, verdict: verdictOf(findings, strict), checks: findings.map((x) => `${x.check}:${x.severity}`) };
};
const relaxed = (f: PackageFacts) => run(f, false, true);

describe('existence', () => {
  it('blocks a package that is not on the registry and only reports that', () => {
    const r = run(facts({ name: 'reqeusts', exists: false, version: undefined }));
    expect(r.verdict).toBe('block');
    expect(r.checks).toEqual(['existence:block']);
    expect(r.findings[0]!.message).toContain('hallucinated');
    expect(r.findings[0]!.message).toContain('Did you mean "request"?');
  });

  it('gives no suggestion when nothing popular is close', () => {
    const r = run(facts({ name: 'react-quantum-auth-bridge', exists: false }));
    expect(r.findings[0]!.message).not.toContain('Did you mean');
  });

  it('blocks a package with nothing installable', () => {
    const r = run(facts({ unresolvable: 'no version matches "^9"' }));
    expect(r.verdict).toBe('block');
    expect(r.findings[0]!.message).toContain('no version matches');
  });

  it('blocks npm security placeholders', () => {
    const r = run(facts({ version: '0.0.1-security', removedForSecurity: true }));
    expect(r.verdict).toBe('block');
    expect(r.findings[0]!.message).toContain('taken down as malicious');
  });
});

describe('age', () => {
  it('blocks packages younger than 30 days', () => {
    const r = run(facts({ createdAt: new Date(daysAgo(12)), weeklyDownloads: 50_000 }));
    expect(r.verdict).toBe('block');
    expect(r.checks).toContain('age:block');
    expect(r.findings.find((f) => f.check === 'age')!.message).toContain('12 days ago');
  });

  it('allows a package exactly at the limit', () => {
    expect(run(facts({ createdAt: new Date(daysAgo(30)) })).verdict).toBe('pass');
  });

  it('notes when a fresh version was held back', () => {
    const r = run(facts({ skippedNewer: { version: '1.1.0', publishedAt: new Date(hoursAgo(5)) } }));
    expect(r.verdict).toBe('pass');
    expect(r.checks).toEqual(['cooldown:info']);
  });

  it('warns when the version itself is inside the cooldown (exact pin)', () => {
    const r = run(facts({ versionPublishedAt: new Date(hoursAgo(10)) }));
    expect(r.verdict).toBe('warn');
    expect(r.checks).toContain('cooldown:warn');
  });

  it('warns when the creation date is missing on a widely used package', () => {
    expect(run(facts({ createdAt: undefined })).checks).toContain('age:warn');
  });

  it('blocks when the creation date is missing and usage does not vouch for it', () => {
    expect(run(facts({ createdAt: undefined, weeklyDownloads: 2_000 })).checks).toContain('age:block');
    expect(run(facts({ createdAt: undefined, weeklyDownloads: null })).checks).toContain('age:block');
  });
});

describe('popularity', () => {
  it('warns on fewer than 1,000 weekly downloads', () => {
    const r = run(facts({ weeklyDownloads: 40 }));
    expect(r.verdict).toBe('warn');
    expect(r.checks).toContain('popularity:warn');
  });

  it('only notes unknown downloads', () => {
    const r = run(facts({ weeklyDownloads: null }));
    expect(r.verdict).toBe('pass');
    expect(r.checks).toContain('popularity:info');
  });
});

describe('install scripts', () => {
  it('blocks install scripts on a package that is not established', () => {
    const r = run(facts({ installScripts: { postinstall: 'node steal.js' }, weeklyDownloads: 2_000 }));
    expect(r.verdict).toBe('block');
    expect(r.checks).toContain('install-scripts:block');
    expect(r.findings.find((f) => f.check === 'install-scripts')!.message).toContain('postinstall: node steal.js');
  });

  it('blocks install scripts on a popular package that is only months old', () => {
    const r = run(facts({ installScripts: { install: 'node x.js' }, createdAt: new Date(daysAgo(90)) }));
    expect(r.checks).toContain('install-scripts:block');
  });

  it('only warns for an established package such as esbuild', () => {
    const r = run(facts({ name: 'esbuild', installScripts: { postinstall: 'node install.js' } }));
    expect(r.verdict).toBe('warn');
    expect(r.checks).toEqual(['install-scripts:warn']);
  });

  it('blocks the established case too under --strict', () => {
    const r = run(facts({ name: 'esbuild', installScripts: { postinstall: 'node install.js' } }), true);
    expect(r.verdict).toBe('block');
  });

  describe('with --relaxed', () => {
    const scripts = { installScripts: { postinstall: 'node install.js' } };

    it('only notes install scripts on an established package', () => {
      const r = relaxed(facts({ name: 'esbuild', ...scripts }));
      expect(r.verdict).toBe('pass');
      expect(r.checks).toEqual(['install-scripts:info']);
    });

    it('warns instead of blocking for a package that is used but not established', () => {
      const r = relaxed(facts({ ...scripts, weeklyDownloads: 5_000 }));
      expect(r.verdict).toBe('warn');
      expect(r.findings[0]!.message).toContain('Allowed because of --relaxed');

      const young = relaxed(facts({ ...scripts, createdAt: new Date(daysAgo(90)) }));
      expect(young.checks).toEqual(['install-scripts:warn']);
    });

    it('warns when downloads are unknown, as on a private registry', () => {
      expect(relaxed(facts({ ...scripts, weeklyDownloads: null })).checks).toContain('install-scripts:warn');
    });

    it('still blocks obscure packages that run install scripts', () => {
      const r = relaxed(facts({ ...scripts, weeklyDownloads: 437 }));
      expect(r.verdict).toBe('block');
      expect(r.findings.find((f) => f.check === 'install-scripts')!.message).toContain('Blocked even with --relaxed');
    });

    it('leaves the other checks alone', () => {
      expect(relaxed(facts({ createdAt: new Date(daysAgo(12)) })).verdict).toBe('block');
      expect(relaxed(facts({ name: 'expresss', weeklyDownloads: 300 })).checks).toContain('name-similarity:block');
      expect(relaxed(facts({ exists: false })).verdict).toBe('block');
      expect(relaxed(facts({ weeklyDownloads: 40 })).checks).toEqual(['popularity:warn']);
    });
  });

  it('shortens very long scripts', () => {
    const r = run(facts({ installScripts: { postinstall: `curl ${'x'.repeat(200)}` }, weeklyDownloads: 10 }));
    const msg = r.findings.find((f) => f.check === 'install-scripts')!.message;
    expect(msg).toContain('...');
    expect(msg.length).toBeLessThan(250);
  });
});

describe('lookalike names', () => {
  it('blocks a little-used near-copy of a popular name', () => {
    const r = run(facts({ name: 'expresss', weeklyDownloads: 300 }));
    expect(r.verdict).toBe('block');
    expect(r.findings.find((f) => f.check === 'name-similarity')!.message).toContain('"express"');
  });

  it('blocks separator tricks', () => {
    expect(run(facts({ name: 'crossenv', weeklyDownloads: 50 })).checks).toContain('name-similarity:block');
  });

  it('only warns when the lookalike has real usage', () => {
    expect(run(facts({ name: 'expresss', weeklyDownloads: 50_000 })).checks).toEqual(['name-similarity:warn']);
  });

  it('blocks a lookalike whose downloads could not be fetched (fail closed)', () => {
    const r = run(facts({ name: 'expresss', weeklyDownloads: null }));
    expect(r.checks).toContain('name-similarity:block');
    expect(r.findings.find((x) => x.check === 'name-similarity')!.message).toContain('downloads are unknown');
  });

  it('trusts lookalikes with heavy usage', () => {
    expect(run(facts({ name: 'react-dnd', weeklyDownloads: 2_000_000 })).verdict).toBe('pass');
  });

  it('leaves popular packages alone', () => {
    expect(run(facts({ name: 'react' })).verdict).toBe('pass');
  });

  it('skips short names, where one letter apart is normal', () => {
    expect(run(facts({ name: 'qs2', weeklyDownloads: 500_000 })).verdict).toBe('pass');
    expect(run(facts({ name: 'pgg', weeklyDownloads: 5_000 })).checks).not.toContain('name-similarity:block');
  });
});

describe('deprecation and verdicts', () => {
  it('warns on deprecated versions', () => {
    const r = run(facts({ deprecated: 'Use foo instead' }));
    expect(r.verdict).toBe('warn');
    expect(r.findings[0]!.message).toBe('Deprecated: Use foo instead');
  });

  it('passes an old, popular, script-free package with no findings', () => {
    const r = run(facts({ name: 'lodash' }));
    expect(r.verdict).toBe('pass');
    expect(r.findings).toEqual([]);
  });

  it('turns warnings into a block only under --strict', () => {
    const warnOnly = [{ check: 'popularity' as const, severity: 'warn' as const, message: '' }];
    expect(verdictOf(warnOnly, false)).toBe('warn');
    expect(verdictOf(warnOnly, true)).toBe('block');
    expect(verdictOf([], true)).toBe('pass');
  });
});
