# Changelog

All notable changes to pkgsniff are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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

[Unreleased]: https://github.com/Djain912/pkgsniff/compare/v0.2.2...HEAD
[0.2.2]: https://github.com/Djain912/pkgsniff/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Djain912/pkgsniff/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Djain912/pkgsniff/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/Djain912/pkgsniff/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Djain912/pkgsniff/releases/tag/v0.1.0
