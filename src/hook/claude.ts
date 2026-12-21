import type { CheckId } from '../types.js';
import { hookChecks } from './hook-config.js';
import { ASK_THE_USER } from './prefilter.js';
import { findRawInstalls, loosensPkgsniff, type RawInstall } from './raw-installs.js';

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
export function decideClaudeHook(stdin: string, checks?: ReadonlySet<CheckId>): HookOutcome {
  let event: unknown;
  try {
    // Some shells (PowerShell set to UTF-8) put a byte-order mark in front of piped text.
    event = JSON.parse(stdin.replace(/^\uFEFF/, ''));
  } catch {
    return { exitCode: 1, stderr: 'pkgsniff hook: expected a Claude Code hook event (JSON) on stdin.' };
  }
  const e = event as { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown } | null;
  const command = e?.tool_input?.command;
  if (typeof command !== 'string') return { exitCode: 0, stderr: '' };
  const loosens = loosensPkgsniff(command);
  if (loosens) return { exitCode: 2, stderr: `pkgsniff blocked this command: ${loosens}.\n\n${ASK_THE_USER}` };

  const on = checks ?? hookChecks(e?.cwd);
  const raw = findRawInstalls(command, {
    cwd: typeof e?.cwd === 'string' ? e.cwd : undefined,
    runTools: on.has('hook-run-tools'),
    updates: on.has('hook-updates'),
    shell: typeof e?.tool_name === 'string' && e.tool_name.toLowerCase() === 'powershell' ? 'powershell' : 'bash',
  });
  if (raw.length === 0) return { exitCode: 0, stderr: '' };
  return { exitCode: 2, stderr: blockedMessage(raw) };
}

const WHAT: Record<RawInstall['kind'], string> = {
  install: 'installs packages without checking them first',
  run: 'downloads and runs a package without checking it first',
  update: 'updates dependencies to versions nobody checked',
  source: "installs from a source pkgsniff can't check",
};

function blockedMessage(raw: RawInstall[]): string {
  const kinds = [...new Set(raw.map((r) => r.kind))];
  const lines = [`pkgsniff blocked this command: it ${kinds.map((k) => WHAT[k]).join(', and ')}.`, ''];
  for (const r of raw) {
    if (r.kind === 'source') lines.push(`Blocked:     ${r.segment}`, `Why:         ${r.why}.`, '');
    else lines.push(`Instead of:  ${r.segment}`, `Run:         ${r.suggestion}`, '');
  }
  if (kinds.includes('source')) {
    lines.push(
      'pkgsniff checks packages from the registry by name. A URL, a git repository or a list of packages it has not ' +
        'checked can hold anything, so installing from one is for the user to decide: ask them, and do not do it another way.',
    );
  }
  if (kinds.some((k) => k !== 'source')) {
    lines.push(
      'pkgsniff checks each package (exists, age, downloads, install scripts, lookalike names, known malware), then runs ' +
        'the same command with the exact versions it checked. If it blocks a package, do not install it another way ' +
        '(or run it with another tool): choose a well-known alternative or ask the user.',
    );
  }
  return lines.join('\n');
}
