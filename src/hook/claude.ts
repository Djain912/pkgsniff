import { findRawInstalls } from './raw-installs.js';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);

/**
 * Entry point for "pkgsniff hook claude": file edits go to the build-file check (loaded
 * only then: it may ask Maven Central), shell commands to decideClaudeHook.
 */
export async function runClaudeHook(stdin: string): Promise<HookOutcome> {
  let event: { tool_name?: unknown } | null = null;
  try {
    event = JSON.parse(stdin.replace(/^\uFEFF/, '')) as { tool_name?: unknown } | null;
  } catch {
    // decideClaudeHook reports it
  }
  if (typeof event?.tool_name === 'string' && EDIT_TOOLS.has(event.tool_name)) {
    const { decideEdit } = await import('./edits.js');
    return decideEdit(event);
  }
  return decideClaudeHook(stdin);
}

export interface HookOutcome {
  /** 0: let the command run. 2: block it; stderr is shown to Claude. 1: hook problem; Claude Code shows it and runs the command. */
  exitCode: 0 | 1 | 2;
  stderr: string;
}

/**
 * Decides a Claude Code PreToolUse event for the Bash and PowerShell tools: commands
 * that install packages without pkgsniff are blocked, with the pkgsniff command to
 * run instead. Everything else passes untouched.
 */
export function decideClaudeHook(stdin: string): HookOutcome {
  let event: unknown;
  try {
    // Some shells (PowerShell set to UTF-8) put a byte-order mark in front of piped text.
    event = JSON.parse(stdin.replace(/^\uFEFF/, ''));
  } catch {
    return { exitCode: 1, stderr: 'pkgsniff hook: expected a Claude Code hook event (JSON) on stdin.' };
  }
  const command = (event as { tool_input?: { command?: unknown } } | null)?.tool_input?.command;
  if (typeof command !== 'string') return { exitCode: 0, stderr: '' };

  const raw = findRawInstalls(command);
  if (raw.length === 0) return { exitCode: 0, stderr: '' };

  const lines = ['pkgsniff blocked this command: it installs packages without checking them first.', ''];
  for (const r of raw) {
    lines.push(`Instead of:  ${r.segment}`, `Run:         ${r.suggestion}`, '');
  }
  lines.push(
    'pkgsniff checks each package (exists, age, downloads, install scripts, lookalike names), then runs the same ' +
      'install with the exact versions it checked. If it blocks a package, do not install it another way: ' +
      'choose a well-known alternative or ask the user.',
  );
  return { exitCode: 2, stderr: lines.join('\n') };
}
