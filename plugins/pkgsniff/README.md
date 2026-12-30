# pkgsniff plugin for Claude Code

Sniff out bad packages before your agent installs them. One install gives Claude Code:

- **A hook** that blocks installs that skip the checks (`npm install`, `pip install`, `uv add`, `cargo add`, `gem install`, `npx`, `uvx`, `npm create` and the rest) and tells Claude the pkgsniff command to run instead. Edits that add dependencies to package.json, pyproject.toml, requirements files, Pipfile, Cargo.toml, Gemfile, pom.xml or build.gradle are checked before they are made.
- **An MCP server** with `check_packages`, `audit_lockfiles` and `list_checks` tools.
- **A skill**, `/pkgsniff:check <package...>`, which also teaches Claude how to add packages through pkgsniff.
- **The `pkgsniff` command** on the Bash tool's PATH, so Claude can run what the hook suggests.

## Install

In Claude Code:

```
/plugin marketplace add Djain912/pkgsniff
/plugin install pkgsniff@pkgsniff
```

Or from a terminal:

```
claude plugin marketplace add Djain912/pkgsniff
claude plugin install pkgsniff@pkgsniff
```

Start a new session afterwards. The first session installs pkgsniff from npm into the plugin's data folder (a few seconds, once per version). You need Node.js 20.3 or newer on your PATH.

If you already set up the hook with `pkgsniff init`, you can remove it from `.claude/settings.json`: otherwise both run, and each command is checked twice.

## Settings

The plugin uses the same settings as the command line: `.pkgsniff.json` in the project, or your user config. `pkgsniff checks` shows which checks are on; see [the checks](https://github.com/Djain912/pkgsniff#checks).

Since Claude is the one installing, warnings block too, not just blocks. When every problem with a package is one you may accept (its age, few downloads, install scripts, a lookalike name or deprecation), the block shows the command that turns those checks off for that package alone, such as `pkgsniff checks allow npm:left-pad deprecation`. Claude is told to show it to you, and the hook stops Claude from running it: run it yourself if you decide to accept the package.

## Working on pkgsniff

To try the plugin against a local build instead of the version on npm:

```
npm run build
PKGSNIFF_PLUGIN_CLI="$PWD/dist/cli.js" claude --plugin-dir ./plugins/pkgsniff
```

The plugin's version (`.claude-plugin/plugin.json`) is the pkgsniff version it installs, so it must match `package.json`; the tests check this.
