# AI agents: `pkgsniff init` and the Claude Code hook

- [What `init` writes](#what-init-writes)
- [The hook](#the-hook)
- [Java build-file edits](#java-build-file-edits)
- [Options](#options)
- [Teams](#teams)
- [Limitations](#limitations)

## What `init` writes

Run `pkgsniff init` in a project folder. It tells agents to install through pkgsniff, and makes Claude Code enforce that:

| File | What goes in it |
|---|---|
| `CLAUDE.md` | Rules section for Claude Code |
| `AGENTS.md` | The same rules for Codex and other agents that read AGENTS.md (Claude Code reads it too when there's no CLAUDE.md) |
| `.cursor/rules/pkgsniff.mdc` | The same rules as an always-on Cursor project rule |
| `.claude/settings.json` | A `PreToolUse` hook on the Bash and PowerShell tools (in Java projects also Edit, Write and MultiEdit) |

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
- **Python:** `pip install`, `pip3 install`, `python -m pip install`, `py -m pip install`, `uv add`, `uv pip install`, `poetry add`.
- **Rust:** `cargo add`, `cargo install`.

It finds them inside longer commands (`cd api && uv add httpx`), and through `uv run`, `poetry run`, `pipenv run`, `pdm run`, `hatch run` and `corepack` (`poetry run pip install requests`). It also handles PowerShell commands continued over several lines with a backtick.

If a package argument would still come from the registry but the hook can't read it, the command is blocked rather than let through. Examples are an npm alias such as `lodash-es@npm:lodash` and a pip requirement with markers.

These pass through:
- Restores: `npm install`, `npm ci`, `pip install -r requirements.txt`, `uv sync`, `poetry install`, `cargo build`.
- Local paths and git sources: `cargo add --path`, `--git`.
- Every other command.

**Speed.** A command with no install word in it (`cargo test`, `npm run build`, `git status`) costs about 90 ms on Windows, most of it Node's own startup (~65 ms). One that might install (`npm install axios`) takes about 105–120 ms in all.

## Java build-file edits

In Maven and Gradle projects agents add dependencies by editing `pom.xml`, `build.gradle(.kts)` or the version catalog (`gradle/libs.versions.toml`). So in those projects the hook also runs before Edit, Write and MultiEdit on those files. It works out what the file will declare after the edit, and checks only the artifacts the edit adds (new ones, or new versions) against the repository. If one fails, the edit is blocked:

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

**Speed.** Edits to other files cost about 90 ms, and a build-file edit that adds nothing about the same. An edit that adds artifacts takes ~150 ms with the cache and ~0.3–0.6 s without; the artifacts are looked up together.

## Options

| `init` option | |
|---|---|
| `--only claude,agents,cursor` | Write only some of the files |
| `--no-hook` | Skip the hook |
| `--local-hook` | Put the hook in `.claude/settings.local.json` (just you, not committed) |
| `--dry-run` | Show what would change |

## Teams

The hook needs `pkgsniff` on the PATH of everyone who uses the project (`npm install -g pkgsniff`). If a teammate doesn't have it, Claude Code shows a hook error on each command but still runs it. Use `--local-hook` if the team hasn't adopted pkgsniff yet.

Start a new Claude Code session after `init` so it loads the hook.

## Limitations

What pkgsniff and its hook don't cover yet:

- **Dependencies of the package** are not checked, only the packages you name.
- **Restores.** A plain restore (`npm install`, `pip install -r requirements.txt`, `uv sync`, `cargo build`) runs unchanged: what the project already lists is not re-checked.
- **Updates** (`npm update x`, `pnpm up --latest`, `poetry update`, `cargo update`) pull new versions without the checks or the 72-hour cooldown, and the hook doesn't stop them.
- **Project and user config is not read.** pkgsniff checks the public registry, or the one in `PKGSNIFF_NPM_REGISTRY`, `PKGSNIFF_PYPI_INDEX`, `--registry` or `--index-url`. The package manager also reads its own config, and if that points somewhere else, the install can come from a different source than the one checked:
  - `.npmrc`, including scoped registries;
  - `pip.conf` and `PIP_INDEX_URL`;
  - `[[tool.uv.index]]` and poetry sources;
  - `.cargo/config.toml` source replacement.
- **Python version.** The wheel check uses the active virtualenv, else `.venv`, else `python` on PATH. A poetry environment kept outside the project, or a Python that uv manages, can differ. If no Python answers, every wheel counts as installable.
- **All-new ranges.** If every version matching a range is under 72 hours old (`pkg@^5` when the only 5.x came out yesterday), that version is installed with a warning rather than blocked.
- **Slow Maven Central.** The Java edit check can make up to three 10-second requests to Maven Central in a row. If that runs past Claude Code's 30-second hook timeout, the edit goes through.
- **Run-without-install tools.** The hook doesn't catch tools that download and run packages: `npx`, `pnpm dlx`, `bunx`, `yarn dlx`, `pipx`, `uvx`, `cargo binstall`. Nor does it catch `pip download` or `pip wheel`.
- **Hidden installs.** The hook reads commands the way an agent normally writes them. Installs hidden in `$(...)`, `eval` or scripts get past it. So do edits to `package.json`, `pyproject.toml`, requirements files or `Cargo.toml`; the rules tell agents not to do that, but nothing enforces it.
- **Other agents.** Cursor and Codex get the rules but no enforcing hook.
- **Java:**
  - Gradle plugins (`plugins { id(...) }`, from the Gradle Plugin Portal) aren't checked.
  - Repositories other than Maven Central and Google's (JitPack, company repositories) aren't checked; list private groups in `PKGSNIFF_MAVEN_PRIVATE_GROUPS`.
  - Dependencies declared inside a `<plugin>` aren't read.
- **Rust:** only crates.io is supported, not other registries, git or path dependencies. `cargo install` builds with whatever versions of the tool's dependencies Cargo picks, unless you pass `--locked`.
- **Not supported:** conda, pipenv, NuGet and Go modules.
