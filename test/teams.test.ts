// Phase 4, teams: the organization's policy file, accepted risks (allow entries with a reason, an expiry and
// versions), the rules for them, "pkgsniff checks allow" writing them, and ci showing the ones a change adds.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../src/args.js';
import { runChecksCommand } from '../src/checks-command.js';
import { annotations, reviewProjectFile, summary, type CiResult } from '../src/ci.js';
import { allowNote, loadConfig, managedPolicyPath } from '../src/config.js';
import { policyFor } from '../src/setup.js';
import { decideEdit } from '../src/hook/edits.js';
import { readableConfig } from '../src/hook/hook-config.js';
import { hookRoute } from '../src/hook/prefilter.js';
import { envNameProblem, loosensPkgsniff } from '../src/hook/raw-installs.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pkgsniff-teams-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const write = (file: string, value: unknown) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const NOW = new Date('2027-03-01T12:00:00Z');
const policyFile = () => join(dir, 'org', 'policy.json');
const projectFile = () => join(dir, 'proj', '.pkgsniff.json');
/** The project's file is passed in, as ci does with the base commit's, so it counts as trusted. */
const load = (project?: unknown, managed?: unknown, more: Partial<Parameters<typeof loadConfig>[0]> = {}) => {
  if (managed !== undefined) write(policyFile(), managed);
  return loadConfig({
    cwd: join(dir, 'proj'),
    env: {},
    userFile: null,
    managedFile: policyFile(),
    now: NOW,
    project: project === undefined ? null : { file: projectFile(), text: JSON.stringify(project) },
    ...more,
  });
};

describe("the organization's policy file", () => {
  it('lives where administrators put machine-wide settings', () => {
    expect(managedPolicyPath({ ProgramData: 'D:\\ProgramData' }, 'win32')).toBe(join('D:\\ProgramData', 'pkgsniff', 'policy.json'));
    expect(managedPolicyPath({}, 'darwin')).toBe('/Library/Application Support/pkgsniff/policy.json');
    expect(managedPolicyPath({}, 'linux')).toBe('/etc/pkgsniff/policy.json');
  });

  it('locks on what it turns on, against the project, the environment and the command line', () => {
    const c = load({ checks: { vulnerabilities: false } }, { checks: { vulnerabilities: true } }, { env: { PKGSNIFF_DISABLE: 'vulnerabilities' }, disable: ['vulnerabilities'] });
    expect(c.checks.has('vulnerabilities')).toBe(true);
    expect(c.sources.get('vulnerabilities')).toBe(policyFile());
    expect(c.managed).toBe(policyFile());
    expect(c.files[0]).toBe(policyFile());
  });

  it('starts everyone from what it turns off, which a project may turn back on', () => {
    expect(load(undefined, { checks: { popularity: false } }).checks.has('popularity')).toBe(false);
    expect(load({ checks: { popularity: true } }, { checks: { popularity: false } }).checks.has('popularity')).toBe(true);
    expect(() => load(undefined, { checks: { existence: false } })).toThrow(/can't be turned off/);
  });

  it('sets thresholds the others can raise but not lower, and adds its names and allow entries', () => {
    const c = load(
      { thresholds: { minPackageAgeDays: 7, lowDownloads: 50_000 } },
      { thresholds: { minPackageAgeDays: 60, lowDownloads: 10 }, privateNames: ['@acme/*'], allow: { 'npm:internal-tool': ['age'] } },
    );
    expect(c.thresholds.minPackageAgeDays).toBe(60);
    expect(c.thresholds.lowDownloads).toBe(50_000);
    expect(load(undefined, { thresholds: { lowDownloads: 10 } }).thresholds.lowDownloads).toBe(10);
    expect(c.privateNames).toContain('@acme/*');
    expect(c.allow).toContainEqual(expect.objectContaining({ ecosystem: 'npm', name: 'internal-tool', from: policyFile() }));
  });

  it("doesn't let a pattern turn off what it locks on, or ask to trust a file for what it overrides", () => {
    const c = load({ allow: { 'npm:*': ['age', 'popularity'] } }, { checks: { age: true } });
    expect(c.allow).toEqual([expect.objectContaining({ name: '*', checks: ['popularity'] })]);
    expect(c.notApplied).toEqual([`npm:* in ${projectFile()}: age is locked on by ${policyFile()}`]);
    write(projectFile(), { checks: { popularity: false, vulnerabilities: false }, thresholds: { minPackageAgeDays: 10 } });
    const untrusted = loadConfig({ cwd: join(dir, 'proj'), env: {}, userFile: null, managedFile: policyFile(), now: NOW, trustFile: join(dir, 'trusted.json') });
    write(policyFile(), { checks: { popularity: false }, thresholds: { minPackageAgeDays: 20 } });
    const overridden = loadConfig({ cwd: join(dir, 'proj'), env: {}, userFile: null, managedFile: policyFile(), now: NOW, trustFile: join(dir, 'trusted.json') });
    expect(untrusted.untrusted).toEqual(['popularity']);
    expect(overridden.untrusted).toEqual([]);
    expect(overridden.ignored).toEqual([]);
  });

  it("keeps agents' notes about fixed holes when the policy only restates the default", () => {
    const c = load(undefined, { checks: { vulnerabilities: false } });
    expect(policyFor({ strict: false, relaxed: false, agent: 'Claude Code' }, c).staleVersions).toBe(true);
  });

  it('stops pkgsniff when it cannot be read, rather than running without it', () => {
    expect(() => load(undefined, '{ not json')).toThrow(/Could not read/);
  });
});

describe('accepted risks', () => {
  const risk = { checks: ['age'], reason: 'vetted by security', expires: '2027-06-30', versions: ['1.3.0'] };

  it('reads an allow entry with a reason, an expiry and versions, next to the plain form', () => {
    const c = load({ allow: { 'npm:left-pad': risk, 'npm:other': ['popularity'] } });
    expect(c.allow).toEqual([
      { ecosystem: 'npm', name: 'left-pad', ...risk, from: projectFile() },
      { ecosystem: 'npm', name: 'other', checks: ['popularity'], from: projectFile() },
    ]);
  });

  it.each([
    [{ ...risk, by: 'me' }, /Unknown setting "by"/],
    [{ ...risk, expires: '2027-02-30' }, /must be a date/],
    [{ ...risk, versions: [] }, /must list versions/],
    [{ ...risk, reason: ' ' }, /must be some text/],
    [{ reason: 'x' }, /must list the checks/],
    [{ ...risk, checks: ['malware'] }, /can't be turned off for one package/],
  ])('refuses %j', (entry, error) => expect(() => load({ allow: { 'npm:x': entry } })).toThrow(error));

  it('refuses versions for a repository, and unknown acceptedRisks settings', () => {
    expect(() => load({ allow: { 'github:a/b': { checks: ['age'], versions: ['1'] } } })).toThrow(/a repository has no versions/);
    expect(() => load({ acceptedRisks: { maxAge: 3 } })).toThrow(/Unknown setting "maxAge"/);
    expect(() => load({ acceptedRisks: { maxDays: -1 } })).toThrow(/whole number/);
  });

  it('stops applying the day after it expires, and says so', () => {
    expect(load({ allow: { 'npm:x': { checks: ['age'], expires: '2027-03-01' } } }).allow).toHaveLength(1);
    const c = load({ allow: { 'npm:x': { checks: ['age'], expires: '2027-02-28' } } });
    expect(c.allow).toEqual([]);
    expect(c.notApplied).toEqual([`npm:x in ${projectFile()}: it expired on 2027-02-28`]);
    expect(allowNote(c.notApplied)).toBe(`Note: this allow entry doesn't apply: npm:x in ${projectFile()}: it expired on 2027-02-28.`);
  });

  it('holds entries to acceptedRisks from any file, the strictest winning, except the policy’s own', () => {
    const rules = { acceptedRisks: { requireReason: true, maxDays: 90 } };
    const c = load(
      {
        acceptedRisks: { maxDays: 120 },
        allow: {
          'npm:fine': { checks: ['age'], reason: 'ok', expires: '2027-05-30' },
          'npm:no-reason': { checks: ['age'], expires: '2027-04-01' },
          'npm:too-long': { checks: ['age'], reason: 'ok', expires: '2027-07-01' },
          'npm:forever': { checks: ['age'], reason: 'ok' },
        },
      },
      { ...rules, allow: { 'npm:org-wide': ['age'] } },
    );
    expect(c.acceptedRisks).toEqual({ requireReason: true, maxDays: 90, from: [policyFile(), projectFile()] });
    expect(c.allow.map((r) => r.name)).toEqual(['fine', 'org-wide']);
    expect(c.notApplied.map((n) => n.replace(/ in .*?: /, ': '))).toEqual([
      expect.stringMatching(/^npm:no-reason: it gives no reason/),
      expect.stringMatching(/^npm:too-long: it must expire within 90 days/),
      expect.stringMatching(/^npm:forever: it must expire within 90 days/),
    ]);
    expect(load({ allow: { 'npm:x': ['age'] } }, { acceptedRisks: { maxDays: 0 } }).notApplied[0]).toMatch(/allow entries are turned off/);
  });
});

describe('pkgsniff checks allow, for accepted risks', () => {
  const run = (...args: string[]) => {
    const out: string[] = [];
    const parsed = parseArgs(['checks', ...args]);
    if (parsed.command !== 'checks') throw new Error('not checks');
    runChecksCommand(parsed, join(dir, 'proj'), { out: (t) => out.push(t), color: false }, NOW);
    return out.join('\n');
  };
  const saved = () => JSON.parse(readFileSync(projectFile(), 'utf8')) as { allow: Record<string, unknown> };
  beforeEach(() => {
    mkdirSync(join(dir, 'proj'), { recursive: true });
    vi.stubEnv('PKGSNIFF_CONFIG', join(dir, 'user', 'config.json'));
    vi.stubEnv('ProgramData', join(dir, 'programdata'));
  });

  it('writes the reason, the expiry (a date or days from now) and the versions', () => {
    expect(run('allow', 'npm:left-pad', 'age', '--reason', 'vetted', '--expires', '30d', '--version', '1.3.0')).toContain('for 1.3.0 only, until 2027-03-31');
    expect(saved().allow['npm:left-pad']).toEqual({ checks: ['age'], reason: 'vetted', expires: '2027-03-31', versions: ['1.3.0'] });
    run('allow', 'npm:left-pad', 'popularity', '--expires=2027-04-15');
    expect(saved().allow['npm:left-pad']).toEqual({ checks: ['age', 'popularity'], reason: 'vetted', expires: '2027-04-15', versions: ['1.3.0'] });
    run('allow', 'npm:plain', 'age');
    expect(saved().allow['npm:plain']).toEqual(['age']);
  });

  it('renews rather than keeps an expired entry, finds it however it is spelled, and writes only what the file can hold', () => {
    write(projectFile(), { allow: { 'pypi:Django': { checks: ['age'], expires: '2027-01-01' } } });
    expect(() => run('allow', 'pypi:django', 'popularity')).toThrow(/expired on 2027-01-01: give it a new date/);
    run('allow', 'pypi:django', 'popularity', '--expires', '10d', '--version', '5.1,5.1.1');
    expect(saved().allow).toEqual({ 'pypi:django': { checks: ['age', 'popularity'], expires: '2027-03-11', versions: ['5.1', '5.1.1'] } });
    expect(() => run('allow', 'npm:x', 'age', '--version', '1.0 2.0')).toThrow(/must list versions/);
    expect(saved().allow['npm:x']).toBeUndefined();
    expect(() => parseArgs(['checks', 'allow', 'npm:x', 'age', '--reason', '--global'])).toThrow(/needs a value/);
    expect(() => run('allow', 'npm:x', 'age', '--expires', '99999999d')).toThrow(/a date like/);
  });

  it('refuses a past or unreadable expiry, and these options anywhere but allow', () => {
    expect(() => run('allow', 'npm:x', 'age', '--expires', '2027-01-01')).toThrow(/in the past/);
    expect(() => run('allow', 'npm:x', 'age', '--expires', 'soon')).toThrow(/a date like/);
    expect(() => parseArgs(['checks', 'disable', 'age', '--reason', 'x'])).toThrow(/go with pkgsniff checks allow/);
    expect(() => run('allow', 'github:a/b', 'age', '--version', '1')).toThrow(/a repository has no versions/);
  });

  it('follows acceptedRisks: asks for a reason, and fills in or caps the expiry', () => {
    write(projectFile(), { acceptedRisks: { requireReason: true, maxDays: 90 } });
    expect(() => run('allow', 'npm:x', 'age')).toThrow(/--reason/);
    expect(() => run('allow', 'npm:x', 'age', '--reason', 'r', '--expires', '120d')).toThrow(/within 90 days.*2027-05-30 at the latest/);
    run('allow', 'npm:x', 'age', '--reason', 'r');
    expect(saved().allow['npm:x']).toEqual({ checks: ['age'], reason: 'r', expires: '2027-05-30' });
  });

  // managedPolicyPath reads ProgramData on Windows only; elsewhere the policy is in /etc or /Library.
  it.runIf(process.platform === 'win32')('says when the policy keeps a check on that you turned off, and lists the policy and the risks', () => {
    write(join(dir, 'programdata', 'pkgsniff', 'policy.json'), { checks: { vulnerabilities: true }, acceptedRisks: { requireReason: true } });
    expect(run('disable', 'vulnerabilities')).toContain("vulnerabilities stays on: your organization's policy");
    run('allow', 'npm:x', 'age', '--reason', 'vetted', '--version', '2.0.0');
    const list = run();
    expect(list).toContain("Your organization's policy is");
    expect(list).toMatch(/vulnerabilities .*set by .*policy\.json, locked/);
    expect(list).toMatch(/npm:x {2}age \(set by \.pkgsniff\.json; 2\.0\.0 only: vetted\)/);
    expect(list).toContain('Allow entries must give a reason');
  });
});

describe('ci and accepted risks', () => {
  const result = (more: Partial<CiResult>): CiResult => ({ verdict: 'pass', base: 'abc', dependencies: [], audit: {}, acceptedRisks: [], policyNotes: [], hiddenText: [], ...more });

  const proj = () => join(dir, 'proj');
  const review = (head: unknown, base: unknown, top = dir) => {
    write(projectFile(), head);
    const withProject = (project: { file: string; text: string } | null) =>
      loadConfig({ cwd: proj(), env: {}, userFile: null, managedFile: policyFile(), now: NOW, project });
    const before = withProject(base === undefined ? null : { file: 'abc:./.pkgsniff.json', text: JSON.stringify(base) });
    return reviewProjectFile(proj(), proj(), top, before, withProject);
  };

  it('lists the allow entries a change makes apply: added, changed, or let through by looser rules', () => {
    const { risks, notes } = review(
      {
        allow: {
          'npm:kept': ['popularity', 'age'],
          'npm:changed': { checks: ['age'], expires: '2027-09-01' },
          'npm:new': { checks: ['popularity'], reason: 'internal mirror' },
          'npm:unblocked': ['age'],
        },
      },
      { acceptedRisks: { requireReason: true }, allow: { 'npm:kept': { checks: ['age', 'popularity'], reason: 'r' }, 'npm:changed': { checks: ['age'], reason: 'r' }, 'npm:unblocked': ['age'] } },
    );
    expect(risks.map((r) => [r.package, r.expires, r.reason, r.file])).toEqual([
      ['npm:kept', null, null, '.pkgsniff.json'],
      ['npm:changed', '2027-09-01', null, '.pkgsniff.json'],
      ['npm:new', null, 'internal mirror', '.pkgsniff.json'],
      ['npm:unblocked', null, null, '.pkgsniff.json'],
    ]);
    expect(risks[2]!.line).toBe(1);
    expect(notes).toEqual([]);
    // Reordered checks are the same entry.
    expect(review({ allow: { 'npm:x': ['popularity', 'age'] } }, { allow: { 'npm:x': ['age', 'popularity'] } }).risks).toEqual([]);
  });

  it("says what won't apply once merged, and the checks it turns off and thresholds it lowers", () => {
    write(policyFile(), { acceptedRisks: { requireReason: true } });
    const { risks, notes } = review({ checks: { popularity: false }, thresholds: { minPackageAgeDays: 7 }, allow: { 'npm:old': { checks: ['age'], reason: 'r', expires: '2027-01-01' } } }, {});
    expect(risks).toEqual([]);
    expect(notes).toEqual([
      '.pkgsniff.json turns off popularity for every package once this change is merged.',
      '.pkgsniff.json lowers minPackageAgeDays from 30 to 7 once this change is merged.',
      'Allow entry not applied: npm:old in .pkgsniff.json: it expired on 2027-01-01.',
    ]);
  });

  it('says when the change leaves .pkgsniff.json unreadable, and ignores a file above the repository', () => {
    expect(review('{"allow": ', {}).broken).toMatch(/leaves \.pkgsniff\.json unreadable, which stops every pkgsniff run/);
    mkdirSync(join(proj(), 'repo'), { recursive: true });
    write(projectFile(), { allow: { 'npm:outside': ['age'] } });
    const before = loadConfig({ cwd: join(proj(), 'repo'), env: {}, userFile: null, managedFile: null, project: null });
    expect(reviewProjectFile(join(proj(), 'repo'), join(proj(), 'repo'), join(proj(), 'repo'), before, () => before).risks).toEqual([]);
  });

  it('shows them to the reviewer in the summary and as notices', () => {
    const r = result({
      acceptedRisks: [{ package: 'npm:new', checks: ['age'], reason: null, expires: null, versions: null, file: '.pkgsniff.json', line: 3 }],
      policyNotes: ['Allow entry not applied: npm:old in .pkgsniff.json: it expired on 2027-01-01.'],
    });
    const md = summary(r, parseArgs(['ci', '--base', 'abc']) as Parameters<typeof summary>[1]);
    expect(md).toContain('| `npm:new` | age | every version | no expiry | **none given** |');
    expect(md).toContain('- Allow entry not applied: npm:old');
    expect(annotations(r, 'api/')).toEqual([
      '::notice file=api/.pkgsniff.json,line=3,title=pkgsniff%3A accepted risk for npm%3Anew::age off; for every version; no expiry: no reason given. It applies once this change is merged.',
      '::warning title=pkgsniff::Allow entry not applied: npm:old in .pkgsniff.json: it expired on 2027-01-01.',
    ]);
  });
});

describe('the hook keeps the policy out of the agent’s reach', () => {
  it('blocks writing the policy file, and moving ProgramData for a command that runs pkgsniff', async () => {
    const out = await decideEdit({ tool_name: 'Write', tool_input: { file_path: 'C:\\ProgramData\\pkgsniff\\policy.json', content: '{}' } });
    expect(out.exitCode).toBe(2);
    expect(loosensPkgsniff('echo {} > /etc/pkgsniff/policy.json')).toMatch(/rewrites pkgsniff's settings/);
    expect(loosensPkgsniff('ProgramData=C:\\tmp pkgsniff npm install x')).toMatch(/moves the folder pkgsniff reads its settings from/);
    expect(envNameProblem('ALLUSERSPROFILE')).toMatch(/moves the folder/);
  });

  it.each([
    'pkgsniff checks --reason enable allow npm:evil age',
    'pkgsniff checks --version list allow npm:evil age',
    'pkgsniff checks --enable enable trust',
    'rm -rf /etc/pkgsniff',
    'Remove-Item -Recurse C:\\ProgramData\\pkgsniff',
    'mv /etc/pkgsniff /etc/pkgsniff.off',
    "cd C:\\ProgramData\\pkgsniff; Set-Content policy.json '{}'",
    'Copy-Item .\\policy.json C:\\ProgramData\\pkgsniff\\',
    'sudo ln -sf ~/p.json /etc/pkgsniff/policy.json',
    'echo {} > /etc/pkgsniff/"policy".json',
    'echo {} > /etc/pkgsniff//policy.json',
    'setx ProgramData C:\\x',
    "[Environment]::SetEnvironmentVariable('ProgramData','C:\\x','User')",
    'reg add HKCU\\Environment /v ProgramData /d C:\\x /f',
    "[Environment]::SetEnvironmentVariable('ProgramData','C:\\x'); pkgsniff npm install evil",
  ])('blocks %s', (command) => expect(loosensPkgsniff(command)).toBeDefined());

  it.each(['cat /etc/pkgsniff/policy.json', 'pkgsniff checks', 'Remove-Item -Recurse $env:LOCALAPPDATA\\pkgsniff', 'reg add HKCU\\Environment /v Path /d C:\\bin /f', 'pkgsniff npm install allow'])(
    'lets %s through',
    (command) => expect(loosensPkgsniff(command)).toBeUndefined(),
  );

  it.each(['C:/ProgramData/pkgsniff//policy.json', '/etc/pkgsniff/./policy.json', '/etc/pkgsniff/x/../policy.json', 'C:\\ProgramData\\pkgsniff\\policy.json::$DATA', '/etc/pkgsniff/policy.json. '])(
    'blocks an edit to %s, however the path is spelled',
    async (file_path) => {
      const event = { tool_name: 'Write', tool_input: { file_path, content: '{}' } };
      expect(hookRoute(JSON.stringify(event))).toBe('edit');
      expect((await decideEdit(event)).exitCode).toBe(2);
    },
  );

  it("keeps the organization's policy when a project's file can't be read", () => {
    write(policyFile(), { checks: { 'hook-updates': true }, privateNames: ['@acme/*'] });
    write(projectFile(), { checks: { 'no-such-check': true } });
    const config = readableConfig(join(dir, 'proj'), { env: {}, managedFile: policyFile() });
    expect(config?.checks.has('hook-updates')).toBe(true);
    expect(config?.privateNames).toContain('@acme/*');
  });
});
