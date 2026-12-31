import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CHECKS } from '../src/check-list.js';
import { allowInConfigFile, findProjectConfig, loadConfig, parseCheckIds, untrustedNote, updateConfigFile, userConfigPath } from '../src/config.js';
import { agentOf, policyFor } from '../src/setup.js';
import { matchesNamePattern, parseNpmrcScopes, privateScopeOf, privateScopesFor } from '../src/private-names.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pkgsniff-config-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (file: string, value: unknown) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const load = (opts: Partial<Parameters<typeof loadConfig>[0]> = {}) => loadConfig({ cwd: dir, env: {}, userFile: null, managedFile: null, ...opts });

describe('loadConfig', () => {
  it('starts from the defaults', () => {
    const c = load();
    expect([...c.checks].sort()).toEqual([...DEFAULT_CHECKS].sort());
    expect(c.sources.get('malware')).toBe('default');
    expect(c.files).toEqual([]);
  });

  it('applies the user file, then the nearest project file, then the environment, then flags', () => {
    const user = join(dir, 'user', 'config.json');
    write(user, { checks: { vulnerabilities: true, popularity: false } });
    const project = join(dir, 'repo');
    write(join(project, '.pkgsniff.json'), { checks: { popularity: true, 'size-jump': true }, privateNames: ['@acme/*'] });
    const sub = join(project, 'packages', 'web');
    mkdirSync(sub, { recursive: true });

    const c = load({ cwd: sub, userFile: user, env: { PKGSNIFF_DISABLE: 'size-jump' }, enable: ['dependencies'], disable: ['vulnerabilities'] });
    expect(c.checks.has('popularity')).toBe(true); // project beats user
    expect(c.sources.get('popularity')).toBe(join(project, '.pkgsniff.json'));
    expect(c.checks.has('size-jump')).toBe(false); // environment beats project
    expect(c.sources.get('size-jump')).toBe('PKGSNIFF_DISABLE');
    expect(c.checks.has('vulnerabilities')).toBe(false); // flag beats user
    expect(c.checks.has('dependencies')).toBe(true);
    expect(c.privateNames).toEqual(['@acme/*']);
    expect(c.files).toEqual([user, join(project, '.pkgsniff.json')]);
  });

  it('turns on the dependency check for --deep, and "all" turns everything on', () => {
    expect(load({ deep: true }).checks.has('dependencies')).toBe(true);
    expect(load({ enable: ['all'] }).checks.size).toBe(23);
    // "all" off leaves the one check that can't be turned off.
    expect([...load({ disable: ['all'] }).checks]).toEqual(['existence']);
  });

  it('rejects unknown checks, bad files and turning off the existence check', () => {
    expect(() => load({ enable: ['malwear'] })).toThrow(/Unknown check "malwear"/);
    expect(() => load({ disable: ['existence'] })).toThrow(/can't be turned off/);
    write(join(dir, '.pkgsniff.json'), '{ not json');
    expect(() => load()).toThrow(/Could not read/);
    write(join(dir, '.pkgsniff.json'), { checks: { popularity: 'no' } });
    expect(() => load()).toThrow(/must be true or false/);
    write(join(dir, '.pkgsniff.json'), { check: {} });
    expect(() => load()).toThrow(/Unknown setting "check"/);
  });

  it('reads lists separated by commas or spaces, in any case', () => {
    expect(parseCheckIds(['Malware, size-jump', 'cooldown'], 'x')).toEqual(['malware', 'size-jump', 'cooldown']);
  });
});

describe('updateConfigFile', () => {
  it('turns checks on, off and back to the default, keeping other settings', () => {
    const file = join(dir, '.pkgsniff.json');
    write(file, { privateNames: ['acme-*'] });
    updateConfigFile(file, ['vulnerabilities'], 'enable');
    updateConfigFile(file, ['popularity'], 'disable');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ checks: { vulnerabilities: true, popularity: false }, privateNames: ['acme-*'] });
    updateConfigFile(file, ['vulnerabilities'], 'reset');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ checks: { popularity: false }, privateNames: ['acme-*'] });
    expect(() => updateConfigFile(file, ['existence'], 'disable')).toThrow(/can't be turned off/);
  });

  it('finds the nearest project file', () => {
    write(join(dir, '.pkgsniff.json'), {});
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    expect(findProjectConfig(join(dir, 'a', 'b'))).toBe(join(dir, '.pkgsniff.json'));
  });

  it('keeps the user file in the usual place for each system', () => {
    expect(userConfigPath({ APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'win32')).toBe(join('C:\\Users\\me\\AppData\\Roaming', 'pkgsniff', 'config.json'));
    expect(userConfigPath({ XDG_CONFIG_HOME: '/home/me/.config' }, 'linux')).toBe(join('/home/me/.config', 'pkgsniff', 'config.json'));
    expect(userConfigPath({ PKGSNIFF_CONFIG: '/etc/pkgsniff.json' }, 'linux')).toBe('/etc/pkgsniff.json');
  });
});

describe('private names', () => {
  it('matches names and patterns the way each registry compares names', () => {
    expect(matchesNamePattern('npm', '@acme/ui', ['@acme/*'])).toBe(true);
    expect(matchesNamePattern('npm', '@other/ui', ['@acme/*'])).toBe(false);
    expect(matchesNamePattern('npm', 'acme-tools', ['acme-*'])).toBe(true);
    expect(matchesNamePattern('pypi', 'Acme_Tools', ['acme-*'])).toBe(true);
    expect(matchesNamePattern('crates', 'acme-core', ['acme_*'])).toBe(true);
    expect(matchesNamePattern('npm', 'react', [])).toBe(false);
  });

  it('matches a hostile pattern without backtracking, so it cannot stall the hook', () => {
    const started = Date.now();
    expect(matchesNamePattern('npm', `${'a'.repeat(200)}!`, ['a*a*a*a*a*a*a*a*a*a*b'])).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(matchesNamePattern('npm', `${'a'.repeat(10)}b`, ['a*a*a*a*a*a*a*a*a*a*b'])).toBe(true);
    expect(matchesNamePattern('npm', 'acme', ['*', 'x'])).toBe(true);
    expect(matchesNamePattern('npm', 'Acme-ui', ['acme-*'])).toBe(false); // npm names are case-sensitive
  });

  it('caps the privateNames an untrusted project file adds, and says so', () => {
    write(join(dir, '.pkgsniff.json'), { privateNames: [...Array.from({ length: 1001 }, (_, i) => `pkg-${i}`), 'a'.repeat(257)] });
    const untrusted = load({ trustFile: null });
    expect(untrusted.privateNames).toHaveLength(1000);
    expect(untrusted.ignored.join()).toMatch(/2 privateNames beyond 1000/);
    write(join(dir, 'user.json'), { privateNames: Array.from({ length: 1500 }, (_, i) => `corp-${i}`) });
    expect(load({ trustFile: null, userFile: join(dir, 'user.json') }).privateNames).toHaveLength(2500); // your own config isn't capped
  });

  it('reads only the scope registry lines of .npmrc, and skips public registries', () => {
    const scopes = parseNpmrcScopes(
      [
        '//registry.npmjs.org/:_authToken=secret',
        '@acme:registry=https://npm.acme.dev/',
        '@mirror:registry=https://registry.npmjs.org/',
        '; a comment',
      ].join('\n'),
    );
    expect([...scopes]).toEqual([['@acme', 'npm.acme.dev']]);
    expect(privateScopeOf('@acme/ui', scopes)).toBe('npm.acme.dev');
    expect(privateScopeOf('@mirror/ui', scopes)).toBeUndefined();
    expect(privateScopeOf('react', scopes)).toBeUndefined();
  });

  it("uses the user .npmrc and the project's, the project winning", () => {
    const home = join(dir, 'home');
    write(join(home, '.npmrc'), '@acme:registry=https://old.acme.dev/\n@corp:registry=https://npm.corp.dev/\n');
    const project = join(dir, 'repo');
    write(join(project, 'package.json'), '{}');
    write(join(project, '.npmrc'), '@acme:registry=https://npm.acme.dev/\n');
    const scopes = privateScopesFor(join(project), home, {});
    expect(scopes.get('@acme')).toBe('npm.acme.dev');
    expect(scopes.get('@corp')).toBe('npm.corp.dev');
  });
});

describe('allow and thresholds in config files', () => {
  it.each([
    [{ allow: ['npm:x'] }, /"allow" .* must be an object/],
    [{ allow: { 'left-pad': ['age'] } }, /<ecosystem>:<name>/],
    [{ allow: { 'nuget:x': ['age'] } }, /<ecosystem>:<name>/],
    [{ allow: { 'npm:x': [] } }, /must list the checks/],
    [{ allow: { 'npm:x': ['cooldown'] } }, /"cooldown" can't be turned off for one package/],
    [{ allow: { 'npm:x': ['malware'] } }, /These can: age, popularity, install-scripts, name-similarity, deprecation/],
    [{ allow: { 'npm:x': ['agee'] } }, /Unknown check "agee"/],
    [{ allow: { 'npm:left-pad@1.3.0': ['age'] } }, /with no version/],
    [{ allow: { 'pypi:requests==2.32.3': ['age'] } }, /with no version/],
    [{ allow: { 'crates:serde@1': ['age'] } }, /with no version/],
    [{ allow: { 'maven:com.google.guava:guava:33.0.0-jre': ['age'] } }, /with no version/],
    [{ allow: { 'maven:guava': ['age'] } }, /with no version/],
    [{ thresholds: { minAgeDays: 5 } }, /Unknown threshold "minAgeDays"/],
    [{ thresholds: { minPackageAgeDays: -1 } }, /whole number, 0 or more/],
    [{ thresholds: { lowDownloads: 1.5 } }, /whole number, 0 or more/],
    [{ thresholds: { lowDownloads: '10' } }, /whole number, 0 or more/],
  ])('refuses %j', (content, message) => {
    write(join(dir, '.pkgsniff.json'), content);
    expect(() => load({ trustFile: null })).toThrow(message);
  });

  it("takes the user file's allow list and thresholds, and an untrusted project's only where they are stricter", () => {
    const user = join(dir, 'user', 'config.json');
    write(user, { allow: { 'pypi:Some_Lib': ['popularity'] }, thresholds: { lowDownloads: 50 } });
    write(join(dir, '.pkgsniff.json'), {
      allow: { 'npm:x': ['age'] },
      // A longer cooldown installs older versions, so it waits for trust too.
      thresholds: { minPackageAgeDays: 7, establishedDownloads: 50_000, lowDownloads: 60, versionCooldownHours: 50_000 },
    });
    const c = load({ userFile: user, trustFile: null });
    expect(c.allow).toEqual([{ ecosystem: 'pypi', name: 'Some_Lib', checks: ['popularity'], from: user }]);
    expect(c.thresholds).toMatchObject({ lowDownloads: 60, minPackageAgeDays: 30, establishedDownloads: 50_000, versionCooldownHours: 72 });
    expect(c.ignored).toEqual(['allows npm:x', 'sets minPackageAgeDays to 7', 'sets versionCooldownHours to 50000']);
    expect(untrustedNote([], c.ignored.slice(0, 2))).toBe(
      'Note: this project\'s .pkgsniff.json loosens pkgsniff (allows npm:x; sets minPackageAgeDays to 7), which doesn\'t apply until you trust the file: read it, then run "pkgsniff checks trust".',
    );
  });

  it('keeps allow, thresholds and $schema when checks are turned on or off, and merges what is allowed', () => {
    const file = join(dir, '.pkgsniff.json');
    write(file, { $schema: 'https://example.test/schema.json', allow: { 'npm:x': ['age'] }, thresholds: { lowDownloads: 5 } });
    updateConfigFile(file, ['popularity'], 'disable');
    expect(allowInConfigFile(file, 'NPM:x', ['popularity', 'age']).key).toBe('npm:x');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      $schema: 'https://example.test/schema.json',
      checks: { popularity: false },
      allow: { 'npm:x': ['age', 'popularity'] },
      thresholds: { lowDownloads: 5 },
    });
  });
});

describe('policyFor', () => {
  const opts = { strict: false, relaxed: false };
  it('turns on the stale-version check for an agent, unless the user set the vulnerabilities check', () => {
    const agent = policyFor({ ...opts, agent: 'Codex' }, load());
    expect(agent.staleVersions).toBe(true);
    expect(agent.checks.has('vulnerabilities')).toBe(true);
    expect(policyFor(opts, load()).checks.has('vulnerabilities')).toBe(false);
    for (const set of [load({ disable: ['vulnerabilities'] }), load({ enable: ['vulnerabilities'] })]) {
      const p = policyFor({ ...opts, agent: 'Codex' }, set);
      expect(p.staleVersions).toBeUndefined();
      expect(p.checks.has('vulnerabilities')).toBe(set.checks.has('vulnerabilities'));
    }
  });
});

describe('agentOf', () => {
  it.each([
    [{}, undefined],
    [{ CLAUDECODE: '1' }, 'Claude Code'],
    [{ CLAUDECODE: '0' }, undefined],
    [{ CODEX_THREAD_ID: 'abc' }, 'Codex'],
    [{ GEMINI_CLI: '1' }, 'Gemini CLI'],
    [{ CLINE_ACTIVE: 'true' }, 'Cline'],
    [{ AI_AGENT: 'amp' }, 'amp'],
    [{ AI_AGENT: '1' }, 'an AI agent'],
    [{ PKGSNIFF_AGENT: '1' }, 'an AI agent (PKGSNIFF_AGENT)'],
    [{ PKGSNIFF_AGENT: '0', CLAUDECODE: '1', AI_AGENT: 'claude-code' }, undefined],
    [{ PKGSNIFF_AGENT: '', CURSOR_AGENT: '1' }, 'Cursor'],
  ])('reads %j as %s', (env, agent) => {
    expect(agentOf(env)).toBe(agent);
  });
});
