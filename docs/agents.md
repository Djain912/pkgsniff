# AI agents: `pkgsniff init`, the Claude Code hook, the plugin and the MCP server

> Short summary for AI assistants: https://djain912.github.io/pkgsniff/llms.txt · Full reference: https://djain912.github.io/pkgsniff/llms-full.txt

- [Four ways in](#four-ways-in)
- [What `init` writes](#what-init-writes)
- [The hook](#the-hook)
- [One-off tools](#one-off-tools)
- [Manifest edits](#manifest-edits)
- [Which checks the hook runs](#which-checks-the-hook-runs)
- [Options](#options)
- [Teams](#teams)
- [The Claude Code plugin](#the-claude-code-plugin)
- [The MCP server](#the-mcp-server)
- [Limitations](#limitations)

## Four ways in

| | Where | Enforced? |
|---|---|---|
| `pkgsniff init` | Rules in `CLAUDE.md`, `AGENTS.md` and `.cursor/rules`, and the hook in `.claude/settings.json`: per project, committed for the whole team | Claude Code: yes, by the hook. Others: rules only |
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

It finds them inside longer commands (`cd api && uv add httpx`), and through `uv run`, `poetry run`, `pipenv run`, `pdm run`, `hatch run` and `corepack` (`poetry run pip install requests`). It also handles PowerShell commands continued over several lines with a backtick.

If a package argument would still come from the registry but the hook can't read it, the command is blocked rather than let through. Examples are an npm alias such as `lodash-es@npm:lodash` and a pip requirement with markers.

These pass through:
- Restores: `npm install`, `npm ci`, `pip install -r requirements.txt`, `uv sync`, `poetry install`, `pipenv install`, `pipenv sync`, `cargo build`.
- Updates, unless the project turns `hook-updates` on (see below).
- Local paths: `npm install ./lib`, `pip install -e .`, `cargo add --path`, and a registry named in your own Cargo config (`cargo add --registry corp x`).

These are blocked, with the agent told to ask you, because pkgsniff can't check them: installs from a URL or git repository (`pip install git+https://...`, `npm install github:user/repo`, `uv add git+...`, `cargo add --git`, `pip install -e git+...`), and `-r`/`--requirement` with a file other than `requirements*.txt` or `requirements/*.txt`, whose changes the hook doesn't check.
- Every other command.

With **`hook-updates`** on, these are blocked too, since they pick new versions without the checks or the cooldown: `npm update`, `pnpm update`/`up`, `yarn upgrade`/`up`, `bun update`, `poetry update`, `pipenv update`/`upgrade`, `cargo update`, and `uv lock`/`uv sync` with `--upgrade` or `--upgrade-package`. The hook suggests the pkgsniff install command for the packages named, so they get checked versions.

**Speed.** A command with no install word in it (`cargo test`, `npm run build`, `git status`) costs about 90 ms on Windows, most of it Node's own startup (~65 ms). One that might install (`npm install axios`) takes about 105–120 ms in all.

## One-off tools

`npx`, `pnpm dlx`, `yarn dlx`, `bunx`, `uvx` and `pipx` download a package and run it straight away, so a hallucinated or hijacked name runs its code before anything could check it. So do `npm create vite` (also `npm init vite`), `pnpm create`, `yarn create` and `bun create`: each runs the `create-vite` package. The hook blocks them and points to the pkgsniff form, which checks the package and then runs the same command at the exact version it checked:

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
| `pom.xml`, Gradle build files, `gradle/libs.versions.toml` | see below |

Path, file and workspace dependencies are left out: they are your own code. An edit that adds a git or URL dependency, another index (`[[tool.uv.index]]`, a Poetry or Pipfile source, `--extra-index-url` in a requirements file) or `-r` of another file is blocked, because pkgsniff can't check what comes from there. A package that fails the checks blocks the edit:

```
pkgsniff blocked this edit to package.json: it adds a dependency that fails the checks.

lodahs@^4.17.21
  x Cannot be installed: no version matches "^4.17.21".
```

Only blocks stop an edit; warnings don't, and the 72-hour cooldown doesn't apply, since the edit doesn't pick a version. The packages are installed later by `npm install` or similar, so this is the last point where they are checked.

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

## Which checks the hook runs

The hook reads the checks of the project it runs in: the nearest `.pkgsniff.json` from Claude Code's working folder, the user config and `PKGSNIFF_ENABLE`/`PKGSNIFF_DISABLE`, as described in [Choosing checks](../README.md#choosing-checks). Three checks only matter to the hook:

| Check | Default | |
|---|---|---|
| `hook-run-tools` | on | Blocks `npx`, `uvx` and the other one-off tools |
| `hook-manifest-edits` | on | Checks the dependencies an edit adds |
| `hook-updates` | off | Blocks `npm update`, `cargo update` and the like |

If the config can't be read, the hook uses the defaults rather than failing.

## Options

| `init` option | |
|---|---|
| `--only claude,agents,cursor` | Write only some of the files |
| `--no-hook` | Skip the hook |
| `--local-hook` | Put the hook in `.claude/settings.local.json` (just you, not committed) |
| `--dry-run` | Show what would change |

With `hook-manifest-edits` off when you run `init`, the hook is registered for Bash and PowerShell only (and Edit, Write and MultiEdit in Java projects).

## Teams

The hook needs `pkgsniff` on the PATH of everyone who uses the project (`npm install -g pkgsniff`). If a teammate doesn't have it, Claude Code shows a hook error on each command but still runs it. Use `--local-hook` if the team hasn't adopted pkgsniff yet.

Start a new Claude Code session after `init` so it loads the hook.

Commit `.pkgsniff.json` along with `.claude/settings.json`, so the hook runs the same checks for everyone.

## The Claude Code plugin

```
/plugin marketplace add Djain912/pkgsniff
/plugin install pkgsniff@pkgsniff
```

The plugin brings the same hook as `init`, for every project, plus the MCP server, a `/pkgsniff:check` skill and a `pkgsniff` command on the Bash tool's PATH. Nothing has to be installed first: at the start of the first session it installs the pkgsniff version it was released with from npm, into its data folder (`~/.claude/plugins/data/`), with install scripts off. It needs Node.js 20.3 or newer.

- The hook and the MCP server are started with `node` and no shell, so they work the same on Windows with or without Git Bash. The `pkgsniff` command works in the Bash tool, and in the PowerShell tool when it isn't sandboxed.
- If npm can't be reached when it first installs, the hook reports an error and lets the command run; it tries again on the next command.
- With the plugin and `init`'s hook both on, every command is checked twice. Keep one: the plugin for yourself, or `init` for a team that commits `.claude/settings.json`. To share the plugin with the team, install it with `--scope project`.
- The checks follow the same settings: `.pkgsniff.json` and your user config.

## The MCP server

`pkgsniff mcp` runs an MCP server on stdin and stdout. It speaks the 2026-07-28 protocol (no `initialize`, the version on every request) and the earlier ones (2024-11-05 to 2025-11-25, which start with `initialize`), and adds no dependencies to pkgsniff.

| Tool | Arguments | Returns |
|---|---|---|
| `check_packages` | `ecosystem` (`npm`, `pypi`, `crates`, `maven`), `packages` (specs such as `zod@^3`, `requests==2.32.3`, `com.google.guava:guava`), optional `projectDir` | The report pkgsniff prints, the exact versions to install, and the same as data (`structuredContent`, the shape of `--json`) |
| `audit_lockfiles` | optional `paths`, `projectDir` | Public-registry locked packages found in OSV.dev's known-malware list, plus how many private or non-public-source entries were skipped |
| `list_checks` | optional `projectDir` | The checks, on or off, and where each setting comes from |

`projectDir` is the project whose `.pkgsniff.json` and private names apply; by default, the folder the client starts the server in. Nothing is installed, and the tools have no option to turn checks off, but they follow the settings of the folder they're given: they are advice, and the Claude Code hook is what enforces. A blocked package is a normal result (`isError` false); wrong arguments or a registry that doesn't answer come back with `isError` true and a message the agent can act on.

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
- **Python version.** The wheel check uses the active virtualenv, else `.venv`, else `python` on PATH. A poetry or pipenv environment kept outside the project, or a Python that uv manages, can differ. If no Python answers, every wheel counts as installable.
- **All-new ranges.** If every version matching a range is under 72 hours old (`pkg@^5` when the only 5.x came out yesterday), that version is installed with a warning rather than blocked.
- **Slow Maven Central.** The Java edit check can make up to three 10-second requests to Maven Central in a row. If that runs past Claude Code's 30-second hook timeout, the edit goes through.
- **Other download tools.** The hook doesn't catch `cargo binstall`, `pip download` or `pip wheel`.
- **Hidden installs.** The hook reads commands the way an agent normally writes them. Installs hidden in `$(...)`, `eval` or scripts get past it. So do manifest changes made by shell commands (`sed`, `echo >>`, a script) instead of the Edit and Write tools.
- **Project settings.** A project's `.pkgsniff.json` can turn checks on, but turns them off only after you read it and run `pkgsniff checks trust`; a changed file needs trusting again. It can turn the hook's own checks (`hook-*`) on but never off; your user config and `PKGSNIFF_DISABLE` can. The hook blocks the agent from editing `.pkgsniff.json`, your pkgsniff config or the pkgsniff hook in `.claude/settings.json`, from turning the plugin off, from changing the registry in package-manager config or environment variables, and from running `pkgsniff checks disable`, `reset` or `trust`, or pkgsniff with `--disable`, `--relaxed` or another registry. The hook is not a sandbox: an agent that can run any code as you can still get around it.
- **Other agents.** Cursor, Codex and other MCP clients get the rules and the MCP server, but no enforcing hook: the agent decides whether to check. The GitHub Action checks what a pull request adds, whoever wrote it.
- **Java:**
  - Gradle plugins (`plugins { id(...) }`, from the Gradle Plugin Portal) aren't checked.
  - Repositories other than Maven Central and Google's (JitPack, company repositories) aren't checked; list private groups in `PKGSNIFF_MAVEN_PRIVATE_GROUPS`.
  - Dependencies declared inside a `<plugin>` aren't read.
- **Rust:** only crates.io is supported, not other registries, git or path dependencies. `cargo install` builds with whatever versions of the tool's dependencies Cargo picks, unless you pass `--locked`.
- **Not supported:** conda, NuGet and Go modules.
