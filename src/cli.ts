#!/usr/bin/env node
// Entry point. Kept tiny because Claude Code runs "pkgsniff hook claude" before every
// shell command: the hook path loads only what it needs, and nothing at all for
// commands that can't install packages (see hook/prefilter.ts).
import { hookRoute } from './hook/prefilter.js';
import { UsageError } from './types.js';

const err = (text: string) => process.stderr.write(`${text}\n`);
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function hook(argv: string[]): Promise<number> {
  if (argv[1] !== 'claude' || argv.length > 2) {
    throw new UsageError('Usage: pkgsniff hook claude (reads a Claude Code hook event on stdin).');
  }
  if (process.stdin.isTTY) {
    throw new UsageError('pkgsniff hook claude is run by Claude Code, which sends the event on stdin.');
  }
  const input = await readStdin();
  const route = hookRoute(input);
  if (route === undefined) return 0;
  // Edits to build files need only the build-file check; shell commands only the command parser.
  const outcome =
    route === 'edit'
      ? await (await import('./hook/edits.js')).decideEdit(JSON.parse(input.replace(/^\uFEFF/, '')))
      : await (await import('./hook/claude.js')).runClaudeHook(input);
  if (outcome.stderr) err(outcome.stderr);
  return outcome.exitCode;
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
