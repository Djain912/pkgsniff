# Changelog

All notable changes to pkgsniff are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.1] - 2026-12-23

### Added

- Listed in the official MCP Registry as `io.github.Djain912/pkgsniff`: `package.json` has the `mcpName` the registry checks, and `server.json` describes the server (`npx -y pkgsniff mcp`, stdio).
- Website guides on typosquatting on npm and PyPI, and on the pip package names for Python imports such as `cv2`, `sklearn` and `PIL`.

## [0.3.0] - 2026-12-21

Upgrading: if your project's `.pkgsniff.json` turns checks off, read it and run `pkgsniff checks trust` in the project once. Until then those checks stay on.

### Security

- A project's `.pkgsniff.json` turns checks off only after you trust it with the new `pkgsniff checks trust`. A cloned repository could ship one that turned the checks off, which then applied to the pkgsniff command the hook told the agent to run. Turning checks on needs no trust; a changed file needs trusting again; `pkgsniff checks disable` keeps a trusted file trusted. Until then install and check say which turn-offs are ignored.
- The hook blocks installs it can't check, instead of letting them through: `-r`/`--requirement` with a file other than `requirements*.txt` (whose changes it checks), and packages from a URL or git repository (`pip install git+...`, `npm install github:user/repo`, `pip install -e git+...`, `uv run --with git+...`, `cargo add --git`). The `pkgsniff` command refuses the same `-r` and `-e` values. Local paths still pass.
- The hook blocks manifest edits that add a source it can't check: a git or URL dependency, another index (`[[tool.uv.index]]`, Poetry and Pipfile sources, `--extra-index-url` in a requirements file) or `-r` of another file.
- The hook blocks the agent from turning it off: edits to `.claude/settings.json` and `.claude/settings.local.json` that remove the pkgsniff hook, turn the plugin off or set `disableAllHooks`, and `claude plugin disable pkgsniff`.
- The hook blocks the agent from changing the registry in `.yarnrc.yml`, `bunfig.toml`, `uv.toml` and `.cargo/config.toml` (as it did for `.npmrc` and `pip.conf`), from `poetry source add`, and from setting `NPM_CONFIG_REGISTRY`, `PIP_INDEX_URL`, `PIP_EXTRA_INDEX_URL`, `UV_INDEX_URL`, `UV_DEFAULT_INDEX` and similar variables.
- A dependency that can't be checked because of an unexpected error now blocks, like a registry error, instead of passing.
- A redirect from HTTPS to plain HTTP is refused.
- Registry keys such as `constructor` or `__proto__` can no longer pass for a dist-tag or version.

### Fixed

- Input the hook can't read as JSON is reported as a hook error (exit 1) instead of failing in the edit check (exit 2).
- The hook no longer takes reading a settings file (`cat .pkgsniff.json 2>/dev/null`, `sed -n`, `Get-Content`) for writing it.

### Added

- Website guides for the MCP server and the GitHub Action, a comparison with npm audit, Dependabot, Socket and Snyk, and `llms-full.txt`, a complete reference for AI assistants.

## [0.2.8] - 2026-12-20

### Security

- `pkgsniff audit` now sends only packages whose lockfile records a verified public registry source to OSV.dev. Private-registry, git, file, URL and source-less entries are skipped, reported in text and JSON (`sourceSkipped`), and never leave the machine. Public sources require HTTPS, an exact public host, no credentials or nonstandard port, and (for npm) a `/-/` tarball path.
- HTTP responses are capped at 32 MiB on the wire and 256 MiB after decompression. Oversized bodies and gzip bombs are rejected and the connection is destroyed.
- The GitHub Action installs its pinned pkgsniff from `https://registry.npmjs.org/` in an empty temporary directory with empty npm config files, its own cache and install scripts off. A pull request's `.npmrc` can no longer redirect the action's own copy of pkgsniff. The runner's proxy and certificate settings are kept.
- The Claude Code hook's fast prefilter now parses JSON safely, reads quoted and escaped commands the way the shell does, and passes malformed events that mention manifests or settings to the full hook instead of skipping them.
- `pkgsniff npx`, `pnpm dlx`, `yarn dlx`, `bunx`, `uvx` and `pipx` fail closed on unsupported flags and pin every package, including packages named with attached flags, `-w`/`--with` or `--with-executables-from`, while preserving `--no`.

### Fixed

- An audit now uses its 30-second batch timeout for OSV.dev instead of being capped to the 10-second per-check timeout.
- `package-lock.json` entries without a public `resolved` URL (including bundled entries) are no longer assumed to be public in `pkgsniff audit`.

### Changed

- Added `npm run test:coverage` with enforced coverage thresholds, a weekly live-test workflow, and commit-SHA pinning for GitHub Actions. Added a [threat model](docs/threat-model.md).

## [0.2.7] - 2026-12-18

### Security

- The Claude Code hook now sees installs inside shell syntax and other commands:
  - `if … then`, `for … do`, `{ … }` and PowerShell blocks
  - wrappers with options (`timeout 300`, `sudo -H`, `sudo -u bob`, `nice -n 10`, `xargs`)
  - another shell (`bash -c "…"`, `cmd /c …`, `pwsh -Command "…"`)
  - one-off tools with options before the subcommand (`npm -y exec`, `pnpm -C . dlx`, `uv -q tool run`)
  - `uv run --with`, `python -mpip`, and `corepack pnpm@9 add`
- The hook blocks the agent from loosening pkgsniff. It may not run pkgsniff with `--disable`, `--relaxed` or another registry, run `pkgsniff checks disable` or `reset`, or set `PKGSNIFF_*` variables. It may not edit `.pkgsniff.json`, your user config, or the registry in `.npmrc` and `pip.conf`. A project's `.pkgsniff.json` can turn the hook's own checks on, but no longer off.
- `pkgsniff ci --base` and the GitHub Action read `.pkgsniff.json` from the base commit, so a pull request can't turn off the checks that judge it.
- A new version that adds a dependency from a URL, git or a local path is blocked (`new-dependencies`); with `--deep`, such dependencies get a warning.
- Private package names that a new version adds as dependencies are no longer sent to OSV.dev.

### Fixed

- An incomplete answer from OSV.dev is reported as "could not ask", instead of being cached for 6 hours as "no known malware".
- Edits to `requirements/<name>.txt` go through the manifest check, like `requirements.txt`.
- `pkgsniff init` leaves a CLAUDE.md, AGENTS.md or Cursor rule alone when a `pkgsniff:start` marker has no end marker. It used to replace the user's text up to the next end marker.

## [0.2.6] - 2026-12-12

### Fixed

- The GitHub Action can be listed on the GitHub Marketplace: its description is now under the Marketplace's 125-character limit. The CLI, the hook, the MCP server and the plugin are unchanged from 0.2.5.

## [0.2.5] - 2026-12-12

### Fixed

- `pkgsniff mcp` answers every request before it exits. When a client closed stdin with a request still running (as happens when the input is piped from a file or a script), the server exited without sending that answer. Clients that keep the connection open, as MCP clients normally do, weren't affected.

## [0.2.4] - 2026-12-12

The CLI, the hook, the MCP server, the plugin and the GitHub Action are unchanged from 0.2.3.

### Changed

- The video in the README and on the website is now 32 seconds. After the checks and the Claude Code hook, it shows the four ways to use pkgsniff: the CLI, the Claude Code plugin, the MCP server (Cursor, VS Code, Windsurf, Claude Desktop, Codex) and the GitHub Action.

## [0.2.3] - 2026-12-12

pkgsniff now works as an MCP server, a Claude Code plugin and a GitHub Action, as well as on the command line.

### Added

- **MCP server.** `pkgsniff mcp` lets agents in Cursor, VS Code, Windsurf, Claude Desktop, Codex and other MCP clients check packages themselves, with three tools: `check_packages` (a verdict per package, the reasons and the exact version checked; nothing is installed), `audit_lockfiles` (locked packages in OSV.dev's known-malware list) and `list_checks`. The tools follow the project's `.pkgsniff.json` and can't turn checks off. It speaks MCP 2026-07-28 and the earlier versions (2024-11-05 to 2025-11-25), and adds no dependencies.
- **Claude Code plugin.** `/plugin marketplace add Djain912/pkgsniff`, then `/plugin install pkgsniff@pkgsniff`, sets up Claude Code for every project in one step: the hook (as `pkgsniff init` adds it), the MCP server, a `/pkgsniff:check` skill, and a `pkgsniff` command on the Bash tool's PATH. It installs its own pkgsniff from npm the first time, so nothing has to be installed first.
- **GitHub Action and `pkgsniff ci`.** `uses: Djain912/pkgsniff@v0.2.3` checks the dependencies a pull request adds to `package.json`, `pyproject.toml`, requirements files, `Pipfile`, `Cargo.toml`, `pom.xml` and Gradle files, and looks up every locked package in OSV.dev's known-malware list. A blocked package fails the job and is marked on the line that added it, and the job summary lists every package. `pkgsniff ci --base <commit>` does the same in any CI (`--all` for every declared dependency, `--json` for a report).
- `pkgsniff npm create <name>` checks the `create-<name>` package, then runs the same command at the version it checked. It also works as `npm init <name>`, `pnpm create`, `yarn create` and `bun create`. A scoped starter such as `@eslint/config` maps to `@eslint/create-config`, as in npm.
- **pipenv.** `pkgsniff pipenv install <pkg...>` checks, then runs `pipenv install` with the checked versions. Projects with a `Pipfile` or `Pipfile.lock` are detected as pipenv. The Claude Code hook blocks raw `pipenv install x` (and `pipenv update`/`upgrade` with `hook-updates` on), and checks the packages an edit adds to a `Pipfile`. `--index`, `--pre` and `--extra-pip-args` are refused; `--pypi-mirror` is checked like `--index-url`.

### Changed

- `name-similarity` now catches Python import names installed by mistake. `pip install cv2` says "Did you mean "opencv-python"?", and so do `PIL`, `yaml`, `sklearn`, `jwt`, `serial`, `fitz` and about 50 others. On PyPI these names are missing, empty placeholders or different projects. A different project under such a name (`jwt`, `serial`, `sklearn`) is blocked, or only warned with `--relaxed`. A placeholder that installs the right project (`bs4`, `dotenv`) passes. Standard-library modules get "comes with Python, nothing to install": `sqlite3` is blocked (it isn't on PyPI) and `asyncio` warns (an old backport is). A package's own dependencies are not checked for this.

### Fixed

- The Claude Code hook now blocks `npm create vite`, `npm init vite`, `pnpm create`, `yarn create` and `bun create`. Each downloads and runs a `create-*` package exactly like `npx create-vite`, which was already blocked, but these went through unchecked. A plain `npm init`, and starters from git or a local folder, still pass.

## [0.2.2] - 2026-12-11

The CLI and the Claude Code hook are unchanged from 0.2.1.

### Changed

- A new 25-second video in the README and on the website: pkgsniff as a sniffer dog that blocks a made-up name, a typosquat, known malware and a brand-new upload, then shows the 21 checks and the Claude Code hook.

## [0.2.1] - 2026-12-11

The CLI and the Claude Code hook are unchanged from 0.2.0.

### Changed

- pkgsniff has a website, [djain912.github.io/pkgsniff](https://djain912.github.io/pkgsniff/), with a 30-second video and examples. The npm page links to it.
- The README shows the new pkgsniff logo and links to the website.
- The npm description and keywords now name everything pkgsniff blocks: hallucinated, typosquatted, brand-new and malicious packages on npm, PyPI, crates.io and Maven Central.

## [0.2.0] - 2026-12-11

Many more checks, and each one can be turned on or off. `pkgsniff checks` lists them.

### Added

- **Choosing checks.** `pkgsniff checks` shows every check, whether it is on, and what set it. `pkgsniff checks enable|disable|reset <id...>` writes the project's `.pkgsniff.json` (or the user config with `--global`). `--enable`, `--disable`, `PKGSNIFF_ENABLE` and `PKGSNIFF_DISABLE` work for one run. 21 checks: 17 on by default, `size-jump`, `vulnerabilities`, `dependencies` and `hook-updates` off.
- **Known malware** (`malware`, on): every package is looked up on OSV.dev, at the same time as the registry. A version named in a malware report is blocked. If OSV.dev doesn't answer within 6 seconds, the other checks decide.
- **Known vulnerabilities** (`vulnerabilities`, off): lists advisories for the exact version, with fixed versions; critical ones block.
- **Signs of a hijacked release**, compared with the version before: newly added install code (blocks), lost provenance (warns), a new npm publisher and a release after a long silence (notes), suspicious version numbers like `99.0.0` (warns, blocks on packages with one or two releases), and a release 10 times bigger (`size-jump`, off). Two or more of the first four together block when one is new install code or lost provenance; a new publisher after a long silence alone only warns, as new maintainers revive packages that way too.
- **Dependencies:** dependencies a version adds are checked too (`new-dependencies`, on). `--deep` checks every direct dependency.
- **Private names:** list your internal names in `.pkgsniff.json` (`privateNames`); one that exists on the public registry is blocked (dependency confusion). npm scopes `.npmrc` sends to another registry are skipped.
- **Better lookalike detection:** look-alike letters (`rn` for `m`, `0` for `o`), added words (`lodash-utils`), reordered words, dropped npm scopes, and typos of the 10,000 most used npm packages (5,000 PyPI, 3,000 crates). Missing packages get a "did you mean" from the same lists.
- **One-off tools:** `pkgsniff npx`, `pnpm dlx`, `yarn dlx`, `bunx`, `npm exec`, `uvx`, `uv tool install`, `pipx run` and `pipx install` check the package, then run the same command at the checked version.
- **`pkgsniff audit`** looks up every package in `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `uv.lock`, `poetry.lock`, `Pipfile.lock`, `requirements*.txt` or `Cargo.lock` on OSV.dev.
- **The Claude Code hook** now also blocks `npx`, `uvx` and the other one-off tools (`hook-run-tools`), checks the dependencies an edit adds to `package.json`, `pyproject.toml`, requirements files and `Cargo.toml` (`hook-manifest-edits`), and, when turned on, blocks `npm update`, `cargo update` and similar (`hook-updates`). It follows the project's `.pkgsniff.json`.

### Changed

- The 72-hour version cooldown is its own check (`cooldown`), separate from the package age check.
- `pkgsniff init` registers the hook for Edit, Write and MultiEdit in every project, not only Java ones.
- The cache format changed; old entries are ignored and refetched once.

### Fixed

- A package on the popular-names list no longer counts as unknown when npm's downloads API or pypistats.org is rate-limited or down. Before, `sqlite3`, `argon2` and `canvas` were blocked for their install scripts when that happened.
- When the downloads API fails, a count cached in the last 30 days is used instead of "unknown".
- Checking many packages at once looks up 16 at a time. Checking 150 at once timed out on the big npm registry documents.

### Performance

- A first check takes 0.4–0.55 s longer with the `malware` check on, which is OSV.dev's response time; the answer is kept for 6 hours. Cached checks are as fast as before. `pkgsniff checks disable malware` brings first checks back to 0.1.x speed.


## [0.1.1] - 2026-12-07

### Added

- A 30-second video at the top of the README that shows what pkgsniff does.

## [0.1.0] - 2026-12-07

First release.

### Added

- Checks for npm, PyPI, crates.io and Maven Central (plus Google's Maven repository) before install. Five checks: the name exists, package age, popularity, install-time code, and lookalike names.
- Installs through npm, pnpm, yarn, bun, pip, uv, poetry and cargo, using the exact versions that were checked. `pkgsniff maven add` and `pkgsniff gradle add` print the dependency to add.
- A 72-hour version cooldown that holds back brand-new releases of existing packages.
- Detection of the project's package manager from its files.
- `pkgsniff init`, which writes agent rules to `CLAUDE.md`, `AGENTS.md` and `.cursor/rules/pkgsniff.mdc`, and adds a Claude Code `PreToolUse` hook.
- `pkgsniff hook claude`, which blocks shell commands that install without pkgsniff (Bash and PowerShell). In Maven and Gradle projects it also checks edits to build files.
- `--strict`, `--relaxed`, `--json`, `--dry-run` and `--no-cache`.
- A registry cache, revalidated with ETags after 24 hours. `pkgsniff cache dir` and `pkgsniff cache clear` manage it.

[Unreleased]: https://github.com/Djain912/pkgsniff/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/Djain912/pkgsniff/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Djain912/pkgsniff/compare/v0.2.8...v0.3.0
[0.2.8]: https://github.com/Djain912/pkgsniff/compare/v0.2.7...v0.2.8
[0.2.7]: https://github.com/Djain912/pkgsniff/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/Djain912/pkgsniff/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/Djain912/pkgsniff/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/Djain912/pkgsniff/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/Djain912/pkgsniff/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/Djain912/pkgsniff/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Djain912/pkgsniff/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Djain912/pkgsniff/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/Djain912/pkgsniff/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Djain912/pkgsniff/releases/tag/v0.1.0
