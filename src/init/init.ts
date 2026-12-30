import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { HookPlacement, InitAgent, InitTarget } from '../args.js';
import { RUNS_HOOK } from '../hook/agents.js';
import type { Client } from '../types.js';
import { CURSOR_FRONT_MATTER, HOOK_COMMAND, hookTools, MARK_END, MARK_START, markdownSection } from './templates.js';

export type ChangeAction = 'create' | 'update' | 'unchanged' | 'skip';

export interface FileChange {
  /** Relative to the project folder, with forward slashes. */
  file: string;
  action: ChangeAction;
  /** New file contents for create/update. */
  content?: string;
  note?: string;
  /** File mode for a script that has to be executable. */
  mode?: number;
}

export interface InitSettings {
  targets: InitTarget[];
  hook: HookPlacement;
  /** Agents besides Claude Code to add the hook to. */
  agents?: InitAgent[];
  /** Package managers the rules should name, e.g. ["pnpm", "uv"]. */
  clients: Client[];
  /** Watch file edits to package manifests too (the hook-manifest-edits check). Default true. */
  manifestEdits?: boolean;
}

/** Windows PowerShell 5.1's ">" writes UTF-16LE with a byte order mark; such files are kept in UTF-16LE. */
const isUtf16le = (buf: Buffer): boolean => buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;

function read(cwd: string, file: string): string | undefined {
  const full = path.join(cwd, file);
  if (!existsSync(full)) return undefined;
  const buf = readFileSync(full);
  return isUtf16le(buf) ? buf.subarray(2).toString('utf16le') : buf.toString('utf8');
}

/** The bytes to write: in UTF-16LE if the file already is, else UTF-8. */
function encodeFor(full: string, content: string): Buffer | string {
  if (existsSync(full) && isUtf16le(readFileSync(full))) {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')]);
  }
  return content;
}

function change(file: string, existing: string | undefined, content: string, note?: string): FileChange {
  if (existing === content) return { file, action: 'unchanged' };
  return { file, action: existing === undefined ? 'create' : 'update', content, note };
}

/**
 * Puts `section` into a file's text: replaces an earlier pkgsniff section, or appends
 * one after the existing content. Keeps the file's line endings. Undefined when a start
 * marker has no end marker of its own: where the old section stops is then unknown, and
 * replacing could delete the user's text.
 */
export function upsertSection(existing: string | undefined, section: string, newFilePrefix = ''): string | undefined {
  const eol = existing?.includes('\r\n') ? '\r\n' : '\n';
  const block = section.replace(/\r?\n/g, eol);
  if (existing === undefined || existing.trim() === '') {
    return `${newFilePrefix}${block}\n`.replace(/\r?\n/g, eol);
  }
  const start = existing.indexOf(MARK_START);
  if (start !== -1) {
    const end = existing.indexOf(MARK_END, start);
    const nextStart = existing.indexOf(MARK_START, start + MARK_START.length);
    if (end === -1 || (nextStart !== -1 && nextStart < end)) return undefined;
    return existing.slice(0, start) + block + existing.slice(end + MARK_END.length);
  }
  return `${existing.replace(/\s+$/, '')}${eol}${eol}${block}${eol}`;
}

interface HookResult {
  action: ChangeAction;
  content?: string;
  note?: string;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Does a hook matcher already cover every tool in `tools`? An empty or "*" matcher covers all. */
function covers(matcher: unknown, tools: string[]): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*' || matcher === '.*') return true;
  if (typeof matcher !== 'string') return false;
  const listed = matcher.split('|');
  return tools.every((t) => listed.includes(t));
}

/**
 * Adds the PreToolUse hook to a Claude Code settings file for `tools`, keeping everything
 * else in it. An pkgsniff hook that is already there gets any tools it is missing.
 */
export function mergeHook(existing: string | undefined, tools: string[] = hookTools([], false)): HookResult {
  const manual = 'add the hook by hand (see the README)';
  let settings: Json = {};
  if (existing !== undefined && existing.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return { action: 'skip', note: `not valid JSON, left alone; ${manual}` };
    }
    if (!isObject(parsed)) return { action: 'skip', note: `unexpected contents, left alone; ${manual}` };
    settings = parsed;
  }

  const hooks = settings.hooks ?? {};
  if (!isObject(hooks)) return { action: 'skip', note: `"hooks" has an unexpected shape, left alone; ${manual}` };
  const pre = hooks.PreToolUse ?? [];
  if (!Array.isArray(pre)) return { action: 'skip', note: `"hooks.PreToolUse" is not a list, left alone; ${manual}` };

  const ours = pre.filter(
    (entry): entry is Json =>
      isObject(entry) &&
      Array.isArray(entry.hooks) &&
      entry.hooks.some((h) => isObject(h) && typeof h.command === 'string' && h.command.includes(HOOK_COMMAND)),
  );
  if (ours.some((entry) => covers(entry.matcher, tools))) return { action: 'unchanged' };
  const entry = ours[0];
  if (entry && typeof entry.matcher === 'string') {
    const listed = entry.matcher.split('|');
    entry.matcher = [...listed, ...tools.filter((t) => !listed.includes(t))].join('|');
  } else {
    pre.push({ matcher: tools.join('|'), hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 30 }] });
  }
  hooks.PreToolUse = pre;
  settings.hooks = hooks;
  const indent = existing?.match(/\n([ \t]+)"/)?.[1] ?? 2;
  const eol = existing?.includes('\r\n') ? '\r\n' : '\n';
  return {
    action: existing === undefined ? 'create' : 'update',
    content: `${JSON.stringify(settings, null, indent)}\n`.replace(/\n/g, eol),
  };
}

/**
 * Where each agent's hook goes. Under `root` in the JSON file, each event's list gets `entry`.
 * The formats are in hook/agents.ts, which reads what the agents send.
 */
interface AgentHookFile {
  file: string;
  root: string[];
  events: Record<string, Json>;
  /** Keys a new file needs (a format version). */
  top?: Json;
  note: string;
}

const run = (agent: InitAgent) => `pkgsniff hook ${agent}`;
// On Windows a bare "pkgsniff" in PowerShell is npm's pkgsniff.ps1, which PowerShell's default policy refuses to run.
const runCmd = (agent: InitAgent) => `pkgsniff.cmd hook ${agent}`;
const AGENT_HOOKS: Record<Exclude<InitAgent, keyof typeof HOOK_SCRIPTS>, AgentHookFile> = {
  codex: {
    file: '.codex/hooks.json',
    root: ['hooks'],
    events: { PreToolUse: { matcher: 'Bash|apply_patch', hooks: [{ type: 'command', command: run('codex'), commandWindows: runCmd('codex'), timeout: 30 }] } },
    note: "Codex skips a new hook until you trust it: run /hooks in Codex",
  },
  copilot: {
    file: '.github/hooks/pkgsniff.json',
    root: ['hooks'],
    top: { version: 1 },
    events: {
      preToolUse: {
        type: 'command',
        matcher: 'bash|powershell|create|edit|str_replace_editor|apply_patch',
        bash: run('copilot'),
        powershell: runCmd('copilot'),
        timeoutSec: 30,
      },
    },
    note: 'Copilot CLI and cloud agent; without pkgsniff installed every command is blocked (install it in copilot-setup-steps.yml)',
  },
  cursor: {
    file: '.cursor/hooks.json',
    root: ['hooks'],
    top: { version: 1 },
    // Cursor lets a command run when its hook fails; failClosed blocks it instead.
    events: { beforeShellExecution: { command: run('cursor'), timeout: 30, failClosed: true } },
    note: 'without pkgsniff installed every command is blocked',
  },
  gemini: {
    file: '.gemini/settings.json',
    root: ['hooks'],
    events: { BeforeTool: { matcher: '^(run_shell_command|write_file|replace)$', hooks: [{ name: 'pkgsniff', type: 'command', command: run('gemini'), timeout: 30_000 }] } },
    note: 'runs in folders you trust in Gemini CLI',
  },
  devin: {
    file: '.devin/hooks.v1.json',
    root: [],
    events: { PreToolUse: { matcher: '^(exec|write|edit|apply_patch)$', hooks: [{ type: 'command', command: run('devin'), timeout: 30, fail_closed: true }] } },
    note: 'Devin (Desktop and CLI); without pkgsniff installed every command is blocked',
  },
  windsurf: {
    file: '.windsurf/hooks.json',
    root: ['hooks'],
    events: {
      // PowerShell turns the exit code 2 that blocks into 1 unless it is passed on.
      pre_run_command: { command: run('windsurf'), powershell: `${runCmd('windsurf')}; exit $LASTEXITCODE`, show_output: true },
      pre_write_code: { command: run('windsurf'), powershell: `${runCmd('windsurf')}; exit $LASTEXITCODE`, show_output: true },
    },
    note: 'Windsurf before Devin Desktop, and its JetBrains plugin (Devin reads .devin/: --agent devin)',
  },
};

/**
 * Agents whose hook is a file of its own rather than an entry in a settings file. Cline runs a script
 * named after the event: PreToolUse on macOS and Linux, PreToolUse.ps1 on Windows. OpenCode runs
 * plugins, so its plugin hands each shell command and edit to "pkgsniff hook opencode".
 */
const HOOK_SCRIPTS: Record<'cline' | 'opencode', Array<{ file: string; content: string; mode?: number }>> = {
  cline: [
  { file: '.clinerules/hooks/PreToolUse', content: '#!/usr/bin/env bash\n# pkgsniff checks each tool call before Cline runs it.\nexec pkgsniff hook cline\n', mode: 0o755 },
  {
    file: '.clinerules/hooks/PreToolUse.ps1',
    content:
      '# pkgsniff checks each tool call before Cline runs it.\n' +
      '$OutputEncoding = New-Object System.Text.UTF8Encoding $false\n' +
      '[Console]::OutputEncoding = $OutputEncoding\n' +
      '[Console]::In.ReadToEnd() | pkgsniff hook cline\n',
  },
  ],
  opencode: [{ file: '.opencode/plugins/pkgsniff.js', content: `// pkgsniff hook opencode: pkgsniff checks each shell command and file edit before OpenCode runs it.
// Written by "pkgsniff init --agent opencode". OpenCode runs plugins, not hook commands.
import { spawn } from 'node:child_process';

const TOOLS = new Set(['shell', 'bash', 'edit', 'write', 'patch', 'apply_patch']);

function check(event) {
  return new Promise((resolve, reject) => {
    // A shell finds npm's pkgsniff.cmd on Windows. The command is fixed; the event goes over stdin.
    const child = spawn('pkgsniff hook opencode', { shell: true, windowsHide: true });
    const fail = (why) => reject(new Error(\`pkgsniff could not check this (\${why}), so it is blocked. Is pkgsniff installed? npm install -g pkgsniff\`));
    const timer = setTimeout(() => (child.kill(), fail('it took over a minute')), 60_000);
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.stdout.resume();
    child.stdin.on('error', () => {});
    child.on('error', (e) => (clearTimeout(timer), fail(e.message)));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else if (code === 2) reject(new Error(stderr.trim() || 'Blocked by pkgsniff.'));
      else fail(\`exit code \${code}\`);
    });
    child.stdin.end(JSON.stringify(event));
  });
}

export default {
  id: 'pkgsniff',
  // OpenCode 2
  async setup(ctx) {
    await ctx.tool.hook('execute.before', async (e) => {
      if (TOOLS.has(e.tool)) await check({ tool: e.tool, input: e.input ?? {}, cwd: ctx.location?.directory });
    });
  },
  // OpenCode 1
  async server(ctx) {
    return {
      'tool.execute.before': async (input, output) => {
        if (TOOLS.has(input.tool)) await check({ tool: input.tool, input: output.args ?? {}, cwd: ctx?.directory });
      },
    };
  },
};
` }],
};

/** Adds an agent's pkgsniff hook to its JSON hook file, keeping everything else; a list that already runs pkgsniff is left as it is. */
export function mergeAgentHook(existing: string | undefined, spec: AgentHookFile): HookResult {
  const manual = 'add the hook by hand (see docs/agents.md)';
  let doc: Json = {};
  if (existing !== undefined && existing.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing.replace(/^\uFEFF/, ''));
    } catch {
      const comments = /^\s*\/\/|\/\*/m.test(existing);
      return { action: 'skip', note: `${comments ? "has comments, which init can't keep" : 'not valid JSON'}, left alone; ${manual}` };
    }
    if (!isObject(parsed)) return { action: 'skip', note: `unexpected contents, left alone; ${manual}` };
    doc = parsed;
  } else {
    doc = { ...spec.top };
  }
  let parent = doc;
  for (const key of spec.root) {
    const next = parent[key] ?? {};
    if (!isObject(next)) return { action: 'skip', note: `"${key}" has an unexpected shape, left alone; ${manual}` };
    parent = parent[key] = next;
  }
  let changed = existing === undefined;
  // Cursor and Copilot reject a hook file without its version.
  for (const [key, value] of Object.entries(spec.top ?? {})) {
    if (!(key in doc)) {
      doc[key] = value;
      changed = true;
    }
  }
  for (const [event, entry] of Object.entries(spec.events)) {
    const list = parent[event] ?? [];
    if (!Array.isArray(list)) return { action: 'skip', note: `"${event}" is not a list, left alone; ${manual}` };
    if (!list.some((e) => RUNS_HOOK.test(JSON.stringify(e)))) {
      list.push(entry);
      changed = true;
    }
    parent[event] = list;
  }
  if (!changed) return { action: 'unchanged' };
  const indent = existing?.match(/\n([ \t]+)"/)?.[1] ?? 2;
  const eol = existing?.includes('\r\n') ? '\r\n' : '\n';
  return { action: existing === undefined ? 'create' : 'update', content: `${JSON.stringify(doc, null, indent)}\n`.replace(/\n/g, eol) };
}

/** Works out every file change without writing anything. */
export function planInit(cwd: string, settings: InitSettings): FileChange[] {
  const changes: FileChange[] = [];
  const section = markdownSection(settings.clients);

  const markdown = (file: string, prefix?: string): FileChange => {
    const existing = read(cwd, file);
    const content = upsertSection(existing, section, prefix);
    if (content === undefined) {
      return { file, action: 'skip', note: `has ${MARK_START} without its ${MARK_END}; left alone, fix the markers and run init again` };
    }
    return change(file, existing, content);
  };
  if (settings.targets.includes('claude')) changes.push(markdown('CLAUDE.md'));
  if (settings.targets.includes('agents')) changes.push(markdown('AGENTS.md'));
  if (settings.targets.includes('cursor')) changes.push(markdown('.cursor/rules/pkgsniff.mdc', CURSOR_FRONT_MATTER));
  if (settings.hook !== 'none') {
    const file = settings.hook === 'local' ? '.claude/settings.local.json' : '.claude/settings.json';
    const existing = read(cwd, file);
    const result = mergeHook(existing, hookTools(settings.clients, settings.manifestEdits ?? true));
    const note =
      result.note ??
      (settings.hook === 'local' ? 'hook for you only; keep this file out of git' : 'hook blocks installs that skip pkgsniff');
    changes.push({ file, action: result.action, content: result.content, note });
  }
  for (const agent of settings.agents ?? []) {
    if (agent === 'cline' || agent === 'opencode') {
      for (const script of HOOK_SCRIPTS[agent]) {
        const existing = read(cwd, script.file);
        const mode = script.mode ? { mode: script.mode } : {};
        if (existing?.includes(run(agent))) {
          // Written on Windows, where there is no executable bit: Cline on macOS and Linux skips it.
          const runnable = !script.mode || process.platform === 'win32' || (statSync(path.join(cwd, script.file)).mode & 0o111) !== 0;
          changes.push(runnable ? { file: script.file, action: 'unchanged' } : { file: script.file, action: 'update', content: existing, note: 'made executable', ...mode });
        } else if (existing === undefined) {
          const windows = script.mode && process.platform === 'win32' ? `; commit it as executable: git add --chmod=+x ${script.file}` : '';
          changes.push({ file: script.file, action: 'create', content: script.content, note: `${agent === 'cline' ? 'Cline' : 'OpenCode'} hook${windows}`, ...mode });
        } else changes.push({ file: script.file, action: 'skip', note: `has its own hook, left alone; add "${run(agent)}" to it by hand` });
      }
      continue;
    }
    const spec = AGENT_HOOKS[agent];
    const result = mergeAgentHook(read(cwd, spec.file), spec);
    changes.push({ file: spec.file, action: result.action, content: result.content, note: result.note ?? spec.note });
  }
  return changes.map((c) => {
    const blocker = c.action === 'create' || c.action === 'update' ? fileInTheWay(cwd, c.file) : undefined;
    if (blocker === undefined) return c;
    const hint = blocker === '.clinerules' ? ' (Cline reads rules from a .clinerules folder too: move them to .clinerules/rules.md)' : '';
    return { file: c.file, action: 'skip', note: `${blocker} is a file, not a folder, so this can't be written${hint}` };
  });
}

/** The folder on the way to `file` that is a file instead, if one is. */
function fileInTheWay(cwd: string, file: string): string | undefined {
  const dirs = file.split('/').slice(0, -1);
  for (let i = 1; i <= dirs.length; i++) {
    const dir = dirs.slice(0, i).join('/');
    try {
      if (!statSync(path.join(cwd, dir)).isDirectory()) return dir;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function applyInit(cwd: string, changes: FileChange[]): void {
  for (const c of changes) {
    if ((c.action !== 'create' && c.action !== 'update') || c.content === undefined) continue;
    const full = path.join(cwd, c.file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, encodeFor(full, c.content));
    if (c.mode !== undefined) chmodSync(full, c.mode);
  }
}

/** Whether `command` can be found on PATH. */
export function onPath(command: string): boolean {
  const exts = process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    for (const ext of exts) {
      if (existsSync(path.join(dir, command + ext.toLowerCase())) || existsSync(path.join(dir, command + ext))) {
        return true;
      }
    }
  }
  return false;
}
