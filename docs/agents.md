# AI agents: `pkgsniff init`, the agent hooks, the plugin and the MCP server

> Short summary for AI assistants: https://djain912.github.io/pkgsniff/llms.txt · Full reference: https://djain912.github.io/pkgsniff/llms-full.txt

- [Four ways in](#four-ways-in)
- [What `init` writes](#what-init-writes)
- [The hook](#the-hook)
- [One-off tools](#one-off-tools)
- [Manifest edits](#manifest-edits)
- [MCP servers, plugins and repositories](#mcp-servers-plugins-and-repositories)
- [Which checks the hook runs](#which-checks-the-hook-runs)
- [Other agents](#other-agents)
- [Agent mode](#agent-mode)
- [Options](#options)
- [Teams](#teams)
- [The Claude Code plugin](#the-claude-code-plugin)
- [The MCP server](#the-mcp-server)
- [Limitations](#limitations)

## Four ways in

| | Where | Enforced? |
|---|---|---|
| `pkgsniff init` | Rules in `CLAUDE.md`, `AGENTS.md` and `.cursor/rules`, and the hook in `.claude/settings.json` (with `--agent`, in [other agents](#other-agents) too): per project, committed for the whole team | Yes, by the hook, in each agent it is added for. Others: rules only |
| [The Claude Code plugin](#the-claude-code-plugin) | The hook, the MCP server, a skill and the `pkgsniff` command, for every project you open (or one, with `--scope project`) | Yes, by the hook |
| [The MCP server](https://djain912.github.io/pkgsniff/mcp-server/) | `check_packages`, `audit_lockfiles` and `list_checks` tools in any MCP client: Cursor, VS Code, Windsurf, Claude Desktop, Codex | No: the agent decides when to call them |
| [The GitHub Action](https://djain912.github.io/pkgsniff/github-action/) | Every pull request: the dependencies it adds are checked, and the lockfiles are audited | Yes, at merge time, for people and agents alike |

## What `init` writes

Run `pkgsniff init` in a project folder. It tells agents to install through pkgsniff, and makes Claude Code enforce that:

| File | What goes in it |
|---|---|
| `CLAUDE.md` | Rules section for Claude Code |
| `AGENTS.md` | The same rules for Codex and other agents that read AGENTS.md (Claude Code reads it too when there's no CLAUDE.md) |
| `.cursor/rules/pkgsniff.mdc` | The same rules as an always-on Cursor project rule |
| `.claude/settings.json` | A `PreToolUse` hook on the Bash, PowerShell, Edit, Write and MultiEdit tools (Bash and PowerShell only when the project turns `hook-manifest-edits` off, except in Java projects) |

The rules name the project's package managers. A uv project gets `pkgsniff uv add <package>`, and a project with two package managers gets both commands. Rust projects also get `pkgsniff cargo install` for tools.

The rules also tell the agent:
- not to work around a block;
- to show you a `pkgsniff checks allow` command from a block, not run it;
- to call `pkgsniff` directly, never through `npx`, `pipx` or `uvx`.

Java projects get different rules, since Maven and Gradle have no command that adds a dependency: run `pkgsniff maven add <groupId:artifactId>` first, then add exactly what it prints.

Existing files keep their content. pkgsniff adds or replaces only its own section between `<!-- pkgsniff:start -->` and `<!-- pkgsniff:end -->`, and only adds its hook to `settings.json`. Files saved as UTF-16 stay UTF-16. Running `init` again changes nothing unless the project's package managers changed.

## The hook

`pkgsniff hook claude` runs before every shell command Claude Code makes. If the command installs packages without pkgsniff, it blocks it and tells Claude what to run instead:

```
pkgsniff blocked this command: it installs packages without checking them first.

Instead of:  npm i -D zod
Run:         pkgsniff npm install -D zod
```

It recognises these install commands:
- **JavaScript:** `npm i` (also `npm it` and `npm install-test`), `pnpm add`, `yarn add`, `bun add`.
- **Python:** `pip install`, `pip3 install`, `python -m pip install`, `py -m pip install`, `uv add`, `uv pip install`, `poetry add`, `pipenv install` (and `python -m pipenv install`).
- **Rust:** `cargo add`, `cargo install`.
- **Ruby:** `gem install` (also `gem i` and other prefixes), `bundle add`, and `bundle exec gem install`.
- **Go:** `go get` and `go install <pkg>@<version>` (also `go1.22.0` and other versioned `go` commands). `go install` without a version builds what `go.mod` already requires, and passes.

It finds them inside longer commands (`cd api && uv add httpx`), and through `uv run`, `poetry run`, `pipenv run`, `pdm run`, `hatch run`, `bundle exec` and `corepack` (`poetry run pip install requests`). It also handles PowerShell commands continued over several lines with a backtick.

If a package argument would still come from the registry but the hook can't read it, the command is blocked rather than let through. Examples are an npm alias such as `lodash-es@npm:lodash` and a pip requirement with markers.

These pass through:
- Restores: `npm install`, `npm ci`, `pip install -r requirements.txt`, `uv sync`, `poetry install`, `pipenv install`, `pipenv sync`, `cargo build`, `bundle install`, `go mod download`. Also `go mod tidy`, `go build` and `go test`, which can add the modules imports need to `go.mod` (see Limitations).
- Updates, unless the project turns `hook-updates` on (see below).
- Local paths: `npm install ./lib`, `pip install -e .`, `cargo add --path`, a registry named in your own Cargo config (`cargo add --registry corp x`), `bundle add --path`, and `gem install` of a local `.gem` file or with `--local`.

These are blocked, with the agent told to ask you, because pkgsniff can't check them: installs from a URL or git repository (`pip install git+https://...`, `npm install github:user/repo`, `uv add git+...`, `cargo add --git`, `bundle add --git`/`--github`, `gem install --source`, `pip install -e git+...`), and `-r`/`--requirement` with a file other than `requirements*.txt` or `requirements/*.txt`, whose changes the hook doesn't check.
- Every other command.

With **`hook-updates`** on, these are blocked too, since they pick new versions without the checks or the cooldown: `npm update`, `pnpm update`/`up`, `yarn upgrade`/`up`, `bun update`, `poetry update`, `pipenv update`/`upgrade`, `cargo update`, and `uv lock`/`uv sync` with `--upgrade` or `--upgrade-package`. The hook suggests the pkgsniff install command for the packages named, so they get checked versions.

**Speed.** A command with no install word in it (`cargo test`, `npm run build`, `git status`) costs about 90 ms on Windows, most of it Node's own startup (~65 ms). One that might install (`npm install axios`) takes about 105–120 ms in all.

## One-off tools

`npx`, `pnpm dlx`, `yarn dlx`, `bunx`, `uvx`, `pipx` and `go run <pkg>@<version>` download a package and run it straight away, so a hallucinated or hijacked name runs its code before anything could check it. So do `npm create vite` (also `npm init vite`), `pnpm create`, `yarn create` and `bun create`: each runs the `create-vite` package. The hook blocks them and points to the pkgsniff form, which checks the package and then runs the same command at the exact version it checked:

```
pkgsniff blocked this command: it downloads and runs a package without checking it first.

Instead of:  npx -y create-vite@latest app
Run:         pkgsniff npx -y create-vite@latest app
```

| You write | pkgsniff runs, after the checks |
|---|---|
| `pkgsniff npx create-vite@latest app` | `npx --yes create-vite@6.1.0 app` |
| `pkgsniff npx -p typescript -p ts-node ts-node x.ts` | both packages checked, each pinned |
| `pkgsniff pnpm dlx`, `yarn dlx`, `bunx`, `npm exec` | the same tool, pinned |
| `pkgsniff npm create vite@latest app -- --template react` | `create-vite` checked, then `npm create --yes vite@6.1.0 app -- --template react` |
| `pkgsniff pnpm create vite`, `yarn create vite` | the same command, pinned (`pnpm create vite@6.1.0`) |
| `pkgsniff bun create vite app` | `bunx create-vite@6.1.0 app` |
| `pkgsniff uvx ruff check .` | `uvx --from ruff==0.6.9 ruff check .` |
| `pkgsniff pipx run black .` | `pipx run --spec black==25.1.0 black .` |
| `pkgsniff uv tool install ruff`, `pipx install black` | the install, pinned |

pkgsniff's own flags go before the package (`pkgsniff npx --dry-run cowsay`); everything after it belongs to the tool. Flags that would run something other than the package checked are refused: `npx -c`, `--call`, `--registry`, `--userconfig`, and uv's and pipx's index, find-links and editable options.

For a scoped starter the package is `@scope/create-name` (`npm init @eslint/config` checks `@eslint/create-config`). Yarn 1 can't run a set version of a create package, so there pkgsniff runs it with `npx` and says so.

These pass the hook: a project's own binaries (`npx tsc` with `node_modules/.bin/tsc` present), `npx --no` and `--offline` (which never download), `npx pkgsniff`, a plain `npm init` (it only writes `package.json`), and starters from git or a local folder (`npm init user/repo`), which aren't on the registry. Turn the whole rule off with `pkgsniff checks disable hook-run-tools`.

## Manifest edits

Agents also add dependencies by editing the manifest directly. The hook runs before Edit, Write and MultiEdit, and for these files it works out what the file will declare after the edit and checks only what the edit adds (new packages, or new versions):

| File | What it reads |
|---|---|
| `package.json` | `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, including `npm:` aliases |
| `pyproject.toml` | `[project]` dependencies and optional dependencies, `[dependency-groups]`, uv dev-dependencies, poetry dependencies and groups |
| `requirements*.txt`, `requirements*.in`, `requirements/*.txt` | each requirement line |
| `Pipfile` | `[packages]`, `[dev-packages]` and other package categories; a package pinned to a non-PyPI `index` is left out |
| `Cargo.toml` | `[dependencies]`, dev and build dependencies, `[target.*]` and `[workspace.dependencies]`, renamed crates under their real name |
| `Gemfile`, `gems.rb`, `*.gemspec` | `gem` lines, also inside `group` and `platforms` blocks, and `add_dependency` / `add_runtime_dependency` / `add_development_dependency`; read line by line, not run as Ruby |
| `go.mod`, `go.work` | `require` lines and blocks, and `replace` targets that name another module at a version (a local path is left out) |
| `pom.xml`, Gradle build files, `gradle/libs.versions.toml` | see below |

Path, file and workspace dependencies are left out: they are your own code. An edit that adds a git or URL dependency, another index (`[[tool.uv.index]]`, a Poetry or Pipfile source, `--extra-index-url` in a requirements file, a Gemfile `source` other than rubygems.org, a `git`/`path` block or a `git:`/`github:`/`path:` gem, `eval_gemfile`) or `-r` of another file is blocked, because pkgsniff can't check what comes from there. A package that fails the checks blocks the edit:

```
pkgsniff blocked this edit to package.json: it adds a dependency that fails the checks.

lodahs@^4.17.21
  x Cannot be installed: no version matches "^4.17.21".
```

Warnings stop an edit too, since Claude picked the package ([agent mode](#agent-mode)); the message marks them with `!`. The 72-hour cooldown doesn't apply, since the edit doesn't pick a version. The packages are installed later by `npm install` or similar, so this is the last point where they are checked.

### Java

In Maven and Gradle projects there is no command that adds a dependency, so editing `pom.xml`, `build.gradle(.kts)` or the version catalog is the normal way. The hook checks those edits in every Maven or Gradle project, whatever `hook-manifest-edits` says:

```
pkgsniff blocked this edit to pom.xml: it adds a dependency that fails the checks.

com.google.gson:gson:2.10.1
  x Not found on Maven Central. The name may be hallucinated. Did you mean "com.google.code.gson:gson"?
```

What it reads:
- **pom.xml:** `<dependency>`, `<plugin>`, `<extension>` and `<parent>`, with `${properties}` filled in.
- **Gradle files:** `implementation("g:a:v")`, `testImplementation 'g:a:v'`, `platform(...)`, and `group:`/`name:`/`version:`.
- **Version catalogs:** every form of `[libraries]` entry.

Artifacts without a literal version (managed by a BOM or parent, `$var`, `1.+`) are checked for existence and age only. Some artifacts are skipped:
- the project's own modules (its groupId and subgroups, `${project.version}`);
- groups listed in `PKGSNIFF_MAVEN_PRIVATE_GROUPS` (such as `com.acme,org.acme`), for artifacts from a private repository.

**Speed.** Edits to other files cost about 0.1 s, mostly Node's startup, and a manifest edit that adds nothing about the same. An edit that adds packages takes ~0.15 s with the cache and ~0.3–1.3 s without; the packages are looked up together.

## MCP servers, plugins and repositories

An MCP server, a hook command and an OpenCode plugin run again at every session, so the hook checks what an agent sets up, not only what it installs. When an edit to an MCP config (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `~/.claude.json`, Claude Desktop's, Windsurf's, Cline's, Kiro's, Zed's...) or an agent's settings file adds a command, or a command adds a server (`claude mcp add`, `codex mcp add`, `gemini mcp add`, `copilot mcp add`, `code --add-mcp`, `npx add-mcp`...):

- the package it starts with `npx`, `uvx`, `pipx` and the like is checked as `pkgsniff npx` would check it;
- it must name an exact version (`npx -y server@1.2.3`, `uvx server==1.2.3`). `npx -y server` fetches whatever is newest at each start, a release nobody checked; the hook says which version it checked and how to write it;
- a git or URL source, or a command that installs packages at each start, is blocked.

Servers that run a local file, a binary or Docker, and remote servers (a URL), are let through.

A GitHub repository an agent fetches (`git clone`, `gh repo clone`, `degit`, `npx skills add`, `claude plugin marketplace add`, `gemini extensions install`, `copilot plugin install`, `gh skill install`...) is blocked when it was created less than 30 days ago (the `age` check): AI agents make up repository and skill names, and anyone can register one. One that doesn't exist is let through, since git then fails. GitHub allows 60 lookups an hour without a token; pkgsniff uses `GH_TOKEN` or `GITHUB_TOKEN` when set, and lets the command through when GitHub doesn't answer.

Turn this off with `pkgsniff checks disable hook-extensions`.

## Which checks the hook runs

The hook reads the checks of the project it runs in: the nearest `.pkgsniff.json` from Claude Code's working folder, the user config and `PKGSNIFF_ENABLE`/`PKGSNIFF_DISABLE`, as described in [Choosing checks](../README.md#choosing-checks). Three checks only matter to the hook:

| Check | Default | |
|---|---|---|
| `hook-run-tools` | on | Blocks `npx`, `uvx` and the other one-off tools |
| `hook-manifest-edits` | on | Checks the dependencies an edit adds |
| `hook-extensions` | on | Checks the package an MCP server, hook command or OpenCode plugin would start (it must name an exact version), and GitHub repositories it clones or installs skills and plugins from |
| `hook-hidden-text` | on | Blocks hidden characters (zero-width, Unicode tags, bidirectional controls) an edit adds to `CLAUDE.md`, `AGENTS.md`, Cursor rules or `SKILL.md` |
| `hook-updates` | off | Blocks `npm update`, `cargo update` and the like |

If the config can't be read, the hook uses the defaults rather than failing.

## Other agents

`pkgsniff init --agent <list>` adds the same hook to other coding agents (`--agent all` for every one, `--agent claude,codex` for some). Each runs `pkgsniff hook <agent>`, which reads that agent's event, checks it the way the Claude Code hook does, and answers in the agent's own format. The agent sees the same message and suggested command.

| Agent | `--agent` | File | Checks | If `pkgsniff` isn't installed |
|---|---|---|---|---|
| Claude Code | `claude` (the default) | `.claude/settings.json` | Shell commands, Edit, Write, MultiEdit | The command runs |
| OpenAI Codex | `codex` | `.codex/hooks.json` | Shell commands, `apply_patch` | The command runs |
| GitHub Copilot (CLI, cloud agent, VS Code) | `copilot` | `.github/hooks/pkgsniff.json` | `bash`, `powershell`, `create`, `edit`, `apply_patch` | Blocked |
| Cursor | `cursor` | `.cursor/hooks.json` | Shell commands | Blocked |
| Gemini CLI | `gemini` | `.gemini/settings.json` | `run_shell_command`, `write_file`, `replace` | The command runs |
| Devin (Desktop and CLI) | `devin` | `.devin/hooks.v1.json` | `exec`, `edit`, `write` | Blocked |
| Windsurf (before Devin Desktop) | `windsurf` | `.windsurf/hooks.json` | Commands and file writes | The command runs |
| Cline | `cline` | `.clinerules/hooks/PreToolUse`, and `PreToolUse.ps1` for Windows | Commands, `editor`, `write_to_file`, `apply_patch` | The command runs |
| OpenCode | `opencode` | `.opencode/plugins/pkgsniff.js` | `shell`, `edit`, `write`, `patch` | Blocked |

"Blocked" is the safe side but has a cost: a teammate without pkgsniff can't run a command until they install it. `init` adds to a hook file that is already there and keeps everything else in it; a file it can't read, or a Cline script of your own, is left alone with a note.

What to know per agent:

- **Codex** runs a new hook only after you trust it: run `/hooks` in Codex. Until then Codex warns at startup and runs commands unchecked. A project's `.codex/hooks.json` loads only in projects you trust. Codex can also type into a program it started (`write_stdin`), such as a shell, which no hook sees.
- **Copilot** reads `.github/hooks` at the repository root, so run `init --agent copilot` there. The cloud agent needs pkgsniff in its setup (`npm install -g pkgsniff` in `.github/workflows/copilot-setup-steps.yml`), or it can't run any command.
- **Cursor** doesn't document what its hooks get for file edits, so pkgsniff checks Cursor's shell commands only. Its file edits go unchecked, `.cursor/hooks.json` included. A dependency typed into `package.json` gets caught by `pkgsniff ci` or the GitHub Action.
- **Gemini CLI** runs hooks only in folders you trust.
- **Devin** also runs Claude Code's hooks from `.claude/settings.json`, with Devin's tool names, which `pkgsniff hook claude` doesn't read. Use `--agent devin`.
- **Cline** stops the whole task on a block and shows you why; the model doesn't see the reason. Cline's CLI turns hooks off in yolo mode. Cline on macOS and Linux runs `PreToolUse` only if it is executable: when you run `init` on Windows, commit it with `git add --chmod=+x .clinerules/hooks/PreToolUse`. If `.clinerules` is a file (Cline's one-file rules), `init` leaves it alone: move the rules to `.clinerules/rules.md` first.
- **OpenCode** has plugins, not hook commands, so `init` writes a short plugin that runs `pkgsniff hook opencode`. A project can switch it off with `"-pkgsniff"` in `opencode.json`'s `plugins`.
- **Windows:** Codex, Gemini CLI, Cursor and Copilot run hooks in PowerShell, whose default policy won't run npm's `pkgsniff.ps1`. So `init` writes `pkgsniff.cmd` in the Windows-only command of Codex (`commandWindows`), Copilot and Windsurf. Gemini CLI and Cursor have no such field: there the hook fails until you run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, and meanwhile Gemini CLI runs the command and Cursor blocks it.

The hook blocks the agent from rewriting or deleting these files or their folders with a shell command, from changing pkgsniff's entry in them (its event, matcher, timeout or fail-closed setting) or turning hooks off, and from changing Cline hook scripts or OpenCode plugins at all. A patch the hook can't match to a file it guards is blocked, and the agent is told to read the file again.

## Agent mode

When an AI agent installs, warnings block too, and nothing is installed. Install scripts in an established package (esbuild, serde) stay a note, since many everyday packages have them. pkgsniff tells an agent from the variables agents set in their shells, such as `CLAUDECODE` for Claude Code (the full list is in [Modes](ecosystems.md#modes)); `PKGSNIFF_AGENT=1` turns it on and `PKGSNIFF_AGENT=0` off. It applies to:

- `pkgsniff` install, check and one-off tool commands run by an agent;
- the Claude Code hook's checks of manifest and build-file edits;
- the MCP server's `check_packages`.

`pkgsniff ci` and `pkgsniff audit` don't use it. The report says why: `(Claude Code is installing it, so warnings block)`.

When every warning or block on a package is one you may accept (age, popularity, install-scripts, name-similarity or deprecation), the block ends with the command that turns those checks off for that package alone:

```
If the user decides to accept this, they can turn those checks off for this package alone: pkgsniff checks allow npm:left-pad deprecation
```

The rules `init` writes tell the agent to show you that command, not run it, and the hook blocks the agent from running it. The command adds the entry to the project's `.pkgsniff.json` (`--global`: your user config). To remove one, edit the file.

## Options

| `init` option | |
|---|---|
| `--only claude,agents,cursor` | Write only some of the files |
| `--agent claude,codex,...` | Add the hook to these agents (`all`: every one); see [Other agents](#other-agents). Without it, Claude Code only |
| `--no-hook` | Skip every hook |
| `--local-hook` | Put Claude Code's hook in `.claude/settings.local.json` (just you, not committed) |
| `--dry-run` | Show what would change |

With `hook-manifest-edits` off when you run `init`, the hook is registered for Bash and PowerShell only (and Edit, Write and MultiEdit in Java projects).

## Teams

The hook needs `pkgsniff` on the PATH of everyone who uses the project (`npm install -g pkgsniff`). If a teammate doesn't have it, Claude Code shows a hook error on each command but still runs it. Use `--local-hook` if the team hasn't adopted pkgsniff yet.

Start a new agent session after `init` so it loads the hook.

Commit `.pkgsniff.json` along with the hook files, so the hook runs the same checks for everyone. Older pkgsniff versions reject a `.pkgsniff.json` with `allow` or `thresholds` ("Unknown setting"), so upgrade together.

## The Claude Code plugin

```
/plugin marketplace add Djain912/pkgsniff
/plugin install pkgsniff@pkgsniff
```

The plugin brings the same hook as `init`, for every project, plus the MCP server, a `/pkgsniff:check` skill and a `pkgsniff` command on the Bash tool's PATH. Nothing has to be installed first: at the start of the first session it installs the pkgsniff version it was released with from npm, into its data folder (`~/.claude/plugins/data/`), with install scripts off. It needs Node.js 20.3 or newer.

- The hook and the MCP server are started with `node` and no shell, so they work the same on Windows with or without Git Bash. The `pkgsniff` command works in the Bash tool, and in the PowerShell tool when it isn't sandboxed.
- If npm can't be reached when it first installs, the hook blocks the commands and edits it would check (installs, manifest and settings edits) and lets the rest run. It tries again on the next command.
- With the plugin and `init`'s hook both on, every command is checked twice. Keep one: the plugin for yourself, or `init` for a team that commits `.claude/settings.json`. To share the plugin with the team, install it with `--scope project`.
- The checks follow the same settings: `.pkgsniff.json` and your user config.

## The MCP server

`pkgsniff mcp` runs an MCP server on stdin and stdout. It speaks the 2026-07-28 protocol (no `initialize`, the version on every request) and the earlier ones (2024-11-05 to 2025-11-25, which start with `initialize`), and adds no dependencies to pkgsniff.

| Tool | Arguments | Returns |
|---|---|---|
| `check_packages` | `ecosystem` (`npm`, `pypi`, `crates`, `maven`), `packages` (specs such as `zod@^3`, `requests==2.32.3`, `com.google.guava:guava`), optional `projectDir` | The report pkgsniff prints, the exact versions to install, and the same as data (`structuredContent`, the shape of `--json`) |
| `audit_lockfiles` | optional `paths`, `projectDir` | Public-registry locked packages found in OSV.dev's known-malware list, plus how many private or non-public-source entries were skipped |
| `list_checks` | optional `projectDir` | The checks, on or off, and where each setting comes from |

`projectDir` is the project whose `.pkgsniff.json` and private names apply; by default, the folder the client starts the server in. Nothing is installed, and the tools have no option to turn checks off, but they follow the settings of the folder they're given: they are advice, and the Claude Code hook is what enforces. `check_packages` runs in [agent mode](#agent-mode), so warnings block. A blocked package is a normal result (`isError` false); wrong arguments or a registry that doesn't answer come back with `isError` true and a message the agent can act on.

Set-up for each client is in the [README](../README.md#mcp-server).

## Limitations

What pkgsniff and its hook don't cover yet:

- **Dependencies of the package** are checked one level down: the ones a new version adds, or all direct ones with `--deep`. Their own dependencies aren't.
- **Restores.** A plain restore (`npm install`, `pip install -r requirements.txt`, `uv sync`, `cargo build`) runs unchanged: what the project already lists is not re-checked. `pkgsniff audit` looks up packages in the lockfile in the known-malware list, but only entries whose source is a verified public registry; private, git, file, URL and source-less entries are skipped and counted so their names are not sent to OSV.dev.
- **Updates** (`npm update x`, `pnpm up --latest`, `poetry update`, `cargo update`) pull new versions without the checks or the 72-hour cooldown. The hook stops them only with `hook-updates` on.
- **Package-manager config is mostly not read.** pkgsniff checks the public registry, or the one in `PKGSNIFF_NPM_REGISTRY`, `PKGSNIFF_PYPI_INDEX`, `--registry` or `--index-url`. It reads only the `@scope:registry=` lines of `.npmrc`, to leave private scopes alone. The package manager reads the rest of its config, and if that points somewhere else, the install can come from a different source than the one checked:
  - `.npmrc` registry settings other than scopes, `.yarnrc.yml` and `bunfig.toml`;
  - `pip.conf`, `uv.toml`, and `PIP_INDEX_URL`, `UV_INDEX_URL` and similar variables;
  - `[[tool.uv.index]]` and poetry sources;
  - `.cargo/config.toml` source replacement.

  The hook stops the agent from changing these, or setting those variables, but a repository you clone can bring them. Read them before installing anything in a repo you didn't write.
- **Python version.** The wheel check uses the active virtualenv, else `.venv`, else `python` on PATH. A virtualenv's version is read from its `pyvenv.cfg`, so a project's own Python is never run. A poetry or pipenv environment kept outside the project, or a Python that uv manages, can differ. If no version can be found, every wheel counts as installable.
- **All-new ranges.** If every version matching a range is under 72 hours old (`pkg@^5` when the only 5.x came out yesterday), that version is installed with a warning rather than blocked.
- **Slow Maven Central.** The Java edit check can make up to three 10-second requests to Maven Central in a row. If that runs past the hook's time limit (30 seconds as `pkgsniff init` sets it up, 60 in the plugin), Claude Code stops the hook and the edit goes through.
- **Other download tools.** The hook doesn't catch `cargo binstall`, `pip download` or `pip wheel`.
- **Repositories and servers:** only GitHub repositories in commands are looked up, not GitLab, Codeberg or ClawHub skills, nor marketplaces added in a settings file (`extraKnownMarketplaces`). Docker images, `deno` and remote MCP servers aren't checked, and neither are MCP configs in YAML (Continue) or VS Code's `settings.json`.
- **Hidden installs.** The hook reads commands the way an agent normally writes them. Installs hidden in variables (`$PM install x`) or scripts (`bash setup.sh`) get past it. So do manifest changes through a path held in a variable or made by a script file (`node update.js`); shell commands that name the file (`sed -i`, `echo >>`, `cp`) are blocked. `pkgsniff ci` checks what a manifest change adds once it is committed.
- **Project settings.** A project's `.pkgsniff.json` can turn checks on and raise thresholds, but turns checks off, allows packages, lowers thresholds or changes `versionCooldownHours` only after you read it and run `pkgsniff checks trust`; a changed file needs trusting again. Until then pkgsniff prints a note listing what it ignored. It can turn the hook's own checks (`hook-*`) on but never off; your user config and `PKGSNIFF_DISABLE` can. The hook blocks the agent from editing `.pkgsniff.json`, your pkgsniff config or the pkgsniff hook in any agent's hook file, from turning the plugin off, from changing the registry in package-manager config or environment variables, from running `pkgsniff checks disable`, `reset`, `trust` or `allow` (also inside `bash -c` or `eval`, or as `node .../pkgsniff/dist/cli.js`), or pkgsniff with `--disable`, `--relaxed` or another registry, and, in a command that runs pkgsniff, from changing `CLAUDECODE`, `AI_AGENT` or `PKGSNIFF_AGENT`, clearing the environment, or moving the user config with `APPDATA`, `XDG_CONFIG_HOME` or `HOME`. The hook is not a sandbox: an agent that can run any code as you can still get around it.
- **Agent mode is a hint.** pkgsniff tells an agent from environment variables, which an agent without a hook can unset. Under the Claude Code hook, a command that runs pkgsniff and changes `CLAUDECODE`, `AI_AGENT` or `PKGSNIFF_AGENT`, or clears the environment, is blocked.
- **Agents without a hook.** Agents other than the [nine with one](#other-agents) get the rules and the MCP server, but nothing enforces them: the agent decides whether to check. The GitHub Action checks what a pull request adds, whoever wrote it.
- **Java:**
  - Gradle plugins (`plugins { id(...) }`, from the Gradle Plugin Portal) aren't checked.
  - Repositories other than Maven Central and Google's (JitPack, company repositories) aren't checked; list private groups in `PKGSNIFF_MAVEN_PRIVATE_GROUPS`.
  - Dependencies declared inside a `<plugin>` aren't read.
- **Rust:** only crates.io is supported, not other registries, git or path dependencies. `cargo install` builds with whatever versions of the tool's dependencies Cargo picks, unless you pass `--locked`.
- **Go:** `go mod tidy`, `go build` and `go test` add the modules a project's imports need to `go.mod` without the hook seeing a name; `pkgsniff ci` and the GitHub Action check them. Go modules are checked on proxy.golang.org (the checksum database makes every proxy serve the same code). Age is the GitHub repository's creation date (else the oldest version on the proxy); there are no download counts, so lookalikes of about 520 popular modules only warn; a version the module's go.mod retracts counts as yanked, and a `// Deprecated:` comment as deprecated. Modules matching `GOPRIVATE` or `GONOSUMDB` aren't checked or sent to OSV.dev. Version times are commit times, which an author can set back.
- **Not supported:** conda and NuGet.
