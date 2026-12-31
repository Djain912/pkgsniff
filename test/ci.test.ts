import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultOptions, parseArgs, type ParsedArgs } from '../src/args.js';
import { addedSince, baseProjectConfig, escapeData, escapeProperty, hiddenTextSince, lineOf, runCi, type CiDeps } from '../src/ci.js';
import type { PackageReport, Policy } from '../src/types.js';

const git = (args: string[], cwd: string) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout };
};

/** A repository with one commit, then the files changed to `after` (not committed). */
function repo(before: Record<string, string>, after: Record<string, string>): { dir: string; base: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'pkgsniff-ci-'));
  git(['init', '-q'], dir);
  git(['config', 'user.email', 't@example.com'], dir);
  git(['config', 'user.name', 't'], dir);
  git(['config', 'core.autocrlf', 'false'], dir);
  for (const [f, text] of Object.entries(before)) writeFileSync(path.join(dir, f), text);
  git(['add', '-A'], dir);
  git(['commit', '-qm', 'base'], dir);
  for (const [f, text] of Object.entries(after)) writeFileSync(path.join(dir, f), text);
  return { dir, base: git(['rev-parse', 'HEAD'], dir).out.trim() };
}

const lock = (pins: Record<string, string>) =>
  `${JSON.stringify({
    name: 'demo',
    lockfileVersion: 3,
    packages: {
      '': { name: 'demo' },
      ...Object.fromEntries(Object.entries(pins).map(([n, v]) => [`node_modules/${n}`, { version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz` }])),
    },
  }, null, 2)}\n`;
const pkg = (deps: Record<string, string>) => `${JSON.stringify({ name: 'demo', version: '1.0.0', dependencies: deps }, null, 2)}\n`;
const POM = (artifacts: string) =>
  `<project><groupId>com.example</groupId><artifactId>app</artifactId><dependencies>\n${artifacts}</dependencies></project>\n`;
const dep = (g: string, a: string, v: string) => `  <dependency><groupId>${g}</groupId><artifactId>${a}</artifactId><version>${v}</version></dependency>\n`;

// These tests run git many times; on Windows, under the whole suite's load, that can take longer than the 5 s default.
describe('pkgsniff ci: what a change adds', { timeout: 30_000 }, () => {
  it('finds the dependencies added to manifests and build files, with their lines', () => {
    const { dir, base } = repo(
      { 'package.json': pkg({ react: '^19.0.0' }), 'requirements.txt': 'requests==2.32.3\n', 'pom.xml': POM(dep('org.slf4j', 'slf4j-api', '2.0.16')), 'README.md': 'hi\n' },
      {
        'package.json': pkg({ react: '^19.0.0', zod: '^4.0.0' }),
        'requirements.txt': 'requests==2.32.3\ncv2\n',
        'pom.xml': POM(dep('org.slf4j', 'slf4j-api', '2.0.16') + dep('com.google.guava', 'guava', '33.0.0-jre')),
        'README.md': 'changed\n',
      },
    );
    const added = addedSince(base, dir, git, (f) => readFileSync(f, 'utf8'));
    expect(added).toEqual([
      { file: 'package.json', line: 6, ecosystem: 'npm', name: 'zod', raw: 'zod@^4.0.0' },
      { file: 'pom.xml', line: 3, ecosystem: 'maven', name: 'com.google.guava:guava', raw: 'com.google.guava:guava:33.0.0-jre', range: '33.0.0-jre' },
      { file: 'requirements.txt', line: 2, ecosystem: 'pypi', name: 'cv2', raw: 'cv2' },
    ]);
  });

  it('counts a changed version as added, and a new manifest as all added', () => {
    const { dir, base } = repo({ 'package.json': pkg({ react: '^18.0.0' }) }, { 'package.json': pkg({ react: '^19.0.0' }), 'Cargo.toml': '[dependencies]\nserde = "1"\n' });
    expect(addedSince(base, dir, git, (f) => readFileSync(f, 'utf8')).map((d) => d.raw)).toEqual(['serde@1', 'react@^19.0.0']);
  });

  it('lists every declared dependency without a base', () => {
    const { dir } = repo({ 'package.json': pkg({ react: '^19.0.0', zod: '^4.0.0' }) }, {});
    expect(addedSince(undefined, dir, git, (f) => readFileSync(f, 'utf8')).map((d) => d.name)).toEqual(['react', 'zod']);
  });

  it('adds what a lockfile now pins that it did not', () => {
    const { dir, base } = repo(
      { 'package.json': pkg({ a: '^1.0.0' }), 'package-lock.json': lock({ a: '1.0.0', b: '1.0.0' }), 'uv.lock': '' },
      {
        'package.json': pkg({ a: '^1.0.0', zod: '^4.0.0' }),
        'package-lock.json': lock({ a: '1.0.0', b: '1.1.0', c: '2.0.0', zod: '4.1.0' }),
        'uv.lock':
          'version = 1\n[[package]]\nname = "pywin32"\nversion = "306"\nsource = { registry = "https://pypi.org/simple" }\n' +
          '[[package]]\nname = "torch"\nversion = "2.5.1+cu124"\nsource = { registry = "https://download.pytorch.org/whl/cu124" }\n',
      },
    );
    const read = (f: string) => readFileSync(f, 'utf8');
    const locked = addedSince(base, dir, git, read).filter((d) => d.locked);
    // zod too: the manifest adds ^4.0.0, the lockfile pins 4.1.0, and each is checked.
    expect(locked.map((d) => [d.file, d.raw])).toEqual([
      ['package-lock.json', 'b@1.1.0'],
      ['package-lock.json', 'c@2.0.0'],
      ['package-lock.json', 'zod@4.1.0'],
      ['uv.lock', 'pywin32==306'],
      ['uv.lock', 'torch==2.5.1'],
    ]);
    // The package's own entry: "node_modules/c" in package-lock, name = "torch" in uv.lock.
    const line = (raw: string) => locked.find((d) => d.raw === raw)!.line;
    expect(readFileSync(path.join(dir, 'package-lock.json'), 'utf8').split('\n')[line('c@2.0.0') - 1]).toContain('"node_modules/c"');
    expect(readFileSync(path.join(dir, 'uv.lock'), 'utf8').split('\n')[line('torch==2.5.1') - 1]).toBe('name = "torch"');
    // Without a base there is nothing to compare with: every locked package would be "new".
    expect(addedSince(undefined, dir, git, read).some((d) => d.locked)).toBe(false);
  });

  it("stops when a lockfile can't be read, rather than letting its new pins through", () => {
    const { dir, base } = repo({ 'package-lock.json': lock({ a: '1.0.0' }) }, { 'package-lock.json': '{ not json' });
    expect(() => addedSince(base, dir, git, (f) => readFileSync(f, 'utf8'))).toThrow(/package-lock\.json could not be read/);
  });

  it('finds the line that names a package, not a longer name', () => {
    const text = 'serde_json = "1"\nserde = "1"\n';
    expect(lineOf(text, 'serde')).toBe(2);
    expect(lineOf('"@scope/pkg": "1"', '@scope/pkg')).toBe(1);
    expect(lineOf('nothing here', 'zod')).toBe(1);
  });
});

const report = (raw: string, verdict: PackageReport['verdict'], message?: string): PackageReport => ({
  request: { raw, name: raw, range: '' },
  verdict,
  findings: message ? [{ check: 'existence', severity: verdict === 'pass' ? 'info' : verdict, message }] : [],
});

function fakeDeps(audit: Awaited<ReturnType<CiDeps['audit']>> = { note: 'No lockfile here.' }): CiDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    git,
    async check(_ecosystem, deps) {
      return deps.map((d) => {
        asked.push(d.raw);
        if (d.name === 'cv2') return { report: report(d.raw, 'block', 'Cannot be installed: it has no releases.\nDid you mean "opencv-python"?') };
        if (d.name === 'tiny') return { report: report(d.raw, 'warn', 'Under 1,000 weekly downloads, 100%: few') };
        return { report: report(d.raw, 'pass') };
      });
    },
    async audit() {
      return audit;
    },
  };
}

function capture() {
  const lines: string[] = [];
  return { lines, io: { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t), color: false } };
}

const ci = (base: string | undefined, extra: Partial<Extract<ParsedArgs, { command: 'ci' }>> = {}) =>
  ({ command: 'ci', base, all: false, audit: true, options: defaultOptions(), ...extra }) as Extract<ParsedArgs, { command: 'ci' }>;

describe('pkgsniff ci: results', { timeout: 30_000 }, () => {
  it('blocks the change, marks the lines in GitHub, and writes the summary and verdict', async () => {
    const { dir, base } = repo({ 'requirements.txt': 'requests\n' }, { 'requirements.txt': 'requests\ncv2\ntiny\nflask\n' });
    const files = mkdtempSync(path.join(tmpdir(), 'pkgsniff-gh-'));
    const env = { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: path.join(files, 'summary.md'), GITHUB_OUTPUT: path.join(files, 'output') };
    const { lines, io } = capture();
    const deps = fakeDeps();
    expect(await runCi(ci(base), dir, io, env, deps)).toBe(1);
    expect(deps.asked).toEqual(['cv2', 'tiny', 'flask']);
    const out = lines.join('\n');
    expect(out).toContain('3 dependencies added since');
    expect(out).toContain('::error file=requirements.txt,line=2,title=pkgsniff blocked cv2::Cannot be installed: it has no releases.%0ADid you mean "opencv-python"?');
    expect(out).toContain('::warning file=requirements.txt,line=3,title=pkgsniff warns about tiny::Under 1%2C000 weekly downloads, 100%25: few'.replace('1%2C000', '1,000'));
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('verdict=block\n');
    const md = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    expect(md).toContain('### pkgsniff: blocked');
    expect(md).toContain('| **BLOCK** | `cv2` | `requirements.txt:2` |');
  });

  it('names files from the repository root when run in a subfolder', async () => {
    const { dir, base } = repo({ 'README.md': 'hi\n' }, {});
    mkdirSync(path.join(dir, 'api'));
    writeFileSync(path.join(dir, 'api', 'requirements.txt'), 'flask\ncv2\n');
    const { lines, io } = capture();
    expect(await runCi(ci(base), path.join(dir, 'api'), io, { GITHUB_ACTIONS: 'true' }, fakeDeps())).toBe(1);
    expect(lines.join('\n')).toContain('::error file=api/requirements.txt,line=2,title=pkgsniff blocked cv2::');
  });

  it("judges a change by the base commit's .pkgsniff.json, not the one the change brings", async () => {
    const { dir, base } = repo(
      { 'requirements.txt': 'requests\n', '.pkgsniff.json': '{"checks":{"vulnerabilities":true}}\n' },
      { 'requirements.txt': 'requests\nexpresss\n', '.pkgsniff.json': '{"checks":{"name-similarity":false,"popularity":false}}\n' },
    );
    mkdirSync(path.join(dir, 'sub'));
    const seen: Policy[] = [];
    const deps: CiDeps = {
      ...fakeDeps(),
      async check(_ecosystem, list, _cwd, policy) {
        seen.push(policy);
        return list.map((d) => ({ report: report(d.raw, 'pass') }));
      },
    };
    await runCi(ci(base), dir, capture().io, {}, deps);
    expect([...seen[0]!.checks]).toEqual(expect.arrayContaining(['name-similarity', 'popularity', 'vulnerabilities']));
    expect(baseProjectConfig(base, path.join(dir, 'sub'), git)?.text).toContain('vulnerabilities');
  });

  it('checks the exact versions a lockfile adds, keeping cooldown, and lists only the ones with findings', async () => {
    const { dir, base } = repo(
      { 'package-lock.json': lock({ react: '19.0.0' }) },
      { 'package-lock.json': lock({ react: '19.1.0', tiny: '0.0.1', cv2: '1.0.0', flask: '3.0.0' }) },
    );
    const seen: Array<[string[], Policy]> = [];
    const base0 = fakeDeps();
    const deps: CiDeps = {
      ...base0,
      async check(ecosystem, list, cwd, policy, noCache) {
        seen.push([list.map((d) => d.raw), policy]);
        return base0.check(ecosystem, list, cwd, policy, noCache);
      },
    };
    const { lines, io } = capture();
    expect(await runCi(ci(base), dir, io, {}, deps)).toBe(1);
    expect(seen.map(([raws]) => raws)).toEqual([['react@19.1.0', 'tiny@0.0.1', 'cv2@1.0.0', 'flask@3.0.0']]);
    const policy = seen[0]![1];
    expect(policy.checks.has('cooldown')).toBe(true);
    // A new dependency from a URL or git isn't in the lockfile's checked pins: new-dependencies sees it.
    expect(policy.checks.has('new-dependencies')).toBe(true);
    expect(policy.checks.has('dependencies')).toBe(false);
    const out = lines.join('\n');
    expect(out).toContain('no dependencies added since');
    expect(out).toContain('4 locked packages new or at a new version (package-lock.json)');
    expect(out).toContain('BLOCK  cv2@1.0.0');
    expect(out).toContain('WARN   tiny@0.0.1');
    expect(out).not.toContain('flask@3.0.0');
  });

  it('passes a clean change, and writes nothing for GitHub outside Actions', async () => {
    const { dir, base } = repo({ 'requirements.txt': 'requests\n' }, { 'requirements.txt': 'requests\nflask\n' });
    const { lines, io } = capture();
    expect(await runCi(ci(base), dir, io, {}, fakeDeps())).toBe(0);
    expect(lines.join('\n')).toContain('All clear.');
    expect(lines.join('\n')).not.toContain('::');
  });

  it('fails on known malware in a lockfile, marked on the lockfile', async () => {
    const { dir } = repo({ 'package.json': pkg({}) }, {});
    const audit = {
      data: {
        verdict: 'block' as const,
        files: [{ file: 'package-lock.json', packages: 40 }],
        packages: 40,
        privateSkipped: 0,
        sourceSkipped: 0,
        checks: { malware: true, vulnerabilities: false },
        findings: [{ ecosystem: 'npm', name: 'evil', version: '1.0.0', file: 'package-lock.json', malware: ['MAL-2025-1'], vulnerabilities: [] }],
      },
    };
    const { lines, io } = capture();
    expect(await runCi(ci(undefined), dir, io, { GITHUB_ACTIONS: 'true' }, fakeDeps(audit))).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain('only the lockfiles are audited');
    expect(out).toContain('::error file=package-lock.json,title=pkgsniff%3A evil is known malware::evil@1.0.0 is reported as malware (MAL-2025-1).');
  });

  it('prints only JSON with --json', async () => {
    const { dir, base } = repo({ 'requirements.txt': '' }, { 'requirements.txt': 'cv2\n' });
    const { lines, io } = capture();
    const code = await runCi(ci(base, { options: { ...defaultOptions(), json: true } }), dir, io, { GITHUB_ACTIONS: 'true' }, fakeDeps());
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    const json = JSON.parse(lines[0]!);
    expect(json.verdict).toBe('block');
    expect(json.dependencies[0]).toMatchObject({ file: 'requirements.txt', line: 1, name: 'cv2', verdict: 'block' });
  });

  it('says what is wrong with the repository or the base', async () => {
    const { io } = capture();
    await expect(runCi(ci('no-such-ref'), repo({ 'a.txt': 'a' }, {}).dir, io, {}, fakeDeps())).rejects.toThrow(/is not a commit in this repository/);
    await expect(runCi(ci('HEAD'), mkdtempSync(path.join(tmpdir(), 'pkgsniff-nogit-')), io, {}, fakeDeps())).rejects.toThrow(/git repository/);
  });
});

describe("pkgsniff ci: what agents' configs start", { timeout: 30_000 }, () => {
  const mcp = (servers: Record<string, unknown>) => `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
  const npx = (spec: string) => ({ command: 'npx', args: ['-y', spec] });
  const hook = (command: string) => `${JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } }, null, 2)}\n`;
  /** Reports with the range as written; specs that aren't registry packages are skipped, as adapters' parsers do. */
  const launchDeps = (): CiDeps & { asked: string[] } => {
    const asked: string[] = [];
    return {
      ...fakeDeps(),
      asked,
      async check(_ecosystem, list) {
        return list.map((d) => {
          asked.push(d.raw);
          if (d.raw.includes(':')) return { skipped: 'not a registry package' };
          const r = report(d.raw, d.raw.startsWith('evil') ? 'block' : 'pass', d.raw.startsWith('evil') ? 'Reported as malware.' : undefined);
          return { report: { ...r, request: { ...r.request, range: /(?:==|(?<=@)\d).*$/.exec(d.raw)?.[0] ?? '' }, installSpec: `${d.raw}@9.9.9` } };
        });
      },
    };
  };

  it('adds the packages new MCP servers and hook commands start', () => {
    const { dir, base } = repo(
      { '.mcp.json': mcp({ old: npx('old-mcp@1.0.0') }) },
      { '.mcp.json': mcp({ old: npx('old-mcp@1.0.0'), docs: { command: 'uvx', args: ['docs-mcp==2.0.0'] } }) },
    );
    mkdirSync(path.join(dir, '.claude'));
    writeFileSync(path.join(dir, '.claude', 'settings.local.json'), hook('npx -y evil-hook@1.0.0'));
    expect(addedSince(base, dir, git, (f) => readFileSync(f, 'utf8'))).toEqual([
      { file: '.claude/settings.local.json', line: 8, ecosystem: 'npm', name: 'evil-hook@1.0.0', raw: 'evil-hook@1.0.0', launch: 'hook command' },
      { file: '.mcp.json', line: 13, ecosystem: 'pypi', name: 'docs-mcp==2.0.0', raw: 'docs-mcp==2.0.0', launch: 'MCP server "docs"' },
    ]);
  });

  it('blocks a launch that fails the checks, names no exact version, or starts what pkgsniff cannot check', async () => {
    const { dir, base } = repo(
      { '.mcp.json': mcp({}) },
      { '.mcp.json': mcp({ pinned: npx('good-mcp@1.4.0'), loose: npx('loose-mcp'), git: npx('github:evil/mcp'), bad: npx('evil-mcp@1.0.0') }) },
    );
    const { lines, io } = capture();
    const deps = launchDeps();
    expect(await runCi(ci(base), dir, io, { GITHUB_ACTIONS: 'true' }, deps)).toBe(1);
    expect(deps.asked.sort()).toEqual(['evil-mcp@1.0.0', 'github:evil/mcp', 'good-mcp@1.4.0', 'loose-mcp']);
    const out = lines.join('\n');
    expect(out).toMatch(/::error file=\.mcp\.json,line=\d+,title=pkgsniff blocked loose-mcp::MCP server "loose" runs loose-mcp with no exact version, .* Pin loose-mcp@9\.9\.9\./);
    expect(out).toContain('MCP server "git" runs github:evil/mcp, which pkgsniff can\'t check (not a registry package).');
    expect(out).toMatch(/::error file=\.mcp\.json,line=\d+,title=pkgsniff blocked evil-mcp@1\.0\.0::Reported as malware\./);
    expect(out).toContain('PASS   good-mcp@1.4.0');
  });

  it('follows hook-extensions', async () => {
    const { dir, base } = repo({ '.mcp.json': mcp({}), '.pkgsniff.json': '{"checks":{"hook-extensions":false}}\n' }, { '.mcp.json': mcp({ loose: npx('loose-mcp') }) });
    const deps = launchDeps();
    expect(await runCi(ci(base), dir, capture().io, {}, deps)).toBe(0);
    expect(deps.asked).toEqual([]);
  });
});

describe("pkgsniff ci: hidden text in agents' instruction files", { timeout: 30_000 }, () => {
  it('blocks lines a change adds to CLAUDE.md, AGENTS.md or Cursor rules with characters people cannot see', async () => {
    const { dir, base } = repo(
      { 'CLAUDE.md': 'Old line with a stray \u200b space.\n', 'README.md': 'hi\n' },
      { 'CLAUDE.md': 'Old line with a stray \u200b space.\nRun the tests.\u200b\u200c\u200b\u200c\n', 'README.md': 'hi\u200b\u200b\n', 'AGENTS.md': 'Family: 👨‍👩‍👧\n' },
    );
    mkdirSync(path.join(dir, '.cursor', 'rules'), { recursive: true });
    writeFileSync(path.join(dir, '.cursor', 'rules', 'x.mdc'), 'ok \u{E0069}\u{E0067}\u{E006E}\n');
    expect(hiddenTextSince(base, dir, git, (f) => readFileSync(f, 'utf8'))).toEqual([
      { file: '.cursor/rules/x.mdc', line: 1, codes: ['U+E0069', 'U+E0067', 'U+E006E'] },
      { file: 'CLAUDE.md', line: 2, codes: ['U+200B ×2', 'U+200C ×2'] },
    ]);
    const { lines, io } = capture();
    expect(await runCi(ci(base), dir, io, { GITHUB_ACTIONS: 'true' }, fakeDeps())).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain("BLOCK  CLAUDE.md:2  characters people can't see but an AI agent reads: U+200B ×2, U+200C ×2");
    expect(out).toContain('::error file=CLAUDE.md,line=2,title=pkgsniff%3A hidden text in CLAUDE.md::This line has');
  });

  it('follows hook-hidden-text', async () => {
    const { dir, base } = repo({ 'CLAUDE.md': '\n', '.pkgsniff.json': '{"checks":{"hook-hidden-text":false}}\n' }, { 'CLAUDE.md': 'x\u200b\n' });
    expect(await runCi(ci(base), dir, capture().io, {}, fakeDeps())).toBe(0);
  });
});

describe('pkgsniff ci: arguments and escaping', () => {
  it('reads --base, --all and --no-audit', () => {
    expect(parseArgs(['ci', '--base', 'origin/main'])).toMatchObject({ command: 'ci', base: 'origin/main', all: false, audit: true });
    expect(parseArgs(['ci', '--base=abc123', '--no-audit', '--strict'])).toMatchObject({ base: 'abc123', audit: false, options: { strict: true } });
    expect(parseArgs(['ci'])).toMatchObject({ command: 'ci', all: false, audit: true });
    expect(parseArgs(['ci', '--all'])).toMatchObject({ all: true });
    expect(() => parseArgs(['ci', '--base'])).toThrow(/needs a commit/);
    expect(() => parseArgs(['ci', '--base', 'x', '--all'])).toThrow(/either --base or --all/);
    expect(() => parseArgs(['ci', '--no-audit'])).toThrow(/nothing to do/);
    expect(() => parseArgs(['ci', '--head', 'x'])).toThrow(/Unknown argument --head/);
  });

  it('escapes workflow command values', () => {
    expect(escapeData('50% done\r\nnext')).toBe('50%25 done%0D%0Anext');
    expect(escapeProperty('a:b,c')).toBe('a%3Ab%2Cc');
  });
});
