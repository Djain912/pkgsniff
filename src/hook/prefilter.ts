// The cheap first look the hook takes at every tool call, before loading anything else
// (the command parser costs ~75 ms). It may let through calls that turn out to be
// harmless; it must never stop one that installs packages (test/hook.test.ts checks every
// blocked case).

const PACKAGE_MANAGER = /npm|yarn|bun|pip|uv|poetry|cargo/i;
/** Every subcommand the hook blocks (npm's install aliases, add, bun's "a", ...) as a whole word. */
const INSTALL_VERB =
  /(?<![\w.-])(?:a|add|i|in|ins|inst|insta|instal|install|isnt|isnta|isntal|isntall|it|install-test)(?![\w.-])/i;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
/** Build files whose edits can add Java dependencies (same list as build-files.ts). */
const BUILD_FILE = /(?:^|[\\/])(?:pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|[^\\/]*\.versions\.toml)$/i;
const MENTIONS_BUILD_FILE = /pom\.xml|\.gradle|\.versions\.toml/i;

/**
 * Which part of the hook an event needs: "edit" for an edit to a Java build file, "command"
 * for a shell command that might install packages (or input it can't read), undefined when
 * it clearly can't install anything ("cargo test", "npm run build", "ls", an edit to Main.java).
 */
export function hookRoute(input: string): 'command' | 'edit' | undefined {
  if (!PACKAGE_MANAGER.test(input) && !MENTIONS_BUILD_FILE.test(input)) return undefined;
  let event: { tool_name?: unknown; tool_input?: { command?: unknown; file_path?: unknown } } | null;
  try {
    event = JSON.parse(input.replace(/^\uFEFF/, '')) as typeof event;
  } catch {
    return 'command'; // the full hook reports bad input
  }
  const toolInput = event?.tool_input;
  if (typeof event?.tool_name === 'string' && EDIT_TOOLS.has(event.tool_name)) {
    return typeof toolInput?.file_path === 'string' && BUILD_FILE.test(toolInput.file_path) ? 'edit' : undefined;
  }
  const command = toolInput?.command;
  return typeof command === 'string' && PACKAGE_MANAGER.test(command) && INSTALL_VERB.test(command) ? 'command' : undefined;
}

/** False when the hook event clearly can't install anything. */
export const mightInstall = (input: string): boolean => hookRoute(input) !== undefined;
