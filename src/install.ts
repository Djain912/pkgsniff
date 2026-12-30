import { spawn, type StdioOptions } from 'node:child_process';
import { UsageError, type Command } from './types.js';

// cmd.exe expands %VAR% even inside quotes, and a stray quote ends the quoting. (!VAR! is handled by /v:off below.)
const CMD_UNSAFE = /["%\r\n]/;
const CMD_NEEDS_QUOTES = /[\s&|<>^(),;=!]/;

/** Quote one argument for cmd.exe. Throws for arguments that can't be passed safely. */
export function quoteForCmd(arg: string): string {
  if (CMD_UNSAFE.test(arg)) {
    throw new UsageError(`Cannot pass ${JSON.stringify(arg)} to npm safely on Windows (contains " or %).`);
  }
  // Backslashes right before the closing quote must be doubled, or the quote reads as escaped
  // and the arguments after it run together ("C:\a b\" would swallow the checked packages).
  return arg === '' || CMD_NEEDS_QUOTES.test(arg) ? `"${arg.replace(/(\\+)$/, '$1$1')}"` : arg;
}

/** For display only. Backslashes are left alone so Windows paths read normally. */
export function formatCommand(cmd: Command): string {
  return [cmd.command, ...cmd.args]
    .map((a) => (a === '' || /[\s"'$`&|<>^()!;*?]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(' ');
}

/** Runs the real package manager and resolves with its exit code. */
export async function runCommand(cmd: Command, opts: { stdoutToStderr?: boolean } = {}): Promise<number> {
  const stdio: StdioOptions = ['inherit', opts.stdoutToStderr ? 2 : 'inherit', 'inherit'];
  // npm is npm.cmd on Windows, which Node only starts through a shell. Build the
  // command line ourselves so every argument is quoted. cmd.exe looks in the current folder
  // before PATH, so a project could ship its own npm.cmd; NoDefaultCurrentDirectoryInExePath
  // makes it use PATH only. /v:off: with delayed expansion on (a registry setting), cmd.exe
  // would expand !VAR! even inside quotes.
  const child =
    process.platform === 'win32'
      ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', `"${[cmd.command, ...cmd.args].map(quoteForCmd).join(' ')}"`], {
          stdio,
          windowsVerbatimArguments: true,
          env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
        })
      : spawn(cmd.command, cmd.args, { stdio });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}
