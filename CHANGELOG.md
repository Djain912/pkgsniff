# Changelog

All notable changes to pkgsniff are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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

[Unreleased]: https://github.com/Djain912/pkgsniff/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/Djain912/pkgsniff/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Djain912/pkgsniff/releases/tag/v0.1.0
