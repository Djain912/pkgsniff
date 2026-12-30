# Ecosystems

How pkgsniff picks versions and where each fact comes from, per registry. For the checks themselves see the [README](../README.md#what-it-checks).

- [npm](#npm)
- [Python](#python)
- [Rust](#rust)
- [Java](#java)
- [Modes](#modes)

## npm

- **Package managers:** npm, pnpm, yarn and bun. The checked version is installed exactly (`is-number@7.0.0`), so a version published between the check and the install can't slip in.
- **Registry:** the public npm registry, or the one in `PKGSNIFF_NPM_REGISTRY` or `--registry`. Weekly downloads are only available for the public registry. npm's downloads API rate-limits bursts; when it fails, a count cached in the last 30 days is used, and names on pkgsniff's list of popular npm packages still count as widely used.
- **Install-time code:** `preinstall`, `install` and `postinstall` scripts, and the implicit `node-gyp rebuild` npm runs for a package with a `binding.gyp`.
- **Taken-down packages:** npm replaces malware with a `0.0.1-security` placeholder. pkgsniff blocks those.
- **Release history,** for the [hijacked-release signs](../README.md#signs-of-a-hijacked-release), all from the same registry document: the account that published each version (`_npmUser`), provenance (`dist.attestations`), unpacked size, install scripts and dependencies. The version compared with is the highest one below it (stable only, when the version is stable).
- **Dependencies** (`new-dependencies`, `dependencies`): `dependencies`, `optionalDependencies` and `peerDependencies`, with `npm:` aliases resolved to the real package.
- **Private scopes:** scopes that `.npmrc` (yours, and the project's) sends to another registry are not looked up. Only the `@scope:registry=` lines are read.
- **Refused flags:** `--tag`, `--before`, `--userconfig`, `--globalconfig` and scoped registries (`--@acme:registry=…`). Abbreviations npm accepts, such as `--reg`, are read as the full flag.

## Python

- **Package managers:** pip (`pip install`, `python -m pip install`), uv (`uv add`, `uv pip install`), poetry (`poetry add`) and pipenv (`pipenv install`). The checked version is installed exactly (`six==1.17.0`); pipenv writes it into the Pipfile as `six = "==1.17.0"`. `--pypi-mirror` is checked like pip's `--index-url`.
- **Picking the version pip would install.** Version specifiers follow PEP 440 (`==`, `~=`, `!=`, wildcards, pre-release rules). Releases are skipped when their `requires-python` excludes your Python, when no file installs on your platform, or when they were yanked (unless pinned with `==`). Your Python is the active virtualenv, else `.venv` in the project, else `python` on PATH.
- **Install-time code.** A package with no wheel for your machine is built from source, which runs its build code. pkgsniff checks the wheels of the version it picked.
- **Download counts.** PyPI doesn't publish them. For the 15,000 most downloaded projects they come from the [top-pypi-packages](https://hugovk.dev/top-pypi-packages/) list (PyPI's own download data from BigQuery, refreshed monthly; the 30-day count is scaled to a week), which is served from a CDN in tens of milliseconds and kept a day. Other projects are looked up on pypistats.org (last week's count), which takes most of a second, so it is asked at the same time as the list rather than after it. If neither answers within 3 seconds, a count cached in the last 30 days is used; failing that, the count is "unknown" (remembered for 10 minutes). Projects on pkgsniff's list of popular PyPI projects still count as widely used then. Any other package that builds from source can't count as established without a count, so it is blocked by default and warned with `--relaxed`.
- **Release history.** Provenance is a PEP 740 attestation on the release's files; the size is that of its files; install-time code is "no wheel for this machine". PyPI doesn't say who uploaded a release, so `new-publisher` doesn't apply. A new install-time code finding only warns, because wheels often follow a source release by a few hours.
- **Import names.** `pip install cv2`, `sklearn` or `jwt` installs the name you import, which on PyPI is missing, an empty placeholder or someone else's library. `name-similarity` knows about 60 of these and names the right project (`opencv-python`, `scikit-learn`, `pyjwt`). A different project under such a name is blocked (warned with `--relaxed`); a placeholder that depends on the right project (`bs4`, `dotenv`, `discord`) passes. Standard-library modules (`sqlite3`, `asyncio`, `uuid`) get "comes with Python": a block when the name isn't on PyPI, a warning when an old backport or another library has it. A package's own dependencies are left alone.
- **Dependencies** come from a release's `requires_dist` on pypi.org's JSON API: one request per release, kept for good, only when checking against pypi.org. Extras and URL dependencies are skipped.
- **Requirements** can be `name`, `name==1.2`, `name[extra]>=1,<2` or `name@1.2.3`. URLs, paths, archives and environment markers are refused.
- **Other indexes:** `PKGSNIFF_PYPI_INDEX` or `--index-url`. The index must serve JSON (PEP 691), as PyPI and current private indexes do.
- **Refused flags:**
  - `--extra-index-url`, `--index`, `--find-links`, poetry's `--source` and pipenv's `--extra-pip-args`, because another source can serve a different package under the same name (dependency confusion).
  - `--no-binary` and `--no-binary-package`, because they build from source after pkgsniff checked a wheel.
  - `--pre` and `--prerelease`, because the version belongs on the package.

  Other spellings pip and uv accept (`-ihttps://…`, `-fhttps://…`, `--extra-index=…`) are read the same way.

## Rust

- **Package managers:** `cargo add` (a dependency) and `cargo install` (a tool).
- **Where the facts come from.** Versions, publish times and yanks come from the crates.io index Cargo itself reads (a fast CDN, with ETags). Weekly downloads come from crates.io's API, at most 4 requests at a time as crates.io asks of API clients, and it takes about a second to answer. The 400 most downloaded crates skip that request; even the last of them gets over 8 million downloads a week. For those, the report says "one of the 400 most downloaded crates" instead of a count, and they count as established.
- **Build-time code is read from the crate itself.** crates.io doesn't say whether a crate has a build script or is a proc macro. So pkgsniff downloads the version it picked and reads its `Cargo.toml` the way Cargo would: the `build` key, else a `build.rs` in the crate's root folder, and `[lib] proc-macro`.
  - It checks the download against the index's checksum, as Cargo does, so it reads the same bytes Cargo will build.
  - File names are compared ignoring case, since on Windows and macOS a `Build.rs` is what Cargo finds.
  - The whole manifest is parsed rather than scanned, so a crafted `Cargo.toml` can't hide its build script.
  - A published version never changes, so this result is kept for good.

  Build scripts and proc macros run at build time, including when your editor runs `cargo check`.
- **Release history.** To tell whether a build script is new, pkgsniff also reads the archive of the version before, at the same time and once per version. Sizes are the archives' sizes. crates.io publishes no provenance and no uploader in the index, so those two signs don't apply. **Dependencies** come from the index: normal and build dependencies, not dev ones; renamed crates are checked under their real name, and crates from other registries are skipped.
- **Picking the version Cargo would use.** Requirements follow Cargo: `serde@1` means `^1`, and for `cargo install`, `ripgrep@14.1.0` means exactly that version. Yanked versions are skipped. Pre-releases are picked only when asked for or when there is nothing else. Like Cargo, pkgsniff prefers versions that support your Rust: the project's `rust-version` (inherited from the workspace too) for `cargo add`, else the installed `rustc`. `--ignore-rust-version` turns this off.
- **Names.** crates.io treats `serde-json` and `serde_json` as the same name; pkgsniff finds the registered spelling and installs that.
- **Pinning with `cargo add`.** Writing `serde = "=1.0.229"` into Cargo.toml would pin it forever, but a plain `"1.0.229"` would let Cargo lock a newer version than the one checked. So pkgsniff runs two commands:
  1. `cargo add serde@=1.0.229` locks the checked version.
  2. `cargo add serde@1.0.229` (or the requirement you asked for, such as `serde_json@1`) writes the normal requirement, and Cargo keeps the locked version.

  Per-crate features (`-F serde/derive`) are rewritten to match, since cargo matches them against the crate argument as written.
- **`cargo install ripgrep --version 14.1.0`** works and means `ripgrep@14.1.0`.
- **Only crates.io.** `--registry` other than `crates-io`, `--index`, `--git`, `--path` and `--config` are refused; run cargo directly for git and path dependencies.

## Java

- **Package managers:** Maven and Gradle have no command that adds a dependency. `pkgsniff maven add <groupId:artifactId>` checks the artifact and prints a `<dependency>` (`--scope test` if asked). `pkgsniff gradle add` prints one of these, depending on the project:
  - `implementation("g:a:v")` for Kotlin;
  - `implementation 'g:a:v'` for Groovy;
  - a catalog entry plus `implementation(libs.x)` when the project has `gradle/libs.versions.toml`.

  Use `--configuration testImplementation` to change the configuration. In Claude Code, the hook also checks edits to build files; see [agents.md](agents.md#java).
- **Where the facts come from.** Versions come from the artifact's `maven-metadata.xml` (with ETags). Publish times come from Maven Central's folder listing, which dates every version in one request. deps.dev has them too, but can lag behind a new release, which is exactly what the cooldown is for. If Maven Central gives no dates, the check is blocked rather than run without the age checks.
- **Google's Maven repository.** Android and other Google libraries (`androidx.*`, `com.google.android.*`, `com.google.firebase`, ...) aren't on Maven Central. pkgsniff reads Google's index of its groups (kept a day) and checks those artifacts there. For artifacts Google's repository doesn't have (`org.jetbrains.kotlin:kotlin-stdlib`), it falls back to Maven Central. Only Google publishes there, so those artifacts are checked for existence and version only.
- **Picking the version.** Versions are ordered the way Maven orders them: `1.0-rc1` < `1.0` < `1.0-sp1`, and `33.0.0-jre` > `33.0.0-android`. Without a version, pkgsniff picks the highest release that isn't a pre-release (alpha, beta, M1, RC, SNAPSHOT, ...), with the 72-hour cooldown. A version that doesn't exist is blocked with the newest real one named.
- **"Did you mean"** catches the usual mistake, a wrong groupId (`com.google.gson:gson` → `com.google.code.gson:gson`), as well as typos.
- **No download counts.** Maven repositories don't publish them. So there is no popularity check, and any lookalike name warns, including a known artifactId under another groupId.
- **No install-time code.** Maven dependencies don't run anything when downloaded. Build plugins do run during the build. They are checked like dependencies (exists, age), but not flagged as install-time code.
- **No release history.** The hijacked-release signs and the dependency checks need data Maven repositories don't publish in one place, so they don't apply. Known malware is still looked up on OSV.dev.
- **Private groups.** `PKGSNIFF_MAVEN_PRIVATE_GROUPS` (such as `com.acme,org.acme`) lists groups that come from a private repository; they are not checked.

## Modes

`--strict` and `--relaxed` change how install-time code is judged; they can't be combined.

| Package that runs code at install | `--strict` | default | `--relaxed` |
|---|---|---|---|
| Established (180+ days, 10k+ weekly downloads), such as esbuild | block | warn | note only |
| Not established, with 1k+ weekly downloads or unknown downloads (private registry) | block | block | warn |
| Fewer than 1,000 weekly downloads | block | block | block |

`--strict` also turns every other warning into a block: low downloads, deprecation, a yanked or fresh pinned version, and the warnings of the other checks (lost provenance, a version jump, a lookalike name).

`--relaxed` also makes a version that newly runs install code (`new-install-script`) warn instead of block.

Otherwise `--relaxed` changes nothing. Made-up names, packages under 30 days old and lookalike names are still blocked. The rules `init` writes tell agents to use `--relaxed` only when the user asks.

**Agent mode.** When an AI agent runs pkgsniff, warnings block, as with `--strict`, and nothing is installed. Install scripts in an established package (esbuild, serde) stay a note, since many everyday packages have them. The report says why: `(Claude Code is installing it, so warnings block)`. pkgsniff tells an agent from its environment:

| Variable | Agent |
|---|---|
| `CLAUDECODE` | Claude Code |
| `CODEX_SANDBOX`, `CODEX_THREAD_ID` | Codex |
| `GEMINI_CLI` | Gemini CLI |
| `COPILOT_CLI` | GitHub Copilot |
| `CURSOR_AGENT` | Cursor |
| `CLINE_ACTIVE` | Cline |
| `WINDSURF_CASCADE_TERMINAL` | Windsurf |
| `AI_AGENT` | any agent (Claude Code sets it too) |

`PKGSNIFF_AGENT=1` turns agent mode on and `PKGSNIFF_AGENT=0` turns it off, for a person typing in an agent's terminal (Claude Code's IDE terminal sets `CLAUDECODE`). Agent mode applies to install, check and the one-off tools (`pkgsniff npx` and the rest). The Claude Code hook's checks of manifest and build-file edits and the MCP server's `check_packages` always use it. `pkgsniff ci` and `pkgsniff audit` don't. In `--json`, `"mode"` can be `"agent"`, and `"agent"` names the agent (`null` otherwise).
