// Checks turned off for one package ("allow"), and agent mode, inside the guard: what reaches which
// package, its dependencies and the report.

import { describe, expect, it } from 'vitest';
import { npmAdapter, parseNpmSpec } from '../src/adapters/npm.js';
import { checkPackages } from '../src/guard.js';
import { allowHint, renderReport } from '../src/report.js';
import type { AllowRule, Policy } from '../src/types.js';
import { ctx, daysAgo, DL, hoursAgo, mockFetch, NOW, packument, policy, REG, type Route } from './helpers.js';

type Versions = Array<{ v: string; at: string; dependencies?: Record<string, string>; scripts?: Record<string, string> }>;
const pkg = (name: string, versions: Versions, downloads = 5_000_000): Record<string, Route> => ({
  [`${REG}/${name.replace('/', '%2F')}`]: { status: 200, body: packument({ name, versions }) },
  [`${DL}/${name}`]: { status: 200, body: { downloads } },
});
const REGISTRY = mockFetch({
  ...pkg('young-lib', [{ v: '1.0.0', at: daysAgo(10) }]),
  ...pkg('@acme/young', [{ v: '1.0.0', at: daysAgo(10) }]),
  ...pkg('quiet-lib', [{ v: '1.0.0', at: daysAgo(400) }], 40),
  ...pkg('fresh-lib', [{ v: '1.0.0', at: hoursAgo(30) }]),
  ...pkg('fresh-dep', [{ v: '1.0.0', at: daysAgo(2) }], 3),
  ...pkg('first-release', [{ v: '1.0.0', at: daysAgo(10), dependencies: { 'fresh-dep': '^1.0.0' } }]),
  ...pkg('native-lib', [{ v: '2.0.0', at: daysAgo(400), scripts: { postinstall: 'node build.js' } }]),
  ...pkg('app', [
    { v: '1.0.0', at: daysAgo(400) },
    { v: '1.1.0', at: daysAgo(100), dependencies: { 'young-lib': '^1.0.0' } },
  ]),
});
const rule = (name: string, checks: AllowRule['checks'], ecosystem: AllowRule['ecosystem'] = 'npm'): AllowRule => ({ ecosystem, name, checks, from: '.pkgsniff.json' });
const check = (spec: string, overrides: Partial<Policy>) =>
  checkPackages(npmAdapter, [parseNpmSpec(spec)], ctx(REGISTRY, { policy: policy(overrides) }));

describe('allow', () => {
  it('turns a check off for the package it names, by name or pattern, and says so', async () => {
    expect((await check('young-lib', {})).verdict).toBe('block');
    const allowed = await check('young-lib', { allow: [rule('young-lib', ['age'])] });
    expect(allowed.verdict).toBe('pass');
    expect(allowed.reports[0]!.findings).toContainEqual({ check: 'allow', severity: 'info', message: 'Not checked for this package: age (allowed in .pkgsniff.json).' });
    expect((await check('@acme/young', { allow: [rule('@acme/*', ['age'])] })).verdict).toBe('pass');
  });

  it("doesn't reach other ecosystems, or the package's dependencies", async () => {
    expect((await check('young-lib', { allow: [rule('young-lib', ['age'], 'pypi')] })).verdict).toBe('block');
    // app 1.1.0 adds young-lib: allowing app's age leaves young-lib's own age check on.
    const app = await check('app', { allow: [rule('app', ['age'])] });
    expect(app.verdict).toBe('block');
    expect(app.reports[0]!.findings.find((f) => f.check === 'new-dependencies')!.message).toContain('First published');
    expect((await check('app', { allow: [rule('young-lib', ['age'])] })).verdict).toBe('pass');
  });

  it("checks every dependency of a first release once age is allowed, since the age check didn't look at it", async () => {
    const result = await check('first-release', { allow: [rule('first-release', ['age'])] });
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings.find((f) => f.check === 'new-dependencies')!.message).toMatch(/^Dependency "fresh-dep@\^1.0.0": First published 2 days ago/);
  });

  it('accepts the new release of a package allowed to be new: the command it printed works', async () => {
    const first = await check('fresh-lib', { agent: 'Codex' });
    expect(allowHint(first)).toContain('pkgsniff checks allow npm:fresh-lib age');
    const allowed = await check('fresh-lib', { agent: 'Codex', allow: [rule('fresh-lib', ['age'])] });
    expect(allowed.verdict).toBe('pass');
  });
});

describe('accepted risks', () => {
  it('applies an entry for some versions only to those, and says why the others still block', async () => {
    const pinned: AllowRule = { ...rule('young-lib', ['age']), versions: ['1.0.0'], reason: 'reviewed by security', expires: '2027-06-30' };
    const ok = await check('young-lib', { allow: [pinned] });
    expect(ok.verdict).toBe('pass');
    expect(ok.reports[0]!.findings).toContainEqual({
      check: 'allow',
      severity: 'info',
      message: 'Not checked for this package: age (allowed in .pkgsniff.json: reviewed by security, until 2027-06-30).',
    });
    const other = await check('young-lib', { allow: [{ ...pinned, versions: ['0.9.0'] }] });
    expect(other.verdict).toBe('block');
    expect(other.reports[0]!.findings).toContainEqual({ check: 'allow', severity: 'info', message: 'age allowed in .pkgsniff.json for 0.9.0 only, not 1.0.0.' });
    expect(allowHint(other)).toContain('pkgsniff checks allow npm:young-lib age --version 1.0.0');
  });

  it('keeps cooldown on for a later release of a young package allowed to be new: a brand-new release is how a hijack shows', async () => {
    const registry = mockFetch(pkg('young-two', [{ v: '1.0.0', at: daysAgo(10) }, { v: '1.0.1', at: hoursAgo(2) }]));
    const pinned = await checkPackages(npmAdapter, [parseNpmSpec('young-two@1.0.1')], ctx(registry, { policy: policy({ allow: [rule('young-two', ['age'])], agent: 'Claude Code' }) }));
    expect(pinned.verdict).toBe('block');
    expect(pinned.reports[0]!.findings.map((f) => f.check)).toContain('cooldown');
  });
});

describe('agent mode', () => {
  it('blocks warnings, names the agent, and offers the command that allows the package', async () => {
    const result = await check('quiet-lib', { agent: 'Codex' });
    expect(result).toMatchObject({ verdict: 'block', mode: 'agent', agent: 'Codex' });
    expect(result.reports[0]!.installSpec).toBeUndefined();
    const text = renderReport(result, { color: false, now: NOW, mode: 'install' });
    expect(text).toContain('Blocked: nothing was installed. (Codex is installing it, so warnings block)');
    expect(text).toContain('pkgsniff checks allow npm:quiet-lib popularity');
    expect((await check('quiet-lib', {})).verdict).toBe('warn');
    expect(renderReport(result, { color: false, now: NOW, mode: 'check' })).toContain('Blocked. (Codex is checking it, so warnings block)');
  });

  it("doesn't stop everyday packages that run code at install time (esbuild, serde)", async () => {
    const result = await check('native-lib', { agent: 'Codex' });
    expect(result.verdict).toBe('pass');
    expect(result.reports[0]!.findings).toContainEqual(expect.objectContaining({ check: 'install-scripts', severity: 'info' }));
    expect((await check('native-lib', { strict: true })).verdict).toBe('block');
  });

  it('offers no allow command for what a user should never wave through', async () => {
    const missing = mockFetch({ [`${REG}/no-such-pkg`]: { status: 404, body: {} } });
    const result = await checkPackages(npmAdapter, [parseNpmSpec('no-such-pkg')], ctx(missing, { policy: policy({ agent: 'Codex' }) }));
    expect(result.verdict).toBe('block');
    expect(allowHint(result)).toBeUndefined();
  });
});
