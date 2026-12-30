// Hooks for coding agents other than Claude Code. Each agent's pre-tool event is read as the
// Claude Code events it amounts to, so the same code decides for all of them (hook/prefilter.ts,
// claude.ts, edits.ts), and the answer is written back the way that agent reads it.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { HookOutcome } from './claude.js';
import { hookRoute } from './prefilter.js';

/** The agents "pkgsniff hook <agent>" answers. windsurf is devin's older name (Devin Desktop was Windsurf). */
export const HOOK_AGENTS = ['claude', 'codex', 'copilot', 'cursor', 'gemini', 'devin', 'windsurf', 'cline', 'opencode'] as const;
export type HookAgent = (typeof HOOK_AGENTS)[number];
export const isHookAgent = (name: string): name is HookAgent => (HOOK_AGENTS as readonly string[]).includes(name);

/** A command that runs the pkgsniff hook: "pkgsniff hook", "pkgsniff.cmd hook", '"C:\...\pkgsniff.cmd" hook', ".../pkgsniff/dist/cli.js hook". */
export const RUNS_HOOK = /pkgsniff[\w.\\/-]*["']?\s+hook\b/i;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  } catch {
    return undefined;
  }
};

/** A Claude Code PreToolUse event, as hookRoute and the deciders read it. */
export interface ClaudeEvent {
  tool_name: string;
  tool_input: Json;
  cwd?: string;
}
/** What the reader blocks itself: a command or file change it can see but not read. */
export interface ReadBlock {
  block: string;
}
type Read = ClaudeEvent | ReadBlock;

/** These agents run commands in PowerShell on Windows. Only the quoting of the suggested command depends on it. */
const SHELL = process.platform === 'win32' ? 'PowerShell' : 'Bash';
const shell = (command: unknown, cwd: unknown): ClaudeEvent[] =>
  typeof command === 'string' ? [{ tool_name: SHELL, tool_input: { command }, cwd: str(cwd) }] : [];
const within = (base: string | undefined, dir: unknown): string | undefined => (base && str(dir) ? path.resolve(base, dir as string) : base);
/** One argv word as the shell would need it (as raw-installs.ts shellWord), so "bash -c 'npm i x'" stays one word. */
const word = (w: string): string =>
  /^[\w@./:^~=,+-]+$/.test(w) ? w : SHELL === 'PowerShell' ? `'${w.replace(/'/g, "''")}'` : `'${w.replace(/'/g, "'\\''")}'`;
const write = (file_path: string, content: string, cwd: string | undefined): ClaudeEvent => ({ tool_name: 'Write', tool_input: { file_path, content }, cwd });
/** True for a file the hook guards: manifests, build files, package-manager and agent settings. */
const guarded = (file_path: string): boolean => hookRoute(JSON.stringify(write(file_path, '', undefined))) === 'edit';
const unmatched = (file_path: string): ReadBlock => ({
  block:
    `pkgsniff blocked this change to ${path.basename(file_path)}: its lines don't match the file, so pkgsniff can't tell what it changes. ` +
    'Read the file again and send the change with its current lines.',
});

/** The file with `insert` put in as line `index` (0-based), as a Write of the whole file. */
function inserted(file_path: string, insert: unknown, index: number, cwd: string | undefined): ClaudeEvent {
  const lines = (readText(file_path) ?? '').split('\n');
  lines.splice(Math.max(0, Math.min(index, lines.length)), 0, String(insert ?? ''));
  return write(file_path, lines.join('\n'), cwd);
}

// --- Patches: the format of Codex's apply_patch, also used by Copilot, Cline and OpenCode ----------

/** One "@@" section of an Update: lines to find (context and -) and what replaces them (context and +). */
interface Chunk {
  context?: string;
  old: string[];
  new: string[];
  eof: boolean;
}

/** Ways two lines count as the same, loosest last, as Codex matches them (exact, then trimmed, then with plain punctuation). */
const SAME: Array<(s: string) => string> = [
  (s) => s,
  (s) => s.trimEnd(),
  (s) => s.trim(),
  (s) =>
    s
      .trim()
      .normalize('NFKC')
      .replace(/[\u2010-\u2015\u2212]/g, '-')
      .replace(/[\u2018-\u201B]/g, "'")
      .replace(/[\u201C-\u201F]/g, '"')
      .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' '),
];

/** Where `want` starts in `lines` at or after `from` (only at the end for an end-of-file chunk); -1 if nowhere. */
function seek(lines: string[], want: string[], from: number, eof: boolean): number {
  const last = lines.length - want.length;
  for (const same of SAME) {
    for (let i = eof ? last : from; i >= 0 && i <= last; i++) if (want.every((w, j) => same(lines[i + j]!) === same(w))) return i;
  }
  return -1;
}

/** `text` with the chunks applied in order, as Codex applies them; undefined when one doesn't match. */
function applyChunks(text: string, chunks: Chunk[]): string | undefined {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const edits: Array<[number, number, string[]]> = [];
  let at = 0;
  for (const c of chunks) {
    if (c.context !== undefined) {
      const i = seek(lines, [c.context], at, false);
      if (i === -1) return undefined;
      at = i + 1;
    }
    // Lines with nothing to find go at the end of the file.
    if (c.old.length === 0) {
      edits.push([lines.length, 0, c.new]);
      continue;
    }
    let { old, new: add } = c;
    let i = seek(lines, old, at, c.eof);
    if (i === -1 && old.at(-1) === '') {
      old = old.slice(0, -1);
      if (add.at(-1) === '') add = add.slice(0, -1);
      i = seek(lines, old, at, c.eof);
    }
    if (i === -1) return undefined;
    edits.push([i, old.length, add]);
    at = i + old.length;
  }
  for (const [i, n, add] of edits.sort((a, b) => b[0] - a[0])) lines.splice(i, n, ...add);
  return `${lines.join('\n')}\n`;
}

/** The chunks of an Update section's lines. A line with no +, - or space prefix counts as context. */
function chunksOf(lines: string[]): Chunk[] {
  const chunks: Chunk[] = [];
  let chunk: Chunk | undefined;
  for (const line of lines) {
    if (line.trimEnd() === '*** End of File') {
      if (chunk) chunk.eof = true;
      continue;
    }
    const at = /^@@(?: (.*))?$/.exec(line.trimEnd());
    if (at || !chunk) chunks.push((chunk = { context: at?.[1] || undefined, old: [], new: [], eof: false }));
    if (at) continue;
    if (line.startsWith('+')) chunk.new.push(line.slice(1));
    else if (line.startsWith('-')) chunk.old.push(line.slice(1));
    else {
      const text = line.startsWith(' ') ? line.slice(1) : line;
      chunk.old.push(text);
      chunk.new.push(text);
    }
  }
  return chunks;
}

/**
 * The files a patch writes, each as a Write of its whole new content: added files, updated files
 * (to the "Move to" name, with an empty Write for the old one), and deleted files as empty. A
 * file the hook guards that the patch can't be matched against is blocked rather than guessed.
 * Headers are read as Codex reads them: trimmed, except inside an Update, where only the end is.
 */
export function patchEdits(patch: string, cwd: string | undefined, read: (file: string) => string | undefined = readText): Read[] {
  const files: Array<{ path: string; kind: string; moveTo?: string; lines: string[] }> = [];
  let file: (typeof files)[number] | undefined;
  for (const raw of patch.split(/\r?\n/)) {
    const line = file?.kind === 'Update' ? raw.trimEnd() : raw.trim();
    const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(line);
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (header) files.push((file = { path: header[2]!.trim(), kind: header[1]!, lines: [] }));
    else if (/^\*\*\* (?:Begin|End) Patch$/.test(line)) file = undefined;
    else if (move && file?.kind === 'Update' && file.lines.length === 0) file.moveTo = move[1]!.trim();
    else file?.lines.push(raw);
  }
  const base = cwd ?? process.cwd();
  const out: Read[] = [];
  for (const f of files) {
    const file_path = path.resolve(base, f.path);
    if (f.kind === 'Add') out.push(write(file_path, `${f.lines.filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n')}\n`, cwd));
    else if (f.kind === 'Delete') out.push(write(file_path, '', cwd));
    else {
      const target = f.moveTo === undefined ? file_path : path.resolve(base, f.moveTo);
      const after = applyChunks(read(file_path) ?? '', chunksOf(f.lines));
      if (after === undefined) {
        if (guarded(file_path) || guarded(target)) out.push(unmatched(file_path));
        continue;
      }
      if (target !== file_path) out.push(write(file_path, '', cwd));
      out.push(write(target, after, cwd));
    }
  }
  return out;
}

/** Cline 3's replace_in_file: SEARCH/REPLACE blocks ("------- SEARCH", "=======", "+++++++ REPLACE", or <<<<<<< and >>>>>>>). */
function replaceInFile(file_path: string, diff: string, cwd: string | undefined): Read[] {
  const chunks: Chunk[] = [];
  let side: 'old' | 'new' | undefined;
  for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
    const marker = line.trim();
    if (/^[-<]{3,} ?SEARCH>?$/.test(marker)) {
      chunks.push({ old: [], new: [], eof: false });
      side = 'old';
    } else if (side === 'old' && /^={3,}$/.test(marker)) side = 'new';
    else if (side === 'new' && /^[+>]{3,} ?REPLACE<?$/.test(marker)) side = undefined;
    else if (side) chunks.at(-1)![side].push(line);
  }
  const after = chunks.length > 0 ? applyChunks(readText(file_path) ?? '', chunks) : undefined;
  if (after !== undefined) return [write(file_path, after, cwd)];
  return guarded(file_path) ? [unmatched(file_path)] : [];
}

// --- Each agent's event -----------------------------------------------------------------------------

/** Reads one agent's event; [] when it is nothing the hook looks at. */
const READ: Record<Exclude<HookAgent, 'claude' | 'windsurf'>, (event: Json) => Read[]> = {
  // Claude Code's own format, with "Bash" for every shell command and apply_patch for edits.
  codex(e) {
    const input = isObject(e.tool_input) ? e.tool_input : {};
    if (e.tool_name === 'apply_patch') return typeof input.command === 'string' ? patchEdits(input.command, str(e.cwd)) : [];
    return shell(input.command, e.cwd);
  },
  // preToolUse: { toolName, toolArgs, cwd }, toolArgs usually as a JSON string. bash and powershell for
  // commands; create, edit, str_replace_editor and apply_patch (the patch itself, not JSON) for files.
  copilot(e) {
    const cwd = str(e.cwd);
    let args: unknown = e.toolArgs;
    if (typeof args === 'string' && e.toolName !== 'apply_patch') {
      try {
        args = JSON.parse(args);
      } catch {
        // The call can't be read, so pkgsniff can't know what it runs or changes: fail closed.
        return [{ block: `pkgsniff can't read this Copilot tool call (${String(e.toolName ?? 'unknown tool')}), so it is blocked. Send it again with valid JSON in toolArgs.` }];
      }
    }
    if (e.toolName === 'apply_patch') return typeof args === 'string' ? patchEdits(args, cwd) : [];
    if (!isObject(args)) return [];
    if (e.toolName === 'bash' || e.toolName === 'powershell') {
      return [{ tool_name: e.toolName === 'bash' ? 'Bash' : 'PowerShell', tool_input: { command: args.command }, cwd }];
    }
    const file_path = str(args.path) && path.resolve(cwd ?? process.cwd(), args.path as string);
    const op = e.toolName === 'str_replace_editor' ? args.command : e.toolName;
    if (op === 'create') return [{ tool_name: 'Write', tool_input: { file_path, content: args.file_text }, cwd }];
    if (op === 'edit' || op === 'str_replace') return [{ tool_name: 'Edit', tool_input: { file_path, old_string: args.old_str, new_string: args.new_str }, cwd }];
    // insert puts new_str after line insert_line (0: at the top).
    if (op === 'insert' && file_path) return [inserted(file_path, args.new_str, Number(args.insert_line) || 0, cwd)];
    return [];
  },
  // beforeShellExecution: { command, cwd }. preToolUse for the Shell tool too, should someone hook that instead.
  cursor(e) {
    if (e.hook_event_name === 'preToolUse') {
      const input = isObject(e.tool_input) ? e.tool_input : {};
      return e.tool_name === 'Shell' ? shell(input.command, input.working_directory ?? e.cwd) : [];
    }
    return shell(e.command, e.cwd ?? (Array.isArray(e.workspace_roots) ? e.workspace_roots[0] : undefined));
  },
  // BeforeTool: run_shell_command (in dir_path, relative to cwd), write_file and replace.
  gemini(e) {
    const input = isObject(e.tool_input) ? e.tool_input : {};
    const cwd = str(e.cwd);
    const file_path = str(input.file_path) && path.resolve(cwd ?? process.cwd(), input.file_path as string);
    if (e.tool_name === 'run_shell_command') return shell(input.command, within(cwd, input.dir_path));
    if (e.tool_name === 'write_file') return [{ tool_name: 'Write', tool_input: { file_path, content: input.content }, cwd }];
    if (e.tool_name === 'replace') {
      return [{ tool_name: 'Edit', tool_input: { file_path, old_string: input.old_string, new_string: input.new_string, replace_all: input.allow_multiple === true }, cwd }];
    }
    return [];
  },
  // Devin Local: PreToolUse for exec, edit, write and apply_patch. Older Windsurf (Cascade) hooks:
  // pre_run_command and pre_write_code, which Devin still sends for hooks in Windsurf's format.
  devin(e) {
    const info = isObject(e.tool_info) ? e.tool_info : {};
    if (e.agent_action_name === 'pre_run_command') return shell(info.command_line, info.cwd);
    if (e.agent_action_name === 'pre_write_code') {
      const edits = Array.isArray(info.edits) ? info.edits.filter(isObject) : [];
      // A new file comes as one edit from nothing.
      const created = edits.length === 1 && edits[0]!.old_string === '';
      return [created
        ? { tool_name: 'Write', tool_input: { file_path: info.file_path, content: edits[0]!.new_string } }
        : { tool_name: 'MultiEdit', tool_input: { file_path: info.file_path, edits } }];
    }
    const input = isObject(e.tool_input) ? e.tool_input : {};
    // No cwd in Devin's event: Devin runs the hook in the session's folder.
    const cwd = process.cwd();
    const file_path = str(input.file_path) && path.resolve(cwd, input.file_path as string);
    if (e.tool_name === 'edit') return [{ tool_name: 'Edit', tool_input: { file_path, old_string: input.old_string, new_string: input.new_string }, cwd }];
    if (e.tool_name === 'write') return [{ tool_name: 'Write', tool_input: { file_path, content: input.content }, cwd }];
    if (e.tool_name === 'apply_patch') {
      // Devin doesn't document the field the patch is in: any string that is one.
      const patch = Object.values(input).find((v): v is string => typeof v === 'string' && v.includes('*** Begin Patch'));
      return patch !== undefined
        ? patchEdits(patch, cwd)
        : [{ block: "pkgsniff can't read this apply_patch call, so it is blocked. Make the change with the edit or write tool." }];
    }
    return shell(input.command, within(cwd, input.workdir));
  },
  // Every tool call, with no cwd (the hook runs in the workspace). The CLI sends tool_call.input as
  // sent; the extension preToolUse.parameters with each value as a string.
  cline(e) {
    const cwd = Array.isArray(e.workspaceRoots) ? str(e.workspaceRoots[0]) : undefined;
    const call = isObject(e.tool_call) ? { name: e.tool_call.name, input: e.tool_call.input } : undefined;
    const pre = isObject(e.preToolUse) ? { name: e.preToolUse.toolName, input: e.preToolUse.parameters } : undefined;
    const { name, input } = call ?? pre ?? {};
    const value = (v: unknown): unknown => {
      if (call || typeof v !== 'string') return v;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    };
    const args = isObject(input) ? input : {};
    if (name === 'run_commands' || name === 'execute_command') {
      // A command, a list of them, or { command, args } (an argv run without a shell), in several shapes.
      const argv = args.args !== undefined ? { command: args.command, args: value(args.args) } : undefined;
      const raw = Array.isArray(input) || typeof input === 'string' ? input : (argv ?? value(args.commands ?? args.command ?? args.cmd));
      const list = (Array.isArray(raw) ? raw : [raw]).map((c) =>
        isObject(c) ? [c.command, ...(Array.isArray(c.args) ? c.args : [])].filter((w): w is string => typeof w === 'string').map(word).join(' ') : c,
      );
      const events = list.flatMap((c) => shell(c, cwd));
      return events.length > 0 ? events : [{ block: "pkgsniff can't read this command, so it is blocked. Send it again as a plain command." }];
    }
    const file_path = str(args.path) && path.resolve(cwd ?? process.cwd(), args.path as string);
    if (name === 'apply_patch') {
      const patch = typeof input === 'string' ? input : args.input;
      return typeof patch === 'string' ? patchEdits(patch, cwd) : [];
    }
    if (name === 'write_to_file') return [{ tool_name: 'Write', tool_input: { file_path, content: args.content }, cwd }];
    if (name === 'replace_in_file' && file_path && typeof args.diff === 'string') return replaceInFile(file_path, args.diff, cwd);
    if (name === 'editor' && file_path) {
      // insert_line puts new_text before that line (1-based).
      const line = value(args.insert_line);
      if (line !== undefined && line !== null && line !== '') return [inserted(file_path, args.new_text, Number(line) - 1, cwd)];
      return typeof args.old_text === 'string'
        ? [{ tool_name: 'Edit', tool_input: { file_path, old_string: args.old_text, new_string: args.new_text }, cwd }]
        : [{ tool_name: 'Write', tool_input: { file_path, content: args.new_text }, cwd }];
    }
    return [];
  },
  // What pkgsniff's OpenCode plugin sends (init: .opencode/plugins/pkgsniff.js): { tool, input, cwd }.
  // OpenCode 2 names the shell tool "shell" and the file "path"; OpenCode 1 "bash" and "filePath".
  opencode(e) {
    const input = isObject(e.input) ? e.input : {};
    const cwd = str(e.cwd) ?? process.cwd();
    const target = str(input.path) ?? str(input.filePath);
    const file_path = target && path.resolve(cwd, target);
    if (e.tool === 'shell' || e.tool === 'bash') return shell(input.command, within(cwd, input.workdir));
    if (e.tool === 'edit') {
      return [{ tool_name: 'Edit', tool_input: { file_path, old_string: input.oldString, new_string: input.newString, replace_all: input.replaceAll === true }, cwd }];
    }
    if (e.tool === 'write') return [{ tool_name: 'Write', tool_input: { file_path, content: input.content }, cwd }];
    if (e.tool === 'patch' || e.tool === 'apply_patch') return typeof input.patchText === 'string' ? patchEdits(input.patchText, cwd) : [];
    return [];
  },
};

/**
 * What to decide for one of `agent`'s hook events: Claude Code events as JSON, or a block the
 * reader made itself. Input that isn't a JSON object is passed on as it is: the Claude Code hook
 * blocks what it can't read when it might install something.
 */
export function claudeEvents(agent: HookAgent, input: string): Array<string | ReadBlock> {
  if (agent === 'claude') return [input];
  let event: unknown;
  try {
    event = JSON.parse(input.replace(/^\uFEFF/, ''));
  } catch {
    return [input];
  }
  if (!isObject(event)) return [input];
  return READ[agent === 'windsurf' ? 'devin' : agent](event).map((e) => ('block' in e ? e : JSON.stringify(e)));
}

export interface HookReply {
  exitCode: 0 | 2;
  stdout?: string;
  stderr?: string;
}

/** JSON in plain ASCII: some agents read hook output through PowerShell on Windows. */
const json = (value: unknown): string =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const firstLine = (text: string): string => text.split('\n', 1)[0]!;

/** How each agent is told to block (with the reason the model reads) or to go ahead. */
const WRITE: Record<Exclude<HookAgent, 'windsurf'>, (outcome: HookOutcome) => HookReply> = {
  claude: (o) => ({ exitCode: o.exitCode, stderr: o.stderr }),
  // Any other key, or an empty reason, and Codex runs the command after all.
  codex: (o) =>
    o.exitCode === 2
      ? { exitCode: 0, stdout: json({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: o.stderr } }) }
      : { exitCode: 0 },
  // Copilot reads the reason from stdout, not stderr; {"permissionDecision": "allow"} would skip the user's prompt.
  copilot: (o) => (o.exitCode === 2 ? { exitCode: 0, stdout: json({ permissionDecision: 'deny', permissionDecisionReason: o.stderr }) } : { exitCode: 0 }),
  // Cursor blocks on no output or output it can't read, so it always gets an answer.
  cursor: (o) => ({
    exitCode: 0,
    stdout: json(o.exitCode === 2 ? { permission: 'deny', user_message: firstLine(o.stderr), agent_message: o.stderr } : { permission: 'allow' }),
  }),
  gemini: (o) => (o.exitCode === 2 ? { exitCode: 0, stdout: json({ decision: 'deny', reason: o.stderr }) } : { exitCode: 0 }),
  devin: (o) => ({ exitCode: o.exitCode, stderr: o.stderr }),
  // A cancel stops Cline's task and shows the reason to the user, not to the model.
  cline: (o) => ({ exitCode: 0, stdout: json(o.exitCode === 2 ? { cancel: true, errorMessage: o.stderr } : { cancel: false }) }),
  // The plugin throws the reason on exit 2, and OpenCode hands it to the model as the tool's error.
  opencode: (o) => ({ exitCode: o.exitCode, stderr: o.stderr }),
};

export const hookReply = (agent: HookAgent, outcome: HookOutcome): HookReply => WRITE[agent === 'windsurf' ? 'devin' : agent](outcome);
