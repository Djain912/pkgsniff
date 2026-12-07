# pkgsniff

**Sniff out bad packages before your AI agent installs them.**

[![npm version](https://img.shields.io/npm/v/pkgsniff.svg)](https://www.npmjs.com/package/pkgsniff)
[![CI](https://github.com/Djain912/pkgsniff/actions/workflows/ci.yml/badge.svg)](https://github.com/Djain912/pkgsniff/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.3-brightgreen.svg)](package.json)

<p align="center">
  <a href="https://cdn.jsdelivr.net/gh/Djain912/pkgsniff@v0.1.1/docs/media/pkgsniff-demo.mp4">
    <img src="https://raw.githubusercontent.com/Djain912/pkgsniff/v0.1.1/docs/media/pkgsniff-demo.jpg" alt="pkgsniff in 30 seconds: an AI agent tries to install a package that doesn't exist, and pkgsniff blocks it. Click to play the video." width="820">
  </a>
  <br>
  <sub>▶ <a href="https://cdn.jsdelivr.net/gh/Djain912/pkgsniff@v0.1.1/docs/media/pkgsniff-demo.mp4"><b>Watch the 30-second video</b></a> (sound on)</sub>
</p>

AI coding agents sometimes ask for packages that don't exist, and attackers register those made-up names with malware inside ("slopsquatting"). Typosquats, brand-new uploads and hijacked releases of popular packages get installed the same way.

pkgsniff checks every package against its registry **before** it is installed and blocks the ones an agent shouldn't be installing. When everything passes, it runs the real install with the **exact versions it checked**.

```
$ pkgsniff pip install reqeusts six
pkgsniff: checked 2 pypi packages in 233 ms

BLOCK  reqeusts
       x Not found on pypi.org. The name may be hallucinated. Did you mean "requests"?

PASS   six==1.17.0
       first published 16 years ago, 226M weekly downloads, installs from a wheel

Blocked: nothing was installed.
```

- **Four registries, ten package managers:** npm, pnpm, yarn and bun; pip, uv and poetry; cargo; Maven and Gradle.
- **Five checks:** the name exists, the package isn't brand-new, people use it, it doesn't run unknown code at install time, and it isn't a lookalike of a popular name.
- **Exact versions:** installs `six==1.17.0`, not "whatever is newest a second later".
- **Version cooldown:** holds back releases less than 72 hours old, which is when hijacked versions do their damage.
- **Fails closed:** if the registry can't answer, the package is blocked.
- **Built for agents:** `pkgsniff init` writes the rules into `CLAUDE.md`, `AGENTS.md` and Cursor's rules, and adds a Claude Code hook that blocks installs which skip pkgsniff.
- **Fast:** about 0.4 s for a first check of a popular package, about 0.2 s from the cache. One runtime dependency (`semver`).

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Usage](#usage)
- [What it checks](#what-it-checks)
- [Use with AI agents](#use-with-ai-agents)
- [Options](#options)
- [Limitations](#limitations)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## Install

```sh
npm install -g pkgsniff
```

Requires Node.js 20.3 or newer. Install it globally rather than running it with `npx`: the Claude Code hook calls `pkgsniff` before every shell command, and `npx` would add seconds to each one.

From source:

```sh
git clone https://github.com/Djain912/pkgsniff.git
cd pkgsniff
npm install
npm run build
npm link        # puts `pkgsniff` on your PATH
```

## Quick start

```sh
# Check, then install the exact versions that passed
pkgsniff npm install zod
pkgsniff pip install requests
pkgsniff cargo add serde

# Only check, install nothing
pkgsniff npm check expresss

# Make the AI agents in a project install through pkgsniff
cd my-project
pkgsniff init
```

## Usage

```sh
pkgsniff npm install <pkg...> [flags]   # check, then npm install the checked versions
pkgsniff pnpm add <pkg...> [flags]      # same for pnpm, yarn and bun
pkgsniff pip install <pkg...> [flags]   # same for Python
pkgsniff uv add <pkg...>                # also: uv pip install, poetry add
pkgsniff cargo add <crate...> [flags]   # check, then cargo add the checked versions
pkgsniff cargo install <crate> [flags]  # check, then build and install a Rust tool
pkgsniff maven add <group:artifact>     # check, then print the <dependency> for pom.xml
pkgsniff gradle add <group:artifact>    # same for Gradle (Kotlin, Groovy or version catalog)
pkgsniff npm check <pkg...>             # check only (pip check, cargo check, maven check, ...)
pkgsniff install <pkg...>               # package manager detected from the project's files
pkgsniff check <pkg...>
pkgsniff init                           # set up AI agents in this project
pkgsniff cache dir | clear              # show or empty the registry cache
```

`i` and `add` work as aliases for `install`. For cargo they differ: `add` adds a dependency, `install` installs a tool. Package-manager flags such as `-D`, `-g`, `--filter web`, `-r requirements.txt`, `--group dev` and `-F serde/derive` are passed through, and `mvn` works as a name for `maven`.

Without a package manager named, pkgsniff looks at the project's files, from the current folder up to the repository root:

| Found | Uses |
|---|---|
| `package.json` | pnpm, yarn, bun or npm, from the lockfile or the `packageManager` field |
| `pyproject.toml`, `requirements.txt`, `setup.py`, `Pipfile` | uv (`uv.lock` or `[tool.uv]`), poetry (`poetry.lock` or `[tool.poetry]`), else pip |
| `Cargo.toml` | cargo |
| `build.gradle(.kts)`, `settings.gradle(.kts)` | gradle (even when there's also a `pom.xml`) |
| `pom.xml` | maven |
| More than one of the above | Nothing: name the package manager, since the same name can exist on npm, PyPI and crates.io |

## What it checks

pkgsniff doesn't scan a package's code. It looks the package up on its registry (npm, PyPI, crates.io or Maven Central) before anything is downloaded or run. It checks for the signs bad packages usually show: a name that doesn't exist, a brand-new upload, almost no users, code that runs during install, or a name copied from a popular package.

### The five checks

| # | Check | Why it matters | Blocks | Warns |
|---|---|---|---|---|
| 1 | **Does it exist?** | AI agents sometimes invent package names. Attackers register those names with malware inside ("slopsquatting"). | Not on the registry (with a "did you mean" hint), nothing installable, or taken down as malicious (npm security placeholder, PyPI quarantine) | |
| 2 | **How old is it?** | Malicious packages are usually only days old when they're caught. | Package first published less than 30 days ago | Exact version pinned that is less than 72 hours old |
| 3 | **Do people use it?** | Real, trusted packages have many users. | | Fewer than 1,000 weekly downloads (not for Maven, which publishes no counts) |
| 4 | **Does it run code at install?** | Install-time code is how most malicious packages attack: it runs on your machine the moment you install. | npm `preinstall`/`install`/`postinstall` (or an implicit node-gyp build), a Python package with no wheel for this machine (installing it runs its build code), or a crate with a build script or proc macro, on a package that isn't established | The same on an established package (180+ days old, 10k+ weekly downloads), such as esbuild or serde |
| 5 | **Is it a lookalike?** | Typosquats copy popular names: `expresss` for `express`, `reqests` for `requests`. | Close to a popular name with under 10k weekly downloads, or with downloads that couldn't be fetched | The same with 10k–100k weekly downloads; for Maven, any lookalike |

For example, a typosquat of `express`:

```
$ pkgsniff npm check expresss
pkgsniff: checked 1 npm package in 127 ms (from cache)

BLOCK  expresss@0.0.0
       first published 10 years ago, 812 weekly downloads, no install scripts
       ! Only 812 weekly downloads.
       x Name is very close to the popular package "express". Typosquats copy popular names; check which one you meant.

Blocked.
If you are an AI agent: do not install it another way (running the package manager directly, or editing package.json, pyproject.toml, requirements files, Cargo.toml, pom.xml or build.gradle). Use a well-known package you are sure exists, or ask the user.
```

### Other protections

- **Version cooldown.** When you ask for `react`, `react@^19` or `requests>=2` and the newest matching version came out less than 72 hours ago, pkgsniff installs the newest version older than that and says so. Hijacked-account attacks publish malicious versions of popular packages, and those are usually pulled within hours. The 2025 chalk/debug compromise is one example. Exact pins (`react@19.3.1`) are kept, with a warning.
- **Exact versions.** After the checks, pkgsniff installs exactly what it checked (`zod@4.6.7`, not "latest"), so nothing newer can slip in between the check and the install.
- **Fails closed.** If the registry doesn't answer, or something can't be read, the package is blocked rather than assumed safe. So is a package whose creation date is unknown, unless it is widely used.
- **Refuses risky flags.** Options that would install from somewhere other than what was checked, such as `--extra-index-url` or `--git`, are refused. See [Options](#options).
- **Deprecated and yanked versions.** Deprecated versions and yanked Python releases warn. Yanked crate versions are never picked.

### What it is not

pkgsniff is a filter for the common attacks, not a malware scanner:
- **It doesn't read the package's code.** An old, popular package that turns malicious without an install script would pass.
- **It checks only the packages you name,** not their dependencies.

See [Limitations](#limitations).

### Tuning

`--strict` makes every warning a block. `--relaxed` loosens only the install-time code rule. The thresholds live in `DEFAULT_POLICY` in [src/checks.ts](src/checks.ts). How versions are picked and where each fact comes from, per ecosystem: [docs/ecosystems.md](docs/ecosystems.md).

## Use with AI agents

Run `pkgsniff init` in a project. It tells agents to install through pkgsniff, and makes Claude Code enforce it:

| File | What goes in it |
|---|---|
| `CLAUDE.md` | Rules for Claude Code |
| `AGENTS.md` | The same rules for Codex and other agents that read AGENTS.md |
| `.cursor/rules/pkgsniff.mdc` | The same rules as an always-on Cursor rule |
| `.claude/settings.json` | A `PreToolUse` hook on Bash and PowerShell (in Java projects also Edit, Write and MultiEdit) |

Existing files keep their content: pkgsniff only adds or replaces its own section between `<!-- pkgsniff:start -->` and `<!-- pkgsniff:end -->`, and only adds its hook to `settings.json`. Running `init` again changes nothing unless the project's package managers changed.

**The hook** (`pkgsniff hook claude`) runs before every shell command Claude Code makes. If the command installs packages without pkgsniff, it blocks it and tells Claude what to run instead:

```
pkgsniff blocked this command: it installs packages without checking them first.

Instead of:  npm i -D zod
Run:         pkgsniff npm install -D zod
```

It catches installs inside longer commands (`cd api && uv add httpx`), through runners (`poetry run pip install x`, `uv run ...`, `corepack pnpm add x`) and in PowerShell. Restores such as `npm ci`, `pip install -r requirements.txt` and `uv sync` pass through. In Maven and Gradle projects it also checks edits to `pom.xml`, Gradle build files and version catalogs, and blocks an edit that adds a dependency which fails the checks. It adds about 0.1 s to a shell command.

| `init` option | |
|---|---|
| `--only claude,agents,cursor` | Write only some of the files |
| `--no-hook` | Skip the hook |
| `--local-hook` | Put the hook in `.claude/settings.local.json` (just you, not committed) |
| `--dry-run` | Show what would change |

Everyone who uses the project needs `pkgsniff` on their PATH for the hook. Start a new Claude Code session after `init` so it loads the hook. Full details: [docs/agents.md](docs/agents.md).

## Options

| Option | |
|---|---|
| `--strict` | Warnings block too |
| `--relaxed` | Looser rule for install-time code: only packages with under 1,000 weekly downloads are blocked for it (the other checks are unchanged) |
| `--json` | JSON report on stdout (the package manager's output moves to stderr) |
| `--dry-run` | Check and print the install command without running it |
| `--no-cache` | Ask the registry instead of using saved answers |

| Exit code | Meaning |
|---|---|
| 0 | Allowed (and installed, unless `check` or `--dry-run`) |
| 1 | Blocked: nothing was installed |
| 2 | Usage error |
| other | The package manager's own exit code |

| Environment variable | |
|---|---|
| `PKGSNIFF_NPM_REGISTRY` | npm registry to check (or `--registry`) |
| `PKGSNIFF_PYPI_INDEX` | Python index to check, serving PEP 691 JSON (or `--index-url`) |
| `PKGSNIFF_MAVEN_PRIVATE_GROUPS` | Maven groups from a private repository, not checked (e.g. `com.acme,org.acme`) |
| `PKGSNIFF_CACHE_DIR` | Where the cache lives |
| `NO_COLOR` | Turn off colours |

Flags that would make the package manager install from somewhere other than what pkgsniff checked are refused, however they're spelled. These include `--extra-index-url`, `--find-links`, poetry's `--source`, npm's `--userconfig` and scoped registries, and cargo's `--git`, `--path` and `--config`.

Registry answers are cached for 24 hours and then revalidated with ETags. See [docs/cache-and-performance.md](docs/cache-and-performance.md).

## Limitations

pkgsniff checks the packages you name. It doesn't cover everything:

- **Dependencies** of those packages aren't checked.
- **Restores and updates** (`npm install`, `npm ci`, `npm update`, `poetry update`, `cargo update`) run unchecked.
- **Package-manager config isn't read.** The same goes for `.npmrc` (including scoped registries), `pip.conf`/`PIP_INDEX_URL`, uv and poetry sources, and `.cargo/config.toml` source replacement. If those point somewhere else, the install can come from a different source than the one checked.
- **Run-without-install tools** aren't caught by the hook: `npx`, `pnpm dlx`, `bunx`, `yarn dlx`, `pipx`, `uvx`, `cargo binstall`.
- **The hook reads commands the way agents normally write them.** Installs hidden in `$(...)`, `eval` or scripts get past it, and so do hand edits to `package.json`, `pyproject.toml`, requirements files or `Cargo.toml`.
- **Cursor and Codex** get the rules but no enforcing hook.
- **Not supported:** private registries beyond a single configured one, Gradle plugins, JitPack, conda, pipenv, NuGet and Go modules.

The full list is in [docs/agents.md](docs/agents.md#limitations).

## Contributing

Bug reports, wrongly blocked packages, missed bad packages and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and project layout. Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

A way to get a package past pkgsniff unchecked counts as a security issue. Please report it privately as described in [SECURITY.md](SECURITY.md), not in a public issue.

## License

[MIT](LICENSE)
