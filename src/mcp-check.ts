// pkgsniff mcp check: the MCP servers, hook commands and OpenCode plugins the AI agents on this machine
// start, checked as the hook checks one an agent adds (hook/extensions.ts). The hook only sees what is
// added from now on; servers set up before it, or by hand, would otherwise never be checked, and one
// with no exact version runs whatever release is newest at every start.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { checkLaunches, type CheckedLaunch, type ExtensionDeps } from './hook/extensions.js';

interface Io {
  out(text: string): void;
  err(text: string): void;
  color: boolean;
}

const IN_PROJECT = [
  '.mcp.json',
  '.cursor/mcp.json',
  '.cursor/hooks.json',
  '.vscode/mcp.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.gemini/settings.json',
  '.codex/config.toml',
  '.codex/hooks.json',
  '.windsurf/hooks.json',
  'opencode.json',
  'opencode.jsonc',
];
const IN_HOME = [
  '.claude.json',
  '.claude/settings.json',
  '.cursor/mcp.json',
  '.cursor/hooks.json',
  '.codeium/windsurf/mcp_config.json',
  '.gemini/settings.json',
  '.codex/config.toml',
  '.codex/hooks.json',
  '.copilot/mcp-config.json',
];
// Under %APPDATA%, ~/Library/Application Support or ~/.config.
const IN_APP_CONFIG = ['Claude/claude_desktop_config.json', 'Code/User/mcp.json', 'Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json', 'Zed/settings.json'];
// Under ~/.config on every system.
const IN_XDG = ['opencode/opencode.json', 'opencode/opencode.jsonc', 'zed/settings.json'];

/** The agents' config files that exist: the current folder's, then the user's. */
export function agentConfigFiles(cwd: string, home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exists: (file: string) => boolean = existsSync): string[] {
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const appConfig = platform === 'win32' ? env.APPDATA || path.join(home, 'AppData', 'Roaming') : platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : xdg;
  const files = [
    ...IN_PROJECT.map((f) => path.resolve(cwd, f)),
    ...IN_HOME.map((f) => path.join(home, f)),
    ...IN_APP_CONFIG.map((f) => path.join(appConfig, f)),
    ...IN_XDG.map((f) => path.join(xdg, f)),
  ];
  return [...new Set(files)].filter((f) => exists(f));
}

export async function runMcpCheck(
  cwd: string,
  io: Io,
  { home = homedir(), env = process.env, platform = process.platform, exists = existsSync, read = (f: string) => readFileSync(f, 'utf8'), deps }: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    exists?: (file: string) => boolean;
    read?: (file: string) => string;
    deps?: ExtensionDeps;
  } = {},
): Promise<number> {
  const paint = (code: number) => (s: string) => (io.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const [red, green, dim] = [paint(31), paint(32), paint(2)];
  const files = agentConfigFiles(cwd, home, env, platform, exists);
  if (files.length === 0) {
    io.out('pkgsniff mcp check: no AI agent config files here or in your home folder, so nothing starts an MCP server or hook command.');
    return 0;
  }
  const results = await Promise.all(
    files.map(async (file): Promise<[string, CheckedLaunch[] | string]> => {
      const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
      let text: string;
      try {
        text = read(file);
      } catch (e) {
        return [file, `pkgsniff could not read it (${why(e)})`];
      }
      try {
        const r = await checkLaunches(file, '', text, cwd, deps);
        return [file, typeof r === 'string' ? `pkgsniff can't read it as ${file.endsWith('.toml') ? 'TOML' : 'JSON'}, so it can't check what it starts` : r];
      } catch (e) {
        return [file, `pkgsniff could not check what it starts (${why(e)})`];
      }
    }),
  );
  const shown = (file: string) => (file.startsWith(cwd + path.sep) ? path.relative(cwd, file) : file);
  const launches = results.flatMap(([, r]) => (typeof r === 'string' ? [] : r));
  const failing = launches.filter((l) => l.problems.length > 0).length;
  const unread = results.filter(([, r]) => typeof r === 'string').length;
  const n = launches.length;
  const lines = [`pkgsniff mcp check: read ${files.length} agent config file${files.length === 1 ? '' : 's'}; ${n} MCP server${n === 1 ? '' : 's'}, hook command${n === 1 ? '' : 's'} or plugin${n === 1 ? '' : 's'} start${n === 1 ? 's' : ''} packages.`, ''];
  for (const [file, r] of results) {
    if (typeof r !== 'string' && r.length === 0) continue;
    lines.push(shown(file));
    if (typeof r === 'string') lines.push(`  ${red('BLOCK')}  ${r}`);
    else {
      for (const l of r) {
        const [first, ...rest] = l.problems;
        if (first === undefined) lines.push(`  ${green('PASS ')}  ${l.label}: ${l.specs.join(', ')}`);
        else lines.push(`  ${red('BLOCK')}  ${first}`, ...rest.map((p) => `         ${p}`));
      }
    }
    lines.push('');
  }
  if (failing + unread === 0) {
    lines.push(green('All clear.'));
  } else {
    lines.push(red(`Blocked: ${failing} fail${failing === 1 ? 's' : ''} the checks${unread ? `, and ${unread} config file${unread === 1 ? '' : 's'} could not be read` : ''}.`));
    lines.push(dim('Pin each package to the exact version pkgsniff checked, as shown, or remove the server. A server with no exact version runs whatever release is newest each time it starts.'));
  }
  io.out(lines.join('\n'));
  return failing + unread === 0 ? 0 : 1;
}
