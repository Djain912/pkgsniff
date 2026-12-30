#!/usr/bin/env node
// Runs the pkgsniff version this plugin pins (the plugin's own version), installing it from
// npm into the plugin's data folder the first time. The plugin's hooks, its MCP server and
// the "pkgsniff" command it puts on the Bash tool's PATH all start here.
//
//   node pkgsniff.mjs --plugin-setup   install if needed, print nothing (the SessionStart hook)
//   node pkgsniff.mjs <args>           run pkgsniff <args>
//
// PKGSNIFF_PLUGIN_CLI=/path/to/pkgsniff/dist/cli.js runs that build instead (for working on pkgsniff).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
const say = (text) => process.stderr.write(`pkgsniff plugin: ${text}\n`);

/** Where pkgsniff is installed: the plugin's data folder, which Claude Code keeps across plugin updates. */
function dataDir() {
  if (process.env.CLAUDE_PLUGIN_DATA) return process.env.CLAUDE_PLUGIN_DATA;
  // Commands Claude runs (the bin/ command) don't get CLAUDE_PLUGIN_DATA. The plugin is cached at
  // <config>/plugins/cache/<marketplace>/<plugin>/<version>; its data folder is <config>/plugins/data/<plugin>-<marketplace>.
  const parts = root.split(path.sep);
  const at = parts.lastIndexOf('cache');
  if (at > 0 && parts[at - 1] === 'plugins' && parts.length >= at + 3) {
    const id = `${parts[at + 2]}@${parts[at + 1]}`.replace(/[^A-Za-z0-9_-]/g, '-');
    return [...parts.slice(0, at), 'data', id].join(path.sep);
  }
  const cache = process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cache, 'pkgsniff', 'claude-plugin');
}

const dir = path.join(dataDir(), `pkgsniff-${version}`);
const cliIn = (folder) => path.join(folder, 'node_modules', 'pkgsniff', 'dist', 'cli.js');

/** Runs npm with its output on stderr: stdout may be the MCP connection. Stopped after `timeout` ms. */
function npm(args, cwd, timeout) {
  // npm's own script next to this Node, so no shell is needed (npm.cmd can't be started without one on Windows).
  const bin = path.dirname(process.execPath);
  const script = [path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find(
    (p) => existsSync(p),
  );
  const options = { cwd, stdio: ['ignore', 2, 2], env: process.env, timeout };
  if (script) return spawnSync(process.execPath, [script, ...args], options);
  return spawnSync('npm', args, { ...options, shell: process.platform === 'win32' });
}

/**
 * Installs pkgsniff@<version> once. Two sessions starting at once each install to their own folder; the first to finish wins.
 * `quick` (a hook call) gives up after 25 s, without npm's retries, so the install and then the check fit in the
 * hook's 60 s: Claude Code runs the command when a hook runs out of time.
 */
function ensureInstalled(quick = false) {
  if (existsSync(cliIn(dir))) return true;
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(path.join(tmp, 'package.json'), '{ "private": true }\n');
  say(`installing pkgsniff ${version} from npm (once)...`);
  // pkgsniff and its one dependency run no install scripts.
  const flags = ['--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--loglevel=error', ...(quick ? ['--fetch-retries=0'] : [])];
  const result = npm(['install', `pkgsniff@${version}`, ...flags], tmp, quick ? 25_000 : 100_000);
  if (result.status === 0 && existsSync(cliIn(tmp))) {
    try {
      renameSync(tmp, dir);
    } catch {
      // another session finished first
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  return existsSync(cliIn(dir));
}

const args = process.argv.slice(2);
const override = process.env.PKGSNIFF_PLUGIN_CLI;

if (args[0] === '--plugin-setup') {
  // SessionStart: whatever this prints on stdout would be added to Claude's context, so nothing is.
  if (!override && !ensureInstalled()) {
    say(`could not install pkgsniff ${version} from npm, so packages are not checked yet. It is tried again on the next command.`);
    process.exit(1);
  }
  process.exit(0);
}

if (args[0] === 'hook' && !override) {
  let installed;
  try {
    installed = ensureInstalled(true);
  } catch (err) {
    say(`could not install pkgsniff ${version}: ${err instanceof Error ? err.message : err}`);
    installed = false;
  }
  if (!installed) {
    // Fail closed, as pkgsniff does: what it would check can't be checked, so it doesn't run.
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const { mightInstall } = await import('./might-install.mjs');
    if (!mightInstall(Buffer.concat(chunks).toString('utf8'))) process.exit(0);
    say(
      `could not install pkgsniff ${version} from npm, so this can't be checked and is blocked. ` +
        'It is tried again on the next command. If it keeps failing, ask the user to check the network and npm settings.',
    );
    process.exit(2);
  }
}

if (!override && !ensureInstalled()) {
  say(
    `could not install pkgsniff ${version} from npm, so this was not checked. ` +
      'Check the network and npm settings (npm install pkgsniff), or install it yourself: npm install -g pkgsniff',
  );
  process.exit(1);
}

// pkgsniff runs in this same process (one Node start per hook call) and reads its arguments from process.argv.
const cli = override || cliIn(dir);
process.argv = [process.argv[0], cli, ...args];
await import(pathToFileURL(cli).href);
