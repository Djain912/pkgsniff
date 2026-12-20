# Contributing to pkgsniff

Thanks for helping. Bug reports, wrongly blocked packages, missed bad packages, docs fixes and code are all welcome.

## Reporting

- **A way to get a package past pkgsniff unchecked** is a security issue. Report it privately as described in [SECURITY.md](SECURITY.md), not in a public issue.
- **A wrong verdict** means a good package was blocked or a bad one passed. Use the "Wrong verdict" issue template. Include the exact command and the full output, or the `--json` report.
- **Bugs and ideas:** use the other issue templates.

## Setup

You need Node.js 22.12 or newer to develop: the test runner needs it, although the published CLI runs on 20.3+. Git is also needed.

```sh
git clone https://github.com/Djain912/pkgsniff.git
cd pkgsniff
npm install
npm run build
npm link          # optional: puts your build of `pkgsniff` on your PATH
```

| Command | What it does |
|---|---|
| `npm test` | Runs the tests (vitest). No network: registry answers come from fixtures in `test/fixtures` and `test/helpers.ts`. `test/every-check.test.ts` runs each check on, off and quiet, and fails when a check has no case there |
| `npm run test:coverage` | Runs the tests with V8 coverage and enforces the thresholds in `vitest.config.ts` |
| `npm run test:live` | Builds, then runs `test/live` against the real registries and OSV.dev (about 40 s): every check on real packages, the hook, `audit`, and a sweep of popular packages that must not be blocked. Run it after changing a check |
| `npm run typecheck` | Type-checks `src` and `test` |
| `npm run build` | Compiles `src` to `dist` (also runs automatically before `npm pack`/`npm publish`) |
| `node dist/cli.js <args>` | Runs your build without linking it |

CI runs the typecheck, tests, coverage and build on Linux, macOS and Windows with Node 22 and 24. It also smoke-tests the packed CLI on Node 20.3. A weekly workflow runs the live tests against the real services; run `npm run test:live` locally after changing a check or registry adapter.

## Pull requests

1. Open an issue first for anything bigger than a small fix, so we can agree on the approach.
2. Keep each pull request to one change, and add or update tests for it.
3. Make sure `npm run typecheck` and `npm test` pass.
4. If the change is visible to users, update the README or the files in `docs/`, and add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).

Some guidelines for the code:
- **Fail closed.** If a registry can't answer or an argument can't be read, block rather than allow.
- **Keep the hook fast.** `pkgsniff hook claude` runs before every shell command an agent makes. `src/cli.ts` and `src/hook/prefilter.ts` load as little as possible, so don't add imports there.
- **No new runtime dependencies** without discussing it first. pkgsniff is a security tool, and it has one dependency (`semver`).
- **Tests don't touch the network.** Add a fixture instead.

## Project layout

| Path | What's there |
|---|---|
| `src/cli.ts` | Entry point, kept small so the hook starts fast |
| `src/main.ts`, `src/args.ts`, `src/detect.ts` | Command line, argument parsing, project detection |
| `src/checks.ts` | The five checks and `DEFAULT_POLICY` (thresholds) |
| `src/similarity.ts`, `src/data/` | Name distance for lookalikes, and the popular names per registry they're compared with |
| `src/guard.ts` | Runs the checks per package |
| `src/report.ts`, `src/install.ts` | Output, and handing off to the package manager |
| `src/adapters/npm.ts`, `pypi.ts`, `crates.ts`, `maven.ts` | Registry lookups and version resolution per ecosystem |
| `src/adapters/pep440.ts`, `maven-version.ts`, `crate-spec.ts` | Python's version rules, Maven's version ordering, crate names and Cargo requirements |
| `src/adapters/shared.ts` | Fetching, caching and the version cooldown, shared by all adapters |
| `src/http.ts`, `src/cache.ts` | The small HTTPS client, and the on-disk cache |
| `src/semver.ts`, `src/toml.ts`, `src/rust.ts`, `src/python.ts` | semver (loaded on first call), a small TOML reader, the project's Rust and Python versions |
| `src/hook/` | The Claude Code hook. `prefilter.ts` is the cheap pre-check every tool call gets. `raw-installs.ts` finds installs in shell commands. `build-files.ts` reads Maven and Gradle dependencies, and `edits.ts` works out what an edit adds |
| `src/init/` | Rule templates and the file changes `pkgsniff init` makes |
| `test/` | Tests and fixtures |
| `docs/` | Detailed docs linked from the README |

To add an ecosystem, implement `EcosystemAdapter` in `src/types.ts` and add its package managers to `CLIENTS` there.

## Releasing (maintainers)

1. Update the version in `package.json` and `package-lock.json` (`npm version <patch|minor|major> --no-git-tag-version`). Move the "Unreleased" notes in `CHANGELOG.md` under the new version.
2. Commit, then create a GitHub release with the tag `v<version>`, such as `v0.2.0`.
3. The [release workflow](.github/workflows/release.yml) checks that the tag matches `package.json`. It then tests, builds and publishes to npm with provenance.

The workflow needs one of these on npm's side:
- trusted publishing set up for this repository and `release.yml`;
- an `NPM_TOKEN` repository secret.

The first publish of a new package name has to be done by hand with `npm publish`.

## Code of conduct

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
