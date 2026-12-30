#!/usr/bin/env node
// Entry point. Kept tiny because agents run "pkgsniff hook <agent>" before every shell
// command: the hook path loads only what it needs, and nothing at all for commands that
// can't install packages (see hook/prefilter.ts).
import { hookRoute } from './hook/prefilter.js';
import { UsageError } from './types.js';

const err = (text: string) => process.stderr.write(`${text}\n`);
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const USAGE = 'Usage: pkgsniff hook <agent> (claude, codex, copilot, cursor, gemini, devin, windsurf, cline or opencode; reads the hook event on stdin).';

/** Claude Code's answer to one event: edits to build files need only the build-file check, shell commands only the command parser. */
async function decide(input: string): Promise<{ exitCode: 0 | 2; stderr: string }> {
  const route = hookRoute(input);
  if (route === undefined) return { exitCode: 0, stderr: '' };
  return route === 'edit'
    ? (await import('./hook/edits.js')).decideEdit(JSON.parse(input.replace(/^\uFEFF/, '')))
    : (await import('./hook/claude.js')).runClaudeHook(input);
}

async function hook(argv: string[]): Promise<number> {
  const agent = argv[1];
  if (agent === undefined || argv.length > 2) throw new UsageError(USAGE);
  if (process.stdin.isTTY) throw new UsageError(`pkgsniff hook ${agent} is run by the agent, which sends the event on stdin.`);
  if (agent === 'claude') {
    const outcome = await decide(await readStdin());
    if (outcome.stderr) err(outcome.stderr);
    return outcome.exitCode;
  }
  const { claudeEvents, hookReply, isHookAgent } = await import('./hook/agents.js');
  if (!isHookAgent(agent)) throw new UsageError(USAGE);
  // One event can stand for several (a Codex patch that edits two files): the first block answers.
  let outcome: { exitCode: 0 | 2; stderr: string } = { exitCode: 0, stderr: '' };
  for (const event of claudeEvents(agent, await readStdin())) {
    outcome = typeof event === 'string' ? await decide(event) : { exitCode: 2, stderr: event.block };
    if (outcome.exitCode === 2) break;
  }
  const reply = hookReply(agent, outcome);
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) err(reply.stderr);
  return reply.exitCode;
}

async function run(argv: string[]): Promise<number> {
  if (argv[0] === 'hook') return hook(argv);
  const { main } = await import('./main.js');
  return main(argv);
}

/**
 * Exits once the output is written. Waiting for the event loop to empty instead would also
 * wait for leftovers that no longer matter: a cancelled request still finishing its TLS
 * handshake, or a Python started for a package that turned out not to exist (up to ~300 ms).
 */
function exit(code: number): void {
  process.exitCode = code;
  let pending = 2;
  const done = () => {
    if (--pending === 0) process.exit();
  };
  process.stdout.write('', done);
  process.stderr.write('', done);
}

run(process.argv.slice(2)).then(exit, (error: unknown) => {
  if (error instanceof UsageError) {
    err(`pkgsniff: ${error.message}`);
    err('Run "pkgsniff --help" for usage.');
  } else {
    err(`pkgsniff: unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }
  exit(2);
});
