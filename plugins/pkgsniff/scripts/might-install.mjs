// pkgsniff's first look at a Claude Code hook event, copied from src/hook/prefilter.ts for the
// launcher: when pkgsniff itself can't be installed, the events it would check are blocked.
// test/plugin.test.ts checks that this copy and the original answer alike.

import path from 'node:path';

const PACKAGE_MANAGER = /npm|npx|yarn|bun|pip|uv|poetry|cargo|gem|bundle|go(?:\d[\w.]*|tip)?\b/i;
/** Every subcommand the hook blocks (npm's install aliases, add, bun's "a", ...) as a whole word. */
const INSTALL_VERB =
  /(?<![\w.-])(?:a|ad|add|i|in|ins|inst|insta|instal|install|isnt|isnta|isntal|isntall|it|install-test|get)(?![\w.-])/i;
/** One-off tool runners (npx, npm create, pnpm dlx, bun x, uvx, uv tool, pipx) and update commands. */
const RUN_OR_UPDATE_WORD =
  /(?<![\w.-])(?:npx|pnpx|bunx|uvx|pipx|dlx|x|exec|create|init|innit|c|tool|update|up|upgrade|-U|--upgrade(?:-package)?|--with(?:-requirements|-executables-from)?)(?![\w-])/i;
/** uv's -w (--with) switch, including -wvalue and -qwextra. */
const UV_WITH_FLAG = /(?:^|[\s;&|(])-w/i;
/** go run pkg@version (go run with no version runs this module's own code). */
const GO_RUN = /\brun\b[^;&|]*[@$%{]/i;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
/** Build files whose edits can add Java dependencies (same list as build-files.ts). */
const BUILD_FILE = /(?:^|[\\/])(?:pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|[^\\/]*\.versions\.toml)$/i;
/** Manifests whose edits can add npm, PyPI, crates.io or rubygems.org dependencies (same list as manifests.ts). */
const MANIFEST_FILE =
  /(?:^|[\\/])(?:package\.json|pyproject\.toml|requirements[^\\/]*\.(?:txt|in)|requirements[\\/][^\\/]+\.(?:txt|in)|pipfile|cargo\.toml|(?![^\\/]*\.lock$)gemfile(?:\.[^\\/]+)?|gems\.rb|gem\.deps\.rb|[^\\/]+\.(?:gemfile|gemspec)|go\.(?:mod|work))$/i;
/** pkgsniff's settings, and the files that say where npm, yarn, bun, pip, uv and cargo install from: only the user changes them. */
const SETTINGS_FILE =
  /(?:^|[\\/])(?:\.pkgsniff\.json|\.npmrc|\.yarnrc(?:\.yml)?|bunfig\.toml|uv\.toml|pip\.(?:conf|ini)|\.?gemrc)$|[\\/]\.cargo[\\/]config(?:\.toml)?$|[\\/]\.bundle[\\/]config$|[\\/]go[\\/]env$|(?:^|[\\/])go\.env$|[\\/]pkgsniff[\\/](?:config|trusted|policy)\.json$/i;
/** The files that make agents run the pkgsniff hook: Claude Code's settings, and the other agents' hook files ("pkgsniff init --agent"). */
const AGENT_SETTINGS =
  /(?:^|[\\/])(?:\.claude[\\/]settings(?:\.local)?\.json|\.codex[\\/](?:hooks\.json|config\.toml)|\.gemini[\\/]settings\.json|\.github[\\/](?:hooks[\\/][^\\/]+\.json|copilot[\\/]settings(?:\.local)?\.json)|\.cursor[\\/]hooks\.json|\.devin[\\/](?:hooks\.v1|config(?:\.local)?)\.json|\.windsurf[\\/]hooks\.json|(?:\.clinerules|Cline)[\\/]hooks[\\/]PreToolUse(?:\.ps1)?|\.opencode[\\/]plugins?[\\/][^\\/]+|opencode\.jsonc?)$/i;
/** Commands that might loosen pkgsniff (hook/raw-installs.ts, loosensPkgsniff). Quotes and backslashes are gone by now. */
const MENTIONS_SETTINGS =
  /pkgsniff|npmrc|yarnrc|bunfig|pip\.(?:conf|ini)|uv\.toml|\.cargo|config\s+set|source\s+add|npm_config_|(?:pip|uv)_(?:index|extra|default|find|config|trusted|no_binary|insecure)|poetry_|node_tls|cargo_registr|yarn_npm|bun_config|gemrc|\.bundle|gem\s+so|bundler?\s+config|bundle_(?:mirror|gemfile|config|user_config|user_home|app_config)|\bgo(?:proxy|noproxy|private|nosumdb|nosumcheck|sumdb|insecure|env|work|flags)\b|go[\\/.]?env|mcp[._-](?:json|config|settings)|claude_desktop_config|\.claude|claude\s+plugin|\.codex|\.gemini|\.github|\.cursor|\.devin|\.windsurf|\.clinerules|cline.?hooks|opencode|setx|SetEnvironmentVariable|HKCU|HKEY_CURRENT_USER|pkgsni~/i;
/** Shell ways of writing, replacing or deleting a file (not 2>/dev/null, sed -n or Get-Content, which only read). */
const WRITES_FILE =
  /(?<![\d&])>(?!&|\s*(?:\/dev\/null|\$null|nul)\b)|\btee\b|\bsed\b[^|;&]*\s-(?:[a-z]*i|-in-place)|\b(?:cp|mv|copy|move|ren|ln|rsync|rm|del|erase|unlink)\b|\btruncate\b|\bpatch\b|\bperl\b[^|;&]*\s-(?:[a-z]*i|pe)|\b(?:curl|wget)\b[^|;&]*\s-(?:[a-z]*[oO]|output)\b|(?:Set|Add|Clear)-Content|(?:New|Remove|Move|Copy|Rename)-Item|Out-File/i;
const SCRIPT_WRITES =
  /writeFile|writeTextFile|appendFile|createWriteStream|outputFile|outputJson|writeJson|copyFile|cpSync|\brename|write_text|write_bytes|\.write\(|\bopen\s*\(|shutil\.(?:copy|move)|os\.replace|FileUtils\.|Bun\.write|\b(?:File|IO)\.(?:bin)?write|file_put_contents|WriteAll|AppendAll|\[(?:System\.)?IO\.File\]/i;
const MENTIONS_BUILD_FILE = /pom\.xml|\.gradle|\.versions\.toml|package\.json|pyproject\.toml|requirements|pipfile|cargo\.toml|gemfile|gems\.rb|gemspec|go\.(?:mod|work)/i;
const MCP_CONFIG = /(?:^|[\\/])(?:(?:\.|managed-)?mcp\.json|mcp_config(?:\.local)?\.json|mcp-config\.json|(?:cline_)?mcp_settings\.json|claude_desktop_config\.json|\.claude\.json|\.grok[\\/]config\.toml|\.continue[\\/]mcpServers[\\/][^\\/]+\.json|zed[\\/]settings\.json)$/i;
const INSTRUCTION_FILE =
  /(?:^|[\\/])(?:(?:CLAUDE|AGENTS|GEMINI)(?:\.local|\.override)?\.md|SKILL\.md|\.cursorrules|\.windsurfrules|copilot-instructions\.md|[^\\/]+\.(?:instructions|prompt)\.md|\.(?:cursor|windsurf)[\\/]rules[\\/][^\\/]+|\.clinerules(?:[\\/][^\\/]+)?|\.claude[\\/](?:commands|agents|skills)[\\/].+\.md)$/i;
const MENTIONS_EXTENSION = /\bmcp\s+(?:add|install)|--add-mcp|\b(?:add|install)-mcp\b|\bskills\s+a\b|\bclone\b|\bdegit\b|\btiged\b|\bskills?\s+(?:add|install)\b|\bmarketplace\s+add\b|\bplugin\s+(?:add|install)\b|\bextensions\s+install\b|\bsubmodule\s+add\b|install-skill-from-github/i;

const unquote = (input) => input.replace(/['"`\\^]/g, '');
const filePath = (file) => path.posix.normalize(file.replace(/::\$DATA$/i, '').replace(/\\/g, '/')).replace(/(?<=[^./])[. ]+$/, '');

/** Whether pkgsniff's hook would look at this event: hookRoute() in prefilter.ts isn't undefined. */
export function mightInstall(input) {
  let event;
  try {
    event = JSON.parse(input.replace(/^\uFEFF/, ''));
  } catch {
    const raw = unquote(input);
    return PACKAGE_MANAGER.test(raw) || MENTIONS_SETTINGS.test(raw) || MENTIONS_BUILD_FILE.test(raw) || MENTIONS_EXTENSION.test(raw);
  }
  const toolInput = event?.tool_input;
  if (typeof event?.tool_name === 'string' && EDIT_TOOLS.has(event.tool_name)) {
    const file = toolInput?.file_path;
    return typeof file === 'string' && [BUILD_FILE, MANIFEST_FILE, SETTINGS_FILE, AGENT_SETTINGS, MCP_CONFIG, INSTRUCTION_FILE].some((re) => re.test(filePath(file)));
  }
  const command = toolInput?.command;
  if (typeof command !== 'string') return false;
  const text = unquote(command);
  return (
    (PACKAGE_MANAGER.test(text) && (INSTALL_VERB.test(text) || RUN_OR_UPDATE_WORD.test(text) || UV_WITH_FLAG.test(text) || GO_RUN.test(text))) ||
    MENTIONS_SETTINGS.test(text) ||
    MENTIONS_EXTENSION.test(text) ||
    (MENTIONS_BUILD_FILE.test(text) && (WRITES_FILE.test(text) || SCRIPT_WRITES.test(text))) ||
    /\bpkg\s+set\b|\b(?:mod|work)\s+edit\b/i.test(text)
  );
}
