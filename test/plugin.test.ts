import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { hookRoute } from '../src/hook/prefilter.js';
import { EDIT_TOOLS, HOOK_MATCHER } from '../src/init/templates.js';

const repo = path.resolve(__dirname, '..');
const plugin = path.join(repo, 'plugins', 'pkgsniff');
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const launcher = path.join(plugin, 'scripts', 'pkgsniff.mjs');

describe('Claude Code plugin', () => {
  const manifest = json(path.join(plugin, '.claude-plugin', 'plugin.json'));

  it('installs the pkgsniff version it is released with', () => {
    // The launcher installs pkgsniff@<plugin version>: bump both together.
    expect(manifest.version).toBe(json(path.join(repo, 'package.json')).version);
    expect(manifest.name).toBe('pkgsniff');
  });

  it('is listed in the repository marketplace under the same name', () => {
    const market = json(path.join(repo, '.claude-plugin', 'marketplace.json'));
    expect(market.name).toBe('pkgsniff');
    const entry = market.plugins.find((p: { name: string }) => p.name === manifest.name);
    expect(entry.source).toBe('./plugins/pkgsniff');
    expect(existsSync(path.join(repo, entry.source, '.claude-plugin', 'plugin.json'))).toBe(true);
  });

  it('hooks every tool "pkgsniff init" hooks, through the launcher, without a shell', () => {
    const hooks = json(path.join(plugin, 'hooks', 'hooks.json')).hooks;
    const [pre] = hooks.PreToolUse;
    const tools: string[] = pre.matcher.split('|');
    for (const t of [...HOOK_MATCHER.split('|'), ...EDIT_TOOLS]) expect(tools).toContain(t);
    expect(pre.hooks).toEqual([
      { type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/scripts/pkgsniff.mjs', 'hook', 'claude'], timeout: 60 },
    ]);
    expect(hooks.SessionStart[0].hooks[0].args).toEqual(['${CLAUDE_PLUGIN_ROOT}/scripts/pkgsniff.mjs', '--plugin-setup']);
  });

  it('starts the MCP server through the launcher', () => {
    expect(json(path.join(plugin, '.mcp.json')).mcpServers.pkgsniff).toEqual({
      command: 'node',
      args: ['${CLAUDE_PLUGIN_ROOT}/scripts/pkgsniff.mjs', 'mcp'],
    });
  });

  it('puts a pkgsniff command on the PATH for bash and for Windows', () => {
    const sh = readFileSync(path.join(plugin, 'bin', 'pkgsniff'), 'utf8');
    expect(sh.startsWith('#!/bin/sh\n')).toBe(true);
    expect(sh).toContain('scripts/pkgsniff.mjs');
    expect(readFileSync(path.join(plugin, 'bin', 'pkgsniff.cmd'), 'utf8')).toContain('scripts\\pkgsniff.mjs');
  });

  it('has a skill with a name and a description', () => {
    const skill = readFileSync(path.join(plugin, 'skills', 'check', 'SKILL.md'), 'utf8');
    expect(skill).toMatch(/^---\nname: check\ndescription: .+\n/);
  });
});

describe('plugin launcher', () => {
  // A stand-in pkgsniff that reports what it was started with.
  const fake = path.join(mkdtempSync(path.join(tmpdir(), 'pkgsniff-launcher-')), 'cli.js');
  writeFileSync(fake, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  const run = (args: string[]) =>
    spawnSync(process.execPath, [launcher, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PKGSNIFF_PLUGIN_CLI: fake, CLAUDE_PLUGIN_DATA: path.dirname(fake) },
    });

  it('passes its arguments to pkgsniff', () => {
    const r = run(['hook', 'claude']);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(['hook', 'claude']);
    expect(JSON.parse(run(['npm', 'check', 'zod@^3']).stdout)).toEqual(['npm', 'check', 'zod@^3']);
  });

  it('prints nothing on stdout for the session-start setup', () => {
    const r = run(['--plugin-setup']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('blocks what might install, and lets the rest run, when pkgsniff cannot be installed', () => {
    // A regular file where the plugin's data folder would be makes the install fail at once, without a network call.
    const blocker = path.join(mkdtempSync(path.join(tmpdir(), 'pkgsniff-offline-')), 'not-a-folder');
    writeFileSync(blocker, '');
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PLUGIN_DATA: blocker };
    delete env.PKGSNIFF_PLUGIN_CLI;
    const hook = (toolInput: object) =>
      spawnSync(process.execPath, [launcher, 'hook', 'claude'], { encoding: 'utf8', env, input: JSON.stringify({ tool_name: 'Bash', tool_input: toolInput }) });

    const install = hook({ command: 'npm install left-pad' });
    expect(install.status).toBe(2);
    expect(install.stderr).toContain("can't be checked and is blocked");
    expect(hook({ command: 'npm test' }).status).toBe(0);
  }, 60_000);

  it("blocks, without pkgsniff, exactly the events pkgsniff's hook would look at", async () => {
    const copy = path.join(plugin, 'scripts', 'might-install.mjs');
    const { mightInstall } = (await import(pathToFileURL(copy).href)) as { mightInstall: (input: string) => boolean };
    const bash = (command: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
    const edit = (file_path: string) => JSON.stringify({ tool_name: 'Write', tool_input: { file_path, content: '' } });
    const events = [
      ...['npm install left-pad', 'n"pm" install x', 'np\\m i x', 'python -mpip install requests', 'yarnpkg add x', 'npx cowsay', 'uvx ruff',
        'uv run -w rich app.py', 'pip install -U six', 'cargo add serde', 'bun a zod', 'setx npm_config_registry http://e.example/',
        'echo export PIP_INDEX_URL=x >> ~/.bashrc', 'claude plugin disable pkgsniff', 'pkgsniff checks disable age', 'npm test', 'npm run build',
        'cargo build', 'cargo test', 'git commit -am "bump pyproject.toml"', 'ls -la', 'mvn install', 'echo lodahs >> requirements.txt',
        "sed -i 's/a/b/' package.json", 'cat package.json', 'npm pkg set dependencies.x=1', `node -e "require('fs').writeFileSync('package.json','{}')"`,
        'echo x | xargs pip install'].map(bash),
      ...['package.json', 'src/app.ts', 'requirements/base.txt', 'requirements-dev.txt', 'pom.xml', 'build.gradle.kts', 'gradle/libs.versions.toml',
        '.npmrc', 'proj/.cargo/config', '/home/u/.config/pkgsniff/config.json', 'C:\\Users\\u\\AppData\\Roaming\\pkgsniff\\trusted.json',
        '.claude/settings.json', '.cursor/hooks.json', '.github/hooks/pkgsniff.json', 'src/curve.ts', 'npm.txt', 'Cargo.toml',
        'C:/ProgramData/pkgsniff//policy.json', '/etc/pkgsniff/x/../policy.json', 'C:\\ProgramData\\pkgsniff\\policy.json::$DATA', '.claude/./settings.json', 'CLAUDE.md', '.cursor/rules/x.mdc', 'docs/notes.md'].map(edit),
      bash('setx ProgramData C:\\x'),
      'not json, mentions npm',
      'not json at all',
      '\uFEFF' + bash('npm i zod'),
    ];
    const prefilter = readFileSync(path.join(repo, 'src', 'hook', 'prefilter.ts'), 'utf8');
    const launcher = readFileSync(copy, 'utf8');
    for (const name of ['PACKAGE_MANAGER', 'INSTALL_VERB', 'RUN_OR_UPDATE_WORD', 'UV_WITH_FLAG', 'BUILD_FILE', 'MANIFEST_FILE',
      'SETTINGS_FILE', 'AGENT_SETTINGS', 'MENTIONS_SETTINGS', 'MENTIONS_BUILD_FILE', 'MCP_CONFIG', 'MENTIONS_EXTENSION', 'WRITES_FILE', 'SCRIPT_WRITES', 'INSTRUCTION_FILE']) {
      const literal = (src: string) => new RegExp(`const ${name} =\\s*(/.+/[a-z]*);`).exec(src)?.[1];
      expect(literal(launcher), name).toBe(literal(prefilter));
    }
    const differ = events.filter((e) => mightInstall(e) !== (hookRoute(e) !== undefined));
    expect(differ).toEqual([]);
    expect(events.filter((e) => mightInstall(e)).length).toBeGreaterThan(10);
    expect(events.filter((e) => !mightInstall(e)).length).toBeGreaterThan(8);
  });
});

describe('GitHub Action', () => {
  const action = readFileSync(path.join(repo, 'action.yml'), 'utf8');
  const field = (name: string) => new RegExp(`^${name}: (.+)$`, 'm').exec(action)?.[1];

  it('meets the GitHub Marketplace rules for its listing', () => {
    expect(field('name')).toBe('pkgsniff');
    // The Marketplace refuses a description of 125 characters or more.
    expect(field('description')!.length).toBeLessThan(125);
    expect(action).toMatch(/^branding:\n {2}icon: \S+\n {2}color: \S+$/m);
  });

  it('installs the action runner from public npm with isolated config and cache', () => {
    const script = readFileSync(path.join(repo, 'scripts', 'github-action.sh'), 'utf8');
    expect(script).toContain('mktemp -d');
    expect(script).toContain('--registry=https://registry.npmjs.org/');
    expect(script).toContain('--ignore-scripts');
    expect(script).toContain('--cache="$sandbox/cache"');
    expect(script).not.toMatch(/\bnpx\b/);
    // npm refuses one file as both configs; test/live/action.live.ts runs the script for real.
    const user = /--userconfig="([^"]+)"/.exec(script)?.[1];
    const global = /--globalconfig="([^"]+)"/.exec(script)?.[1];
    expect(user).toBeDefined();
    expect(global).toBeDefined();
    expect(user).not.toBe(global);
  });
});

describe('MCP Registry entry', () => {
  it('names the npm package and version it is released with', () => {
    // The registry checks package.json's mcpName against server.json's name in the published package.
    const pkg = json(path.join(repo, 'package.json'));
    const server = json(path.join(repo, 'server.json'));
    expect(server.name).toBe(pkg.mcpName);
    expect(server.version).toBe(pkg.version);
    expect(server.packages[0]).toMatchObject({ registryType: 'npm', identifier: pkg.name, version: pkg.version });
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
