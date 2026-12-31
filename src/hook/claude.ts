import type { CheckId } from '../types.js';
import { hookChecks } from './hook-config.js';
import { ASK_THE_USER, mentionsExtension } from './prefilter.js';
import { findRawInstalls, loosensPkgsniff, writesManifest, writesMcpConfig, type RawInstall } from './raw-installs.js';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);

/**
 * Entry point for "pkgsniff hook claude": file edits go to the build-file check (loaded
 * only then: it may ask Maven Central), shell commands to decideClaudeHook.
 */
export async function runClaudeHook(stdin: string): Promise<HookOutcome> {
  type Event = { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown } | null;
  let event: Event = null;
  try {
    event = JSON.parse(stdin.replace(/^\uFEFF/, '')) as Event;
  } catch {
    // decideClaudeHook reports it
  }
  if (typeof event?.tool_name === 'string' && EDIT_TOOLS.has(event.tool_name)) {
    const { decideEdit } = await import('./edits.js');
    return decideEdit(event as Parameters<typeof decideEdit>[0]);
  }
  const outcome = decideClaudeHook(stdin);
  const command = event?.tool_input?.command;
  if (outcome.exitCode === 2 || typeof command !== 'string' || !mentionsExtension(command)) return outcome;
  // MCP servers and plugins it adds, and repositories it fetches: these ask the registries and GitHub.
  const { decideExtensionsCommand } = await import('./extensions.js');
  return decideExtensionsCommand(command, typeof event?.cwd === 'string' ? event.cwd : process.cwd());
}

export interface HookOutcome {
  /** 0: let the command run. 2: block it; stderr is shown to Claude. (Claude Code runs the command after any other code, so none is used.) */
  exitCode: 0 | 2;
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
    // Only input that might install gets here (hookRoute). Fail closed: what can't be read isn't run.
    return { exitCode: 2, stderr: "pkgsniff hook: expected the agent's hook event (JSON) on stdin. This one could not be read, so it is blocked." };
  }
  const e = event as { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown } | null;
  const command = e?.tool_input?.command;
  if (typeof command !== 'string') return { exitCode: 0, stderr: '' };
  const loosens = loosensPkgsniff(command);
  if (loosens) return { exitCode: 2, stderr: `pkgsniff blocked this command: ${loosens}.\n\n${ASK_THE_USER}` };
  const on = checks ?? hookChecks(e?.cwd);
  const unchecked = writesMcpConfig(command)
    ? 'a file that lists the MCP servers an AI agent starts, so the packages those servers run'
    : on.has('hook-manifest-edits') && writesManifest(command)
      ? 'a package manifest or build file, so the dependencies it adds'
      : undefined;
  if (unchecked) {
    return { exitCode: 2, stderr: `pkgsniff blocked this command: it writes ${unchecked} would go unchecked. Make the change with the Edit or Write tool, which pkgsniff checks.` };
  }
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
