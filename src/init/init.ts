import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { HookPlacement, InitTarget } from '../args.js';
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
}

export interface InitSettings {
  targets: InitTarget[];
  hook: HookPlacement;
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
  return changes;
}

export function applyInit(cwd: string, changes: FileChange[]): void {
  for (const c of changes) {
    if ((c.action !== 'create' && c.action !== 'update') || c.content === undefined) continue;
    const full = path.join(cwd, c.file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, encodeFor(full, c.content));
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
