import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CHECKS } from '../src/check-list.js';
import { findProjectConfig, loadConfig, parseCheckIds, updateConfigFile, userConfigPath } from '../src/config.js';
import { matchesPrivateName, parseNpmrcScopes, privateScopeOf, privateScopesFor } from '../src/private-names.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pkgsniff-config-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (file: string, value: unknown) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const load = (opts: Partial<Parameters<typeof loadConfig>[0]> = {}) => loadConfig({ cwd: dir, env: {}, userFile: null, ...opts });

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
    expect(load({ enable: ['all'] }).checks.size).toBe(21);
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
    expect(matchesPrivateName('npm', '@acme/ui', ['@acme/*'])).toBe(true);
    expect(matchesPrivateName('npm', '@other/ui', ['@acme/*'])).toBe(false);
    expect(matchesPrivateName('npm', 'acme-tools', ['acme-*'])).toBe(true);
    expect(matchesPrivateName('pypi', 'Acme_Tools', ['acme-*'])).toBe(true);
    expect(matchesPrivateName('crates', 'acme-core', ['acme_*'])).toBe(true);
    expect(matchesPrivateName('npm', 'react', [])).toBe(false);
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
