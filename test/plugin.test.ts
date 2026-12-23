import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
