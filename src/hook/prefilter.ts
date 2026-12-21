// The cheap first look the hook takes at every tool call, before loading anything else
// (the command parser costs ~75 ms). It may let through calls that turn out to be
// harmless; it must never stop one that installs packages (test/hook.test.ts checks every
// blocked case).

const PACKAGE_MANAGER = /npm|npx|yarn|bun|pip|uv|poetry|cargo/i;
/** Every subcommand the hook blocks (npm's install aliases, add, bun's "a", ...) as a whole word. */
const INSTALL_VERB =
  /(?<![\w.-])(?:a|add|i|in|ins|inst|insta|instal|install|isnt|isnta|isntal|isntall|it|install-test)(?![\w.-])/i;
/** One-off tool runners (npx, npm create, pnpm dlx, bun x, uvx, uv tool, pipx) and update commands. */
const RUN_OR_UPDATE_WORD =
  /(?<![\w.-])(?:npx|pnpx|bunx|uvx|pipx|dlx|x|exec|create|init|innit|c|tool|update|up|upgrade|-U|--upgrade(?:-package)?|--with(?:-requirements|-executables-from)?)(?![\w-])/i;
/** uv's -w (--with) switch, including -wvalue and -qwextra. */
const UV_WITH_FLAG = /(?:^|[\s;&|(])-w/i;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
/** Build files whose edits can add Java dependencies (same list as build-files.ts). */
const BUILD_FILE = /(?:^|[\\/])(?:pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|[^\\/]*\.versions\.toml)$/i;
/** Manifests whose edits can add npm, PyPI or crates.io dependencies (same list as manifests.ts). */
const MANIFEST_FILE =
  /(?:^|[\\/])(?:package\.json|pyproject\.toml|requirements[^\\/]*\.(?:txt|in)|requirements[\\/][^\\/]+\.(?:txt|in)|pipfile|cargo\.toml)$/i;
/** What the hook tells the agent when a command or edit would loosen pkgsniff. */
export const ASK_THE_USER =
  "Turning checks off, installing from another registry or changing pkgsniff's settings is for the user to decide. " +
  "Ask them to do it themselves; don't do it another way.";

/** pkgsniff's settings, and the files that say where npm, yarn, bun, pip, uv and cargo install from: only the user changes them. */
export const SETTINGS_FILE =
  /(?:^|[\\/])(?:\.pkgsniff\.json|\.npmrc|\.yarnrc(?:\.yml)?|bunfig\.toml|uv\.toml|pip\.(?:conf|ini))$|[\\/]\.cargo[\\/]config(?:\.toml)?$|[\\/]pkgsniff[\\/](?:config|trusted)\.json$/i;
/** Claude Code's settings files, which run the pkgsniff hook. */
export const CLAUDE_SETTINGS = /(?:^|[\\/])\.claude[\\/]settings(?:\.local)?\.json$/i;
/** Commands that might loosen pkgsniff (hook/raw-installs.ts, loosensPkgsniff). Quotes and backslashes are gone by now. */
const MENTIONS_SETTINGS =
  /pkgsniff|npmrc|yarnrc|bunfig|pip\.(?:conf|ini)|uv\.toml|\.cargo|config\s+set|source\s+add|npm_config_|(?:pip|uv)_(?:index|extra|default|find|config)|cargo_registr|yarn_npm|bun_config|\.claude|claude\s+plugin/i;
const MENTIONS_BUILD_FILE = /pom\.xml|\.gradle|\.versions\.toml|package\.json|pyproject\.toml|requirements|pipfile|cargo\.toml/i;

/**
 * Shell quoting and escapes can split a word without changing what the shell runs
 * ("n\"pm" install, np\\m i, pip in's'tall). Remove the characters that only quote or
 * escape, so the patterns below see the words the shell would.
 */
function unquote(input: string): string {
  return input.replace(/['"`\\^]/g, '');
}

/**
 * Which part of the hook an event needs: "edit" for an edit to a build file or package
 * manifest, "command" for a shell command that might install or run packages (or input it
 * can't read), undefined when it clearly can't ("cargo test", "npm run build", "ls", an edit
 * to Main.java).
 */
export function hookRoute(input: string): 'command' | 'edit' | undefined {
  let event: { tool_name?: unknown; tool_input?: { command?: unknown; file_path?: unknown } } | null;
  try {
    event = JSON.parse(input.replace(/^\uFEFF/, '')) as typeof event;
  } catch {
    // The full hook reports the bad input. Pass it on only if it could be a command.
    const raw = unquote(input);
    return PACKAGE_MANAGER.test(raw) || MENTIONS_SETTINGS.test(raw) || MENTIONS_BUILD_FILE.test(raw) ? 'command' : undefined;
  }
  const toolInput = event?.tool_input;
  if (typeof event?.tool_name === 'string' && EDIT_TOOLS.has(event.tool_name)) {
    const file = toolInput?.file_path;
    return typeof file === 'string' && [BUILD_FILE, MANIFEST_FILE, SETTINGS_FILE, CLAUDE_SETTINGS].some((re) => re.test(file))
      ? 'edit'
      : undefined;
  }
  const command = toolInput?.command;
  if (typeof command !== 'string') return undefined;
  const text = unquote(command);
  return (
    (PACKAGE_MANAGER.test(text) && (INSTALL_VERB.test(text) || RUN_OR_UPDATE_WORD.test(text) || UV_WITH_FLAG.test(text))) ||
    MENTIONS_SETTINGS.test(text)
  )
    ? 'command'
    : undefined;
}

/** False when the hook event clearly can't install anything. */
export const mightInstall = (input: string): boolean => hookRoute(input) !== undefined;
