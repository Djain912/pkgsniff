// The commands end to end, as the CLI runs them: arguments, config files, environment, the
// checks, the report and the exit code. Only the network is replaced (registries and OSV.dev).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpGet, HttpPost } from '../src/http.js';
import { OSV_API } from '../src/osv.js';
import { UsageError } from '../src/types.js';
import { daysAgo, DL, mockFetch, mockOsv, packument, REG, type MockFetch, type MockPost, type Route } from './helpers.js';

const net = vi.hoisted(() => ({ get: undefined as unknown as HttpGet, post: undefined as unknown as HttpPost }));
vi.mock('../src/http.js', () => ({
  httpGet: (url: string, init: Parameters<HttpGet>[1]) => net.get(url, init),
  httpPost: (url: string, body: string, init: Parameters<HttpPost>[2]) => net.post(url, body, init),
}));

const { main } = await import('../src/main.js');

/** The commands use the real clock, not the tests' fixed one. */
const realHoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();

// --- a stand-in npm registry ------------------------------------------------------------------

interface Pkg {
  versions: Array<{ v: string; at?: string; deps?: Record<string, string>; scripts?: Record<string, string> }>;
  created?: string;
  downloads?: number;
}
function registry(pkgs: Record<string, Pkg>): Record<string, Route> {
  const routes: Record<string, Route> = {};
  for (const [name, p] of Object.entries(pkgs)) {
    routes[`${REG}/${name.replace('/', '%2F')}`] = {
      status: 200,
      body: packument({
        name,
        created: p.created ?? daysAgo(2000),
        versions: p.versions.map((x) => ({ v: x.v, at: x.at ?? daysAgo(400), dependencies: x.deps, scripts: x.scripts })),
      }),
    };
    routes[`${DL}/${name}`] = { status: 200, body: { downloads: p.downloads ?? 5_000_000 } };
  }
  return routes;
}

const PACKAGES: Record<string, Pkg> = {
  'left-pad': { versions: [{ v: '1.3.0' }] },
  lodash: { versions: [{ v: '4.17.21' }] },
  cowsay: { versions: [{ v: '1.6.0' }] },
  'quiet-lib': { versions: [{ v: '1.0.0' }], downloads: 40 },
  'evil-pkg': { versions: [{ v: '1.0.0' }] },
  lib: { versions: [{ v: '1.1.0' }] },
  app: { versions: [{ v: '1.0.0', deps: { 'left-pad': '^1.3.0' } }] },
  fresh: { versions: [{ v: '1.0.0', at: realHoursAgo(24 * 100) }, { v: '1.0.1', at: realHoursAgo(5) }] },
  'acme-secret': { versions: [{ v: '99.0.0' }] },
  'young-lib': { created: realHoursAgo(24 * 10), versions: [{ v: '1.0.0', at: realHoursAgo(24 * 10) }] },
  'young-too': { created: realHoursAgo(24 * 10), versions: [{ v: '1.0.0', at: realHoursAgo(24 * 10) }] },
};
const MAL = { 'evil-pkg': [{ id: 'MAL-2026-9' }] };
const MAL_REPORT: Record<string, Route> = {
  [`${OSV_API}/vulns/MAL-2026-9`]: {
    status: 200,
    body: { id: 'MAL-2026-9', summary: 'Malicious code in evil-pkg (npm)', affected: [{ package: { name: 'evil-pkg' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }] }] },
  },
};
const VULN = [{ id: 'GHSA-aaaa', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'lib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.0' }] }] }] }];

// --- each test runs in its own folder, with its own cache and user config ------------------------

let dir: string;
let out: string;
let err: string;
let get: MockFetch;
let post: MockPost;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pkgsniff-cmd-'));
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.stubEnv('PKGSNIFF_CACHE_DIR', join(dir, '.cache'));
  vi.stubEnv('PKGSNIFF_CONFIG', join(dir, 'user', 'config.json'));
  for (const name of ['PKGSNIFF_ENABLE', 'PKGSNIFF_DISABLE', 'PKGSNIFF_NPM_REGISTRY', 'NO_COLOR']) vi.stubEnv(name, undefined);
  out = '';
  err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => ((out += String(chunk)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => ((err += String(chunk)), true));
  network();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Sets what the network answers. */
function network(osv: Parameters<typeof mockOsv>[0] = {}, opts: { osvFails?: Error; extra?: Record<string, Route> } = {}): void {
  get = mockFetch({ ...registry(PACKAGES), ...MAL_REPORT, ...opts.extra });
  post = mockOsv(osv, opts.osvFails);
  net.get = get as unknown as HttpGet;
  net.post = post;
}

const run = (...argv: string[]) => main(argv);
const file = (name: string, content: unknown) => {
  const path = join(dir, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};
const json = () => JSON.parse(out) as Record<string, unknown>;

// --- pkgsniff <pm> check / install ------------------------------------------------------------

describe('check and install', () => {
  it('passes a well-known package and exits 0', async () => {
    expect(await run('npm', 'check', 'left-pad')).toBe(0);
    expect(out).toContain('PASS   left-pad@1.3.0');
    expect(out).toContain('All clear.');
  });

  it('blocks a hallucinated name with a suggestion and exits 1', async () => {
    expect(await run('npm', 'check', 'lodahs')).toBe(1);
    expect(out).toContain('BLOCK  lodahs');
    expect(out).toContain('Not found on registry.npmjs.org. The name may be hallucinated. Did you mean "lodash"?');
    expect(out).toContain('If you are an AI agent');
  });

  it('blocks known malware', async () => {
    network(MAL);
    expect(await run('npm', 'check', 'evil-pkg')).toBe(1);
    expect(out).toContain('x Reported as malware on OSV.dev (MAL-2026-9): Malicious code in evil-pkg (npm).');
  });

  it('warns but allows, and --strict turns warnings into blocks', async () => {
    expect(await run('npm', 'check', 'quiet-lib')).toBe(0);
    expect(out).toContain('! Only 40 weekly downloads.');
    expect(out).toContain('Allowed, with warnings.');
    out = '';
    expect(await run('npm', 'check', 'quiet-lib', '--strict')).toBe(1);
    expect(out).toContain('(--strict counts warnings as blocks)');
  });

  it('prints only JSON on stdout with --json', async () => {
    expect(await run('npm', 'check', 'left-pad', 'lodahs', '--json')).toBe(1);
    const report = json();
    expect(report).toMatchObject({ ecosystem: 'npm', verdict: 'block', mode: 'default' });
    const packages = report.packages as Array<Record<string, unknown>>;
    expect(packages.map((p) => [p.name, p.verdict, p.installSpec])).toEqual([
      ['left-pad', 'pass', 'left-pad@1.3.0'],
      ['lodahs', 'block', null],
    ]);
  });

  it('installs the versions it checked (dry run)', async () => {
    expect(await run('npm', 'install', 'left-pad', 'lodash', '--dry-run')).toBe(0);
    expect(out).toContain('Would run: npm install left-pad@1.3.0 lodash@4.17.21');
  });

  it('holds back a version under 72 hours old and installs the one before', async () => {
    expect(await run('npm', 'install', 'fresh', '--dry-run')).toBe(0);
    expect(out).toContain('i 1.0.1 came out 5 hours ago; using 1.0.0 instead (versions newer than 72 hours are held back).');
    expect(out).toContain('Would run: npm install fresh@1.0.0');
  });

  it('installs nothing when one package is blocked', async () => {
    expect(await run('npm', 'install', 'left-pad', 'lodahs', '--dry-run')).toBe(1);
    expect(out).toContain('Blocked: nothing was installed.');
    expect(out).not.toContain('Would run');
  });

  it('finds the package manager from the project files', async () => {
    file('package.json', { name: 'demo' });
    expect(await run('check', 'left-pad')).toBe(0);
    expect(out).toContain('checked 1 npm package');
  });
});

// --- turning checks on and off -----------------------------------------------------------------

describe('choosing checks for a run', () => {
  it('--disable and --enable change what runs', async () => {
    expect(await run('npm', 'check', 'quiet-lib', '--disable', 'popularity')).toBe(0);
    expect(out).not.toContain('weekly downloads.');
    expect(out).toContain('All clear.');

    network({ lib: VULN, 'lib@1.1.0': VULN });
    out = '';
    expect(await run('npm', 'check', 'lib')).toBe(0);
    expect(out).not.toContain('GHSA-aaaa');
    out = '';
    expect(await run('npm', 'check', 'lib', '--enable', 'vulnerabilities')).toBe(0);
    expect(out).toContain('! 1 known vulnerability in 1.1.0: GHSA-aaaa (high, fixed in 1.2.0).');
  });

  it('--deep checks the dependencies too', async () => {
    expect(await run('npm', 'check', 'app', '--deep')).toBe(0);
    expect(out).toContain('i Checked 1 direct dependency: none blocked.');
  });

  it('turning malware off sends nothing to OSV.dev', async () => {
    network(MAL);
    expect(await run('npm', 'check', 'evil-pkg', '--disable', 'malware')).toBe(0);
    expect(post.calls).toEqual([]);
  });

  it('reads .pkgsniff.json from the project, or a folder above it', async () => {
    file('.pkgsniff.json', { checks: { popularity: false } });
    await run('checks', 'trust');
    out = '';
    expect(await run('npm', 'check', 'quiet-lib')).toBe(0);
    expect(out).not.toContain('weekly downloads.');
    mkdirSync(join(dir, 'packages', 'web'), { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'packages', 'web'));
    out = '';
    expect(await run('npm', 'check', 'quiet-lib')).toBe(0);
    expect(out).not.toContain('weekly downloads.');
  });

  it("turns checks off from a project's .pkgsniff.json only once you trusted that content", async () => {
    // A repo you just cloned can bring a .pkgsniff.json; the agent then runs the pkgsniff command the hook suggests.
    file('.pkgsniff.json', { checks: { popularity: false, vulnerabilities: true } });
    expect(await run('npm', 'check', 'quiet-lib')).toBe(0);
    expect(out).toContain('Only 40 weekly downloads.');
    expect(err).toContain('this project\'s .pkgsniff.json turns off popularity, which stays on until you trust the file');
    out = '';
    await run('checks');
    expect(out).toMatch(/on +popularity/);
    expect(out).toMatch(/on +vulnerabilities .*set by \.pkgsniff\.json/); // turning checks on needs no trust

    expect(await run('checks', 'trust')).toBe(0);
    expect(out).toContain(`Trusted ${join(dir, '.pkgsniff.json')}.`);
    out = '';
    err = '';
    await run('npm', 'check', 'quiet-lib');
    expect(out).not.toContain('weekly downloads.');
    expect(err).not.toContain('trust');

    // Changed content is untrusted again; line endings alone don't count as a change.
    writeFileSync(join(dir, '.pkgsniff.json'), readFileSync(join(dir, '.pkgsniff.json'), 'utf8').replace(/\n/g, '\r\n'));
    out = '';
    await run('npm', 'check', 'quiet-lib');
    expect(out).not.toContain('weekly downloads.');
    file('.pkgsniff.json', { checks: { popularity: false, age: false } });
    out = '';
    await run('npm', 'check', 'quiet-lib');
    expect(out).toContain('Only 40 weekly downloads.');
  });

  it('the user config, the project file, the environment and flags win in that order', async () => {
    file('user/config.json', { checks: { popularity: false } });
    expect(await run('npm', 'check', 'quiet-lib')).toBe(0);
    expect(out).not.toContain('weekly downloads.');
    file('.pkgsniff.json', { checks: { popularity: true } });
    out = '';
    await run('npm', 'check', 'quiet-lib');
    expect(out).toContain('Only 40 weekly downloads.');
    vi.stubEnv('PKGSNIFF_DISABLE', 'popularity');
    out = '';
    await run('npm', 'check', 'quiet-lib');
    expect(out).not.toContain('weekly downloads.');
    out = '';
    await run('npm', 'check', 'quiet-lib', '--enable', 'popularity');
    expect(out).toContain('Only 40 weekly downloads.');
  });

  it('stops with a clear message for a broken config or an unknown check', async () => {
    file('.pkgsniff.json', '{ "checks": { "popularity": "no" } }');
    await expect(run('npm', 'check', 'left-pad')).rejects.toThrow(/"popularity" in .*\.pkgsniff\.json must be true or false/);
    file('.pkgsniff.json', '{}');
    await expect(run('npm', 'check', 'left-pad', '--disable', 'popularty')).rejects.toThrow(/Unknown check "popularty"/);
    await expect(run('npm', 'check', 'left-pad', '--disable', 'existence')).rejects.toThrow(/can't be turned off/);
  });

  it('blocks a private name that exists publicly, without asking OSV.dev about it', async () => {
    file('.pkgsniff.json', { privateNames: ['acme-*'] });
    expect(await run('npm', 'check', 'acme-secret')).toBe(1);
    expect(out).toContain('"acme-secret" is one of your private package names, but a package with that name is on the public registry.');
    expect(post.calls).toEqual([]);
    out = '';
    expect(await run('npm', 'check', 'acme-missing')).toBe(0);
    expect(out).toContain('One of your private package names, and not on the public registry; not checked.');
  });
});

// --- pkgsniff checks -----------------------------------------------------------------------------

describe('pkgsniff checks', () => {
  it('lists every check with what is on', async () => {
    expect(await run('checks')).toBe(0);
    expect(out).toContain('pkgsniff checks: 19 of 23 on');
    expect(out).toMatch(/on +existence +The package exists.*\(always on\)/);
    expect(out).toMatch(/off +vulnerabilities/);
    expect(out).toMatch(/on +malware .*one request alongside the registry's/);
  });

  it('turns checks on and off for the project, and back to the defaults', async () => {
    expect(await run('checks', 'disable', 'popularity', 'cooldown')).toBe(0);
    expect(out).toContain(`Turned off: popularity, cooldown (in ${join(dir, '.pkgsniff.json')}).`);
    expect(JSON.parse(readFileSync(join(dir, '.pkgsniff.json'), 'utf8'))).toEqual({ checks: { popularity: false, cooldown: false } });

    out = '';
    await run('checks', 'enable', 'vulnerabilities');
    out = '';
    await run('checks');
    expect(out).toContain('pkgsniff checks: 18 of 23 on');
    expect(out).toMatch(/off +popularity .*set by \.pkgsniff\.json/);
    expect(out).toMatch(/on +vulnerabilities .*set by \.pkgsniff\.json/);

    await run('checks', 'reset', 'popularity');
    expect(JSON.parse(readFileSync(join(dir, '.pkgsniff.json'), 'utf8'))).toEqual({ checks: { cooldown: false, vulnerabilities: true } });
    await run('checks', 'reset');
    expect(JSON.parse(readFileSync(join(dir, '.pkgsniff.json'), 'utf8'))).toEqual({});
  });

  it('keeps a file trusted when you change it, and untrusted when you had not trusted it', async () => {
    await run('checks', 'disable', 'popularity');
    out = '';
    await run('checks');
    expect(out).toMatch(/off +popularity/);
    file('.pkgsniff.json', { checks: { age: false } });
    await run('checks', 'disable', 'popularity');
    out = '';
    await run('checks');
    expect(out).toMatch(/on +popularity/);
    expect(out).toContain('turns off age, popularity, which stays on until you trust the file');
    await expect(run('checks', 'trust', 'age')).rejects.toThrow(/Usage: pkgsniff checks trust/);
  });

  it('keeps private names when it rewrites the file', async () => {
    file('.pkgsniff.json', { privateNames: ['@acme/*'] });
    await run('checks', 'disable', 'popularity');
    expect(JSON.parse(readFileSync(join(dir, '.pkgsniff.json'), 'utf8'))).toEqual({ checks: { popularity: false }, privateNames: ['@acme/*'] });
    out = '';
    await run('checks');
    expect(out).toContain('Private names: @acme/*');
  });

  it('--global writes the user config', async () => {
    await run('checks', 'enable', 'size-jump', '--global');
    const user = join(dir, 'user', 'config.json');
    expect(JSON.parse(readFileSync(user, 'utf8'))).toEqual({ checks: { 'size-jump': true } });
    expect(existsSync(join(dir, '.pkgsniff.json'))).toBe(false);
    out = '';
    await run('checks');
    expect(out).toMatch(/on +size-jump .*set by your config/);
  });

  it('--json lists the checks for scripts', async () => {
    await run('checks', '--json', '--enable', 'vulnerabilities');
    const list = json().checks as Array<{ id: string; on: boolean; default: boolean; setBy: string }>;
    expect(list).toHaveLength(23);
    expect(list.find((c) => c.id === 'vulnerabilities')).toMatchObject({ on: true, default: false, setBy: '--enable' });
    expect(list.find((c) => c.id === 'malware')).toMatchObject({ on: true, default: true, setBy: 'default' });
  });

  it('refuses unknown checks and turning existence off', async () => {
    await expect(run('checks', 'disable', 'existence')).rejects.toThrow(UsageError);
    await expect(run('checks', 'enable', 'nope')).rejects.toThrow(/Unknown check "nope"/);
    expect(existsSync(join(dir, '.pkgsniff.json'))).toBe(false);
  });
});

// --- pkgsniff audit ------------------------------------------------------------------------------

describe('pkgsniff audit', () => {
  const lockfile = (packages: Record<string, string>) =>
    file('package-lock.json', {
      name: 'demo',
      lockfileVersion: 3,
      packages: {
        '': { name: 'demo' },
        ...Object.fromEntries(
          Object.entries(packages).map(([n, v]) => [
            `node_modules/${n}`,
            { version: v, resolved: `https://registry.npmjs.org/${n}/-/${n.split('/').pop()}-${v}.tgz` },
          ]),
        ),
      },
    });

  it('finds known malware in a lockfile and exits 1', async () => {
    lockfile({ 'left-pad': '1.3.0', 'evil-pkg': '1.0.0' });
    network({ 'evil-pkg@1.0.0': [{ id: 'MAL-2026-9' }] });
    expect(await run('audit')).toBe(1);
    expect(out).toContain('pkgsniff audit: 2 locked packages checked for known malware');
    expect(out).toContain('BLOCK  evil-pkg@1.0.0 (npm, package-lock.json): reported as malware: MAL-2026-9');
    expect(out).toContain('1 package is known malware.');
    // One request, with the exact versions.
    expect(post.calls).toHaveLength(1);
    expect(post.calls[0]!.body).toEqual({
      queries: [
        { package: { name: 'left-pad', ecosystem: 'npm' }, version: '1.3.0' },
        { package: { name: 'evil-pkg', ecosystem: 'npm' }, version: '1.0.0' },
      ],
    });
  });

  it('passes a clean lockfile, and lists vulnerabilities only when asked', async () => {
    lockfile({ 'left-pad': '1.3.0', lib: '1.1.0' });
    network({ 'lib@1.1.0': [{ id: 'GHSA-aaaa' }] });
    expect(await run('audit')).toBe(0);
    expect(out).toContain('No known malware in 2 packages.');
    expect(out).toContain('Known vulnerabilities are not listed; add --enable vulnerabilities to see them.');
    out = '';
    expect(await run('audit', '--enable', 'vulnerabilities')).toBe(0);
    expect(out).toContain('WARN   lib@1.1.0 (npm): GHSA-aaaa');
    expect(await run('audit', '--enable', 'vulnerabilities', '--strict')).toBe(1);
  });

  it('reports JSON', async () => {
    lockfile({ 'evil-pkg': '1.0.0' });
    network({ 'evil-pkg@1.0.0': [{ id: 'MAL-2026-9' }] });
    expect(await run('audit', '--json')).toBe(1);
    expect(json()).toMatchObject({
      verdict: 'block',
      packages: 1,
      findings: [{ ecosystem: 'npm', name: 'evil-pkg', version: '1.0.0', malware: ['MAL-2026-9'], vulnerabilities: [] }],
    });
  });

  it('never sends private names to OSV.dev', async () => {
    lockfile({ 'left-pad': '1.3.0', '@acme/secret': '1.0.0' });
    file('.pkgsniff.json', { privateNames: ['@acme/*'] });
    expect(await run('audit')).toBe(0);
    expect(out).toContain('1 private packages skipped (not sent to OSV.dev)');
    expect(JSON.stringify(post.calls)).not.toContain('acme');
  });

  it('reads the .npmrc next to each lockfile in a monorepo', async () => {
    file('web/package.json', { name: 'web' });
    file('web/.npmrc', '@web-private:registry=https://npm.web.internal/\n');
    file('web/package-lock.json', {
      lockfileVersion: 3,
      packages: {
        'node_modules/@web-private/secret': { version: '1.0.0', resolved: 'https://registry.npmjs.org/@web-private/secret/-/secret-1.0.0.tgz' },
        'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz' },
      },
    });
    network();
    expect(await run('audit', '--json', 'web')).toBe(0);
    expect(json()).toMatchObject({ packages: 1, privateSkipped: 1 });
    expect(JSON.stringify(post.calls)).toContain('left-pad');
    expect(JSON.stringify(post.calls)).not.toContain('secret');
  });

  it('skips packages from non-public registries and source-less lockfile entries', async () => {
    file('package-lock.json', {
      name: 'demo',
      lockfileVersion: 3,
      packages: {
        '': { name: 'demo' },
        'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz' },
        'node_modules/internal': { version: '2.0.0', resolved: 'https://npm.internal.example/internal/-/internal-2.0.0.tgz' },
        'node_modules/bundled': { version: '3.0.0', inBundle: true },
      },
    });
    network();
    expect(await run('audit', '--json')).toBe(0);
    expect(json()).toMatchObject({ packages: 1, privateSkipped: 0, sourceSkipped: 2 });
    expect(post.calls).toHaveLength(1);
    expect(JSON.stringify(post.calls)).toContain('left-pad');
    expect(JSON.stringify(post.calls)).not.toContain('internal');
    expect(JSON.stringify(post.calls)).not.toContain('bundled');

    expect(await run('audit')).toBe(0);
    expect(out).toContain('2 packages skipped (not from a public registry, or no source recorded; not sent to OSV.dev)');
  });

  it('says it verified nothing when OSV.dev is down', async () => {
    lockfile({ 'left-pad': '1.3.0' });
    network({}, { osvFails: new Error('ECONNRESET') });
    expect(await run('audit')).toBe(1);
    expect(err).toContain('pkgsniff audit: could not ask OSV.dev (ECONNRESET). Nothing was verified.');
  });

  it('needs a lockfile and at least one of its checks', async () => {
    await expect(run('audit')).rejects.toThrow(/No lockfile here/);
    lockfile({ 'left-pad': '1.3.0' });
    await expect(run('audit', '--disable', 'malware')).rejects.toThrow(/both off/);
  });
});

// --- pkgsniff npx / uvx ----------------------------------------------------------------------------

describe('one-off tools', () => {
  it('checks the package, then runs it at the version checked (dry run)', async () => {
    expect(await run('npx', '--dry-run', 'cowsay', 'hello')).toBe(0);
    expect(out).toContain('PASS   cowsay@1.6.0');
    expect(out).toContain('Would run: npx --yes cowsay@1.6.0 hello');
  });

  it("doesn't run a blocked tool", async () => {
    expect(await run('npx', '--dry-run', 'cowsya', 'hello')).toBe(1);
    expect(out).toContain('BLOCK  cowsya');
    expect(out).not.toContain('Would run');
  });

  it("runs the project's own copy without a lookup", async () => {
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '.bin', 'cowsay'), '');
    expect(await run('npx', '--dry-run', 'cowsay')).toBe(0);
    expect(out).toContain("running the project's own");
    expect(get.calls).toEqual([]);
  });
});

describe('other commands', () => {
  it('prints the version and help', async () => {
    expect(await run('--version')).toBe(0);
    expect(out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    out = '';
    expect(await run('--help')).toBe(0);
    expect(out).toContain('pkgsniff checks');
    expect(out).toContain('--enable');
  });

  it('shows and clears the cache', async () => {
    await run('npm', 'check', 'left-pad');
    out = '';
    await run('cache', 'dir');
    expect(out.trim()).toBe(join(dir, '.cache', 'v2'));
    out = '';
    await run('cache', 'clear');
    expect(out).toMatch(/removed [1-9]\d* cached entries/);
  });
});

describe('turning checks off for one package', () => {
  it('blocks a young package, says how to allow it, and allows only that package once the user does', async () => {
    expect(await run('npm', 'check', 'young-lib')).toBe(1);
    expect(out).toContain('pkgsniff checks allow npm:young-lib age');

    out = '';
    expect(await run('checks', 'allow', 'npm:young-lib', 'age')).toBe(0);
    expect(out).toContain('Allowed for npm:young-lib: age');
    expect(JSON.parse(readFileSync(join(dir, '.pkgsniff.json'), 'utf8'))).toEqual({ allow: { 'npm:young-lib': ['age'] } });

    out = '';
    expect(await run('npm', 'check', 'young-lib')).toBe(0);
    expect(out).toContain('Not checked for this package: age (allowed in');
    expect(await run('npm', 'check', 'young-too')).toBe(1);

    out = '';
    await run('checks');
    expect(out).toMatch(/Turned off for one package:\n {2}npm:young-lib {2}age/);
  });

  it('refuses checks a later, hijacked release must still set off, and malformed entries', async () => {
    await expect(run('checks', 'allow', 'npm:left-pad', 'cooldown')).rejects.toThrow(/can't be turned off for one package/);
    await expect(run('checks', 'allow', 'npm:left-pad', 'malware')).rejects.toThrow(UsageError);
    await expect(run('checks', 'allow', 'left-pad', 'age')).rejects.toThrow(/<ecosystem>:<name>/);
    await expect(run('checks', 'allow', 'npm:left-pad')).rejects.toThrow(/Name the package and the checks/);
    expect(existsSync(join(dir, '.pkgsniff.json'))).toBe(false);
  });

  it("applies a project's allow list and lowered thresholds only once trusted, and raised thresholds at once", async () => {
    file('.pkgsniff.json', { allow: { 'npm:young-lib': ['age'] }, thresholds: { minPackageAgeDays: 5 } });
    expect(await run('npm', 'check', 'young-lib')).toBe(1);
    expect(err).toContain('loosens pkgsniff (allows npm:young-lib; sets minPackageAgeDays to 5)');
    await run('checks', 'trust');
    err = '';
    expect(await run('npm', 'check', 'young-too')).toBe(0); // 10 days old, the trusted limit is 5
    expect(err).toBe('');

    file('.pkgsniff.json', { thresholds: { minPackageAgeDays: 3000 } });
    out = '';
    expect(await run('npm', 'check', 'left-pad')).toBe(1); // stricter needs no trust
    expect(out).toContain('(less than 3000 days)');
  });
});

describe('agent mode', () => {
  const AGENT_VARS = ['PKGSNIFF_AGENT', 'CLAUDECODE', 'AI_AGENT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'GEMINI_CLI', 'COPILOT_CLI', 'CURSOR_AGENT', 'CLINE_ACTIVE', 'WINDSURF_CASCADE_TERMINAL'];
  beforeEach(() => {
    for (const name of AGENT_VARS) vi.stubEnv(name, undefined);
  });

  it('blocks warnings when an AI agent runs pkgsniff, and says why and what the user can do', async () => {
    vi.stubEnv('CLAUDECODE', '1');
    expect(await run('npm', 'check', 'quiet-lib')).toBe(1);
    expect(out).toContain('Claude Code is checking it, so warnings block');
    expect(out).toContain('pkgsniff checks allow npm:quiet-lib popularity');
    out = '';
    expect(await run('npm', 'check', 'quiet-lib', '--json')).toBe(1);
    expect(json()).toMatchObject({ verdict: 'block', mode: 'agent', agent: 'Claude Code' });
  });

  it('is off for a person, and PKGSNIFF_AGENT=0 turns it off in an agent\'s terminal', async () => {
    expect(await run('npm', 'check', 'quiet-lib')).toBe(0);
    vi.stubEnv('CLAUDECODE', '1');
    vi.stubEnv('PKGSNIFF_AGENT', '0');
    expect(await run('npm', 'check', 'quiet-lib')).toBe(0);
  });
});
