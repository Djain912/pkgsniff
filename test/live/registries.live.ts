// Live tests: the built CLI against the real registries and OSV.dev. Not part of "npm test"
// (they need the network and take a minute); run them with "npm run test:live", which builds
// first. They use packages whose state doesn't change: long-deprecated packages, malware that
// was taken down years ago, typosquats that are still up, old versions with known advisories.
// Each run gets an empty cache and no user config.

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CRATES_POPULAR_NAMES } from '../../src/data/crates-popular.js';
import { cratesExtended } from '../../src/data/crates-extended.js';
import { MAVEN_POPULAR } from '../../src/data/maven-popular.js';
import { NPM_POPULAR } from '../../src/data/npm-popular.js';
import { npmExtended } from '../../src/data/npm-extended.js';
import { PYPI_POPULAR } from '../../src/data/pypi-popular.js';
import { pypiExtended } from '../../src/data/pypi-extended.js';

const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
let home: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'pkgsniff-live-'));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

interface Result {
  code: number;
  out: string;
  err: string;
}

function cli(args: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string } = {}): Promise<Result> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd: opts.cwd ?? home,
        env: { ...process.env, PKGSNIFF_CACHE_DIR: join(home, 'cache'), PKGSNIFF_CONFIG: join(home, 'user.json'), PKGSNIFF_ENABLE: '', PKGSNIFF_DISABLE: '', ...opts.env },
        maxBuffer: 1 << 28,
        timeout: 300_000,
      },
      (error, out, err) => resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, out, err }),
    );
    if (opts.input !== undefined) child.stdin!.end(opts.input);
  });
}

interface Finding {
  check: string;
  severity: string;
  message: string;
}
interface PackageResult {
  request: string;
  name: string;
  version: string | null;
  verdict: string;
  findings: Finding[];
  facts: { versionPublishedAt: string | null; skippedNewer: { version: string } | null; knownPopular: string | null } | null;
}

/** "pkgsniff <pm> check ... --json": the packages, with "check:severity" tags for each. */
async function check(pm: string, specs: string[], extra: string[] = [], cwd?: string) {
  const r = await cli([pm, 'check', ...specs, ...extra, '--json'], { cwd });
  let report: { verdict: string; packages: PackageResult[] };
  try {
    report = JSON.parse(r.out);
  } catch {
    throw new Error(`pkgsniff ${pm} check ${specs.join(' ')} gave no JSON: ${r.err}`);
  }
  const by = new Map(report.packages.map((p) => [p.request, p]));
  const tags = (spec: string) => (by.get(spec)?.findings ?? []).map((f) => `${f.check}:${f.severity}`);
  return { code: r.code, report, get: (spec: string) => by.get(spec)!, tags };
}

const project = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(home, 'project-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
};

// --- each check, on real packages ----------------------------------------------------------------

describe.concurrent('npm', () => {
  it('existence: a made-up name is blocked', async () => {
    const r = await check('npm', ['pkgsniff-no-such-package-zz9']);
    expect(r.tags('pkgsniff-no-such-package-zz9')).toEqual(['existence:block']);
    expect(r.code).toBe(1);
  });

  it('name-similarity and popularity: typosquats that are still up', async () => {
    const r = await check('npm', ['expresss', 'reqeust']);
    expect(r.tags('expresss')).toEqual(expect.arrayContaining(['name-similarity:block', 'popularity:warn']));
    expect(r.get('expresss').findings.find((f) => f.check === 'name-similarity')!.message).toContain('"express"');
    expect(r.tags('reqeust')).toContain('name-similarity:block');
  });

  it('malware and existence: packages npm replaced with security placeholders', async () => {
    const r = await check('npm', ['flatmap-stream', 'axois']);
    for (const name of ['flatmap-stream', 'axois']) {
      expect(r.tags(name)).toEqual(expect.arrayContaining(['existence:block', 'malware:block']));
      expect(r.get(name).findings.find((f) => f.check === 'malware')!.message).toMatch(/Reported as malware on OSV\.dev \(MAL-/);
    }
    const off = await check('npm', ['flatmap-stream'], ['--disable', 'malware']);
    expect(off.tags('flatmap-stream')).toEqual(['existence:block']);
  });

  it('install-scripts: an established package with a postinstall warns', async () => {
    const r = await check('npm', ['esbuild']);
    expect(r.tags('esbuild')).toContain('install-scripts:warn');
    expect(r.get('esbuild').verdict).toBe('warn');
  });

  it('deprecation', async () => {
    const r = await check('npm', ['request']);
    expect(r.tags('request')).toContain('deprecation:warn');
  });

  it('cooldown: packages that publish daily get the newest version older than 72 hours', async () => {
    const busy = ['renovate', '@types/node', 'aws-cdk-lib', '@aws-sdk/client-s3', 'electron-to-chromium', 'caniuse-lite'];
    const r = await check('npm', busy);
    const held = busy.filter((n) => r.get(n).facts?.skippedNewer);
    expect(held.length).toBeGreaterThan(0);
    for (const n of held) {
      expect(r.tags(n)).toContain('cooldown:info');
      expect(Date.now() - Date.parse(r.get(n).facts!.versionPublishedAt!)).toBeGreaterThan(72 * 3_600_000);
    }
  });

  it('vulnerabilities: off by default; critical ones block, others warn', async () => {
    const r = await check('npm', ['minimist@1.2.5', 'lodash@4.17.15'], ['--enable', 'vulnerabilities']);
    expect(r.tags('minimist@1.2.5')).toContain('vulnerabilities:block');
    expect(r.get('minimist@1.2.5').findings.find((f) => f.check === 'vulnerabilities')!.message).toContain('GHSA-xvch-5gv4-984h (critical');
    expect(r.tags('lodash@4.17.15')).toContain('vulnerabilities:warn');
    const off = await check('npm', ['minimist@1.2.5']);
    expect(off.tags('minimist@1.2.5').filter((t) => t.startsWith('vulnerabilities'))).toEqual([]);
  });

  it('dependencies (--deep): every direct dependency of express', async () => {
    const r = await check('npm', ['express'], ['--deep']);
    const summary = r.get('express').findings.find((f) => f.check === 'dependencies')!;
    expect(summary.message).toMatch(/^Checked [1-9]\d+ direct dependencies: none blocked\.$/);
  });

  it('private-names: a private name that exists publicly is blocked', async () => {
    const dir = project({ '.pkgsniff.json': JSON.stringify({ privateNames: ['lodash', 'acme-internal-*'] }) });
    const r = await check('npm', ['lodash', 'acme-internal-zz9'], [], dir);
    expect(r.tags('lodash')).toEqual(['private-names:block']);
    expect(r.tags('acme-internal-zz9')).toEqual(['private-names:info']);
  });

  it('hijacked-release signs: a maintainer revival is not blocked (create-ecdh 4.0.5)', async () => {
    const r = await check('npm', ['create-ecdh@4.0.5']);
    expect(r.get('create-ecdh@4.0.5').verdict).not.toBe('block');
    expect(r.tags('create-ecdh@4.0.5')).toContain('new-publisher:info');
  });

  it('npx: checks the tool, then runs it at that version', async () => {
    const r = await cli(['npx', '--dry-run', 'cowsay', 'hello']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Would run: npx --yes cowsay@\d+\.\d+\.\d+ hello/);
    const bad = await cli(['npx', '--dry-run', 'cowsya', 'hello']);
    expect(bad.code).toBe(1);
    expect(bad.out).not.toContain('Would run');
  });

  it('audit: known malware in a lockfile', async () => {
    const dir = project({
      'package-lock.json': JSON.stringify({
        name: 'demo',
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz' },
          'node_modules/flatmap-stream': { version: '0.1.1', resolved: 'https://registry.npmjs.org/flatmap-stream/-/flatmap-stream-0.1.1.tgz' },
        },
      }),
    });
    const r = await cli(['audit'], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/BLOCK +flatmap-stream@0\.1\.1 \(npm, package-lock\.json\): reported as malware: MAL-/);
  });
});

describe.concurrent('PyPI', () => {
  it('age: the newest projects on PyPI are blocked', async () => {
    const rss = await (await fetch('https://pypi.org/rss/packages.xml')).text();
    const names = [...rss.matchAll(/<title>([^<]+) added to PyPI<\/title>/g)].map((m) => m[1]!).slice(0, 8);
    expect(names.length).toBeGreaterThan(3);
    const r = await check('pip', names);
    for (const p of r.report.packages) expect(p.verdict).toBe('block');
    expect(r.report.packages.filter((p) => p.findings.some((f) => f.check === 'age' && f.severity === 'block')).length).toBeGreaterThan(names.length / 2);
  });

  it('existence', async () => {
    expect((await check('pip', ['pkgsniff-no-such-project-zz9'])).tags('pkgsniff-no-such-project-zz9')).toEqual(['existence:block']);
  });

  it('deprecation: a yanked release', async () => {
    const r = await check('pip', ['requests==2.32.0']);
    expect(r.tags('requests==2.32.0')).toContain('deprecation:warn');
    expect(r.get('requests==2.32.0').findings.find((f) => f.check === 'deprecation')!.message).toContain('yanked');
  });

  it('install-scripts: a project with no wheel builds from source', async () => {
    const r = await check('pip', ['pycrypto']);
    expect(r.tags('pycrypto').some((t) => t.startsWith('install-scripts:'))).toBe(true);
  });

  it('cooldown: boto3 releases every weekday', async () => {
    const r = await check('pip', ['boto3', 'botocore']);
    expect([...r.tags('boto3'), ...r.tags('botocore')]).toContain('cooldown:info');
  });

  it('dependencies (--deep)', async () => {
    const r = await check('pip', ['requests'], ['--deep']);
    expect(r.get('requests').findings.find((f) => f.check === 'dependencies')!.message).toMatch(/^Checked \d+ direct dependencies: none blocked\.$/);
  });

  it('pipenv: a Pipfile project installs the checked version through pipenv', async () => {
    const dir = project({ Pipfile: '[packages]\n' });
    const r = await cli(['install', 'six', '--dry-run'], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Would run: pipenv install six==\d+\.\d+\.\d+/);
    const bad = await cli(['pipenv', 'install', 'reqeusts', '--dry-run'], { cwd: dir });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('Did you mean "requests"?');
  });

  it('vulnerabilities: even for a project with hundreds of advisories (OSV.dev is slow there)', async () => {
    const r = await check('pip', ['django==3.2'], ['--enable', 'vulnerabilities']);
    expect(r.tags('django==3.2')).toContain('vulnerabilities:block');
  });
});

describe.concurrent('crates.io and Maven', () => {
  it('crates: build scripts, missing crates and --deep', async () => {
    const r = await check('cargo', ['openssl-sys', 'pkgsniff-no-such-crate-zz9']);
    expect(r.tags('openssl-sys')).toContain('install-scripts:warn');
    expect(r.tags('pkgsniff-no-such-crate-zz9')).toEqual(['existence:block']);
    const deep = await check('cargo', ['serde_json'], ['--deep']);
    expect(deep.get('serde_json').findings.find((f) => f.check === 'dependencies')!.message).toMatch(/none blocked\.$/);
  });

  it('crates: vulnerabilities in an old version', async () => {
    const r = await check('cargo', ['time@=0.1.43'], ['--enable', 'vulnerabilities']);
    expect(r.tags('time@=0.1.43').some((t) => t.startsWith('vulnerabilities:'))).toBe(true);
  });

  it('maven: date-numbered versions pass, missing artifacts are blocked', async () => {
    const r = await check('maven', ['org.json:json', 'com.example.pkgsniff:no-such-artifact-zz9']);
    expect(r.get('org.json:json').verdict).toBe('pass');
    expect(r.tags('com.example.pkgsniff:no-such-artifact-zz9')).toEqual(['existence:block']);
  });
});

// --- the Claude Code hook --------------------------------------------------------------------------

describe.concurrent('the hook', () => {
  const hook = (event: object, env: Record<string, string> = {}) => cli(['hook', 'claude'], { input: JSON.stringify(event), env });
  const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, cwd: home });

  it('blocks installs and one-off tools, and updates only when turned on', async () => {
    expect((await hook(bash('npm install lodash'))).code).toBe(2);
    const npx = await hook(bash('npx cowsay hello'));
    expect(npx.code).toBe(2);
    expect(npx.err).toContain('pkgsniff npx cowsay hello');
    expect((await hook(bash('npm update'))).code).toBe(0);
    expect((await hook(bash('npm update'), { PKGSNIFF_ENABLE: 'hook-updates' })).code).toBe(2);
    expect((await hook(bash('git status && npm test'))).code).toBe(0);
  });

  it('checks the dependencies an edit adds to package.json', async () => {
    const before = '{\n  "dependencies": {\n    "left-pad": "^1.3.0"\n  }\n}\n';
    const dir = project({ 'package.json': before });
    const edit = (added: string) => ({
      tool_name: 'Edit',
      cwd: dir,
      tool_input: { file_path: join(dir, 'package.json'), old_string: '"left-pad": "^1.3.0"', new_string: `"left-pad": "^1.3.0",\n    ${added}` },
    });
    const bad = await hook(edit('"lodahs": "^1.0.0"'));
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('lodahs');
    expect((await hook(edit('"lodash": "^4.17.21"'))).code).toBe(0);
    expect((await hook(edit('"lodahs": "^1.0.0"'), { PKGSNIFF_DISABLE: 'hook-manifest-edits' })).code).toBe(0);
  });

  it('pipenv: raw installs are stopped, and Pipfile edits are checked', async () => {
    expect((await hook(bash('pipenv install requests'))).code).toBe(2);
    expect((await hook(bash('pipenv update idna'))).code).toBe(2);
    expect((await hook(bash('pipenv install'))).code).toBe(0);
    const dir = project({ Pipfile: '[packages]\nrequests = "*"\n' });
    const edit = (added: string) => ({
      tool_name: 'Edit',
      cwd: dir,
      tool_input: { file_path: join(dir, 'Pipfile'), old_string: 'requests = "*"', new_string: `requests = "*"\n${added}` },
    });
    const bad = await hook(edit('reqeusts = "*"'));
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('reqeusts');
    expect((await hook(edit('httpx = "*"'))).code).toBe(0);
  });
});

// --- no false alarms on real, popular packages --------------------------------------------------------

describe('popular packages pass', () => {
  const pick = (names: Iterable<string>, from: number, n: number) => [...names].slice(from, from + n);
  const sweep = async (pm: string, names: string[]) => {
    const r = await check(pm, names);
    const blocked = r.report.packages
      .filter((p) => p.verdict === 'block')
      .map((p) => `${p.name}@${p.version}: ${p.findings.filter((f) => f.severity === 'block').map((f) => f.message).join(' / ')}`);
    return { count: r.report.packages.length, blocked };
  };

  // The hand-picked lists: none of these should ever be blocked (a real hijack aside).
  // cpufeatures 0.3.2 (2026-12-09) added a build.rs, which new-install-script blocks by design.
  it.each([
    ['npm', () => pick(NPM_POPULAR, 0, 80)],
    ['pip', () => pick(PYPI_POPULAR, 0, 60)],
    ['cargo', () => pick(CRATES_POPULAR_NAMES, 0, 30).filter((name) => name !== 'cpufeatures')],
    ['maven', () => pick(MAVEN_POPULAR, 0, 30)],
  ])('%s: the best-known packages', async (pm, names) => {
    const { count, blocked } = await sweep(pm, names());
    expect(count).toBeGreaterThan(25);
    expect(blocked).toEqual([]);
  });

  // The longer lists hold some packages that really should be stopped (deprecated ones that
  // npm replaced, releases that add a brand-new dependency), so a few blocks are allowed; each
  // one is printed for a look.
  it.each([
    ['npm', () => pick(npmExtended(), 4000, 60)],
    ['pip', () => pick(pypiExtended(), 2500, 40)],
    ['cargo', () => pick(cratesExtended(), 1500, 20)],
  ])('%s: the longer list', async (pm, names) => {
    const { count, blocked } = await sweep(pm, names());
    if (blocked.length > 0) console.log(`${pm} blocked:\n  ${blocked.join('\n  ')}`);
    expect(blocked.length).toBeLessThanOrEqual(Math.ceil(count * 0.03));
  });
});
