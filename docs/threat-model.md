# Threat model

This is what pkgsniff defends against, what it trusts, and what it deliberately leaves to other tools. It covers the CLI, the Claude Code hook and plugin, the MCP server, the GitHub Action and the release process.

## Assets

- The user's machine and the project being installed into. A bad package usually gets code execution through install scripts, a build step, or the program the user runs next.
- The integrity of the project's lockfile and the exact versions pkgsniff reports as checked.
- Package names and versions that may be private. They should not be sent anywhere they don't need to go.
- The npm publish token, OIDC identity and provenance of a pkgsniff release.
- The user's trust that a block means "not installed" and a pass means "checked before install".

## Trust boundaries

```
agent, user, pull request
        |
        v
 CLI / hook / MCP / Action  --->  registry metadata, OSV.dev
        |                              (untrusted input)
        v
 package manager  --->  package archives, build and install scripts
        (untrusted input)
```

- **Input is untrusted:** package specs, manifests, lockfiles, registry answers, OSV records, archives, hook events, terminal output and the files in a pull request.
- **The local Node.js, npm/pnpm/yarn/bun, pip/uv/poetry, cargo, Maven/Gradle and gem/bundle are trusted.** pkgsniff checks packages, not the tools that install them.
- **The public registry is trusted to identify packages, but not to be correct or benign.** Its metadata is validated and size-limited, and its source URLs are checked before a lockfile package is audited.
- **The pkgsniff package on npm is trusted after download.** The GitHub Action reduces the ways a pull request can redirect that download.

## Adversaries

| Adversary | Capability | Main controls |
|---|---|---|
| Package author or hijacked maintainer | Publishes malware, a typosquat, a hallucinated name, or a malicious new version | Existence, age, download, install-script, lookalike, malware, provenance and dependency checks; 72-hour cooldown; exact-version install |
| AI agent | Invents a package name, installs directly, runs a one-off tool, or edits a manifest | The agent hooks (Claude Code, its plugin, and with `init --agent` Codex, Copilot, Cursor, Gemini CLI, Devin, Windsurf, Cline and OpenCode), rules, MCP tools and the GitHub Action; agent mode, in which warnings block |
| Pull request author | Changes code, manifests, lockfiles, `.npmrc`, npm config or the project config | Checks read from the base commit in `ci --base` and the Action; the Action downloads its runner from public npm with isolated config and cache; base config cannot be used to turn off the checks judging the pull request |
| Registry or OSV.dev attacker | Returns crafted metadata, oversized or compressed answers, redirects, or false negatives | Strict JSON shapes, HTTPS public-source checks for audit, request and response limits, decompression limits, timeouts, cache validation |
| Local attacker or malicious project | Changes `.pkgsniff.json`, `.npmrc`, `pip.conf`, Claude Code's settings, a hook event or a cached answer | A project's `.pkgsniff.json` turns checks off, allows packages, lowers thresholds or changes the cooldown only once the user trusts its content; hook blocks agents from editing pkgsniff settings, the hook in Claude Code's settings, registry config and registry environment variables; project config cannot turn off hook checks; cache files are validated before use |
| Network attacker | Intercepts or tampers with traffic | TLS to public services; no plaintext public registry source is accepted by the audit; no telemetry |

pkgsniff is not designed to stop a compromised npm/GitHub account, a compromised release runner, a malicious Node.js runtime, a compromised package manager, or an attacker who can already execute code as the user. Those are outside its trust boundary.

## Security properties

- **No install before a check.** The CLI checks the packages named, then invokes the real package manager with the exact versions it checked. A block installs nothing.
- **Registry failure blocks.** If a registry cannot answer or gives an answer pkgsniff cannot read, the package is blocked. An HTTP 429, 500, 502, 503 or 504, or a connection that fails before the registry answers, is tried once more within the same 10-second limit first. OSV.dev is the exception: its optional malware lookup gives up after 6 seconds and the other checks decide, with the failure shown to the user; with `--strict` the package is blocked.
- **Checking runs no project code.** The Python version that picks wheels is read from a virtualenv's `pyvenv.cfg`, not by running the project's `.venv` Python. Python on PATH, `rustc` and `git` are started from the home folder, so a program or `rust-toolchain.toml` in the project's folder can't take their place.
- **Private data stays local where possible.** Names configured as private are not sent to OSV.dev. `pkgsniff audit` sends only packages whose lockfile records a public registry source; private, git, file, URL and source-less entries are skipped and counted.
- **Source checks are strict.** Public npm tarballs must be HTTPS on `registry.npmjs.org` or `registry.yarnpkg.com`, with no credentials, nonstandard port or spoofed host, and a `/-/` tarball path. PyPI sources are limited to PyPI's known hosts; crates, Maven and RubyGems use their public registries.
- **HTTPS stays HTTPS.** A redirect from HTTPS to plain HTTP is refused.
- **Downloads are bounded.** Responses are capped before and after decompression, aborted on timeout, and destroyed when over the limit.
- **The hook fails closed.** Commands it cannot parse, hook input it cannot read that might hold an install, settings edits, registry changes and attempts to loosen pkgsniff are passed to the full hook or blocked rather than allowed. If the plugin cannot download pkgsniff, it blocks the commands and edits pkgsniff's hook would check. One limit is Claude Code's: a hook that runs past its time limit (30 seconds as `pkgsniff init` sets it up, 60 in the plugin) is stopped, and the command runs.
- **Warnings block for agents.** When pkgsniff detects an AI agent from the variables agents set (or `PKGSNIFF_AGENT=1`), warnings block in the CLI's install, check and one-off tool commands, the Claude Code hook's edit checks and the MCP `check_packages` tool. Detection is a hint: an agent without a hook can unset the variables. The Claude Code hook blocks a command that runs pkgsniff and changes `CLAUDECODE`, `AI_AGENT` or `PKGSNIFF_AGENT` or clears the environment, and one that runs `pkgsniff checks allow`.
- **The Action is isolated from the pull request.** It installs the action's own pkgsniff version from `https://registry.npmjs.org/` in an empty temporary directory, with empty user and global npm config, a fresh cache and scripts off. It then runs that copy against the project. The runner's proxy and certificate settings are kept: a pull request can't set them.
- **Data is minimized.** There is no telemetry and no pkgsniff server. Package names and versions go to the registry being checked and, unless private, OSV.dev. Registry answers are cached locally.
- **Releases.** The release workflow checks the tag against `package.json`, uses least-privilege workflow permissions, and publishes with npm provenance through OIDC. Versions published by hand, which includes every version up to 0.5.0, have no provenance attestation; `npm view pkgsniff@<version> dist.attestations` shows whether one does.

## Residual risks and limitations

- A package can change after it is checked. pkgsniff pins the version, but it does not reproduce the package manager's full integrity and resolution rules.
- The package manager can read configuration pkgsniff does not read, such as most `.npmrc` settings, `pip.conf`, uv and poetry sources, and Cargo source replacement. A restore can therefore install from a source that was not checked. The hook blocks an agent from changing the common ones, but it is not a sandbox.
- The hook understands commands written in the usual forms. Installs hidden in command substitution, variables or script files, or a manifest written by a script file (`node update.js`), can get past it.
- A project's `.pkgsniff.json` can turn checks on and raise thresholds freely, except `versionCooldownHours`, since a longer cooldown installs older versions. Turning checks off, allowing packages, lowering thresholds and changing the cooldown wait for `pkgsniff checks trust` on its exact content (a SHA-256 kept next to the user config). It cannot turn off the hook's own checks. `pkgsniff ci` with `--base` reads the base commit's file, which the merged history already vouches for.
- An `allow` entry turns off age, popularity, install-scripts, name-similarity or deprecation for every version of that package, so a later bad release of it is judged without them. It cannot turn off the cooldown, the hijacked-release signs, or the existence, malware, vulnerability, private-name or dependency checks. Allowing `age` also quiets the cooldown while the package is younger than `minPackageAgeDays`, as the age block would; newer versions are still held back.
- The hook guards the settings that keep it running, and blocks uninstalling pkgsniff with a package manager, but not the code: an agent that patches the installed pkgsniff or the plugin's files, or runs its own script, gets past it.
- OSV.dev can be down, rate-limited, or missing a newly published malware record. The malware check then reports that it could not ask; the other checks still run, and the package is blocked when an AI agent is installing or with `--strict`.
- MCP clients are advisory: the agent decides whether to call the MCP tools. The agent hooks and the GitHub Action enforce at their points. Each agent's hook runs only where that agent runs it: Codex needs the user to trust it (`/hooks`), Gemini CLI needs a trusted folder, Cline's CLI skips hooks in yolo mode, and Cursor's hook sees shell commands only. Where `pkgsniff` is missing or fails, Claude Code, Codex, Gemini CLI, Windsurf and Cline run the command anyway; Copilot, Cursor and Devin (as `init` sets them up) and the OpenCode plugin block it.
- Hidden text in agents' instruction files (`hook-hidden-text`) is found by the characters that hide it: zero-width characters, Unicode tag characters, bidirectional controls and variation selectors that hide bytes. The hook checks what the Edit and Write tools write; a shell command that writes the file is caught by `pkgsniff ci` once committed. Instructions written in plain view, or hidden with HTML comments or Markdown that doesn't render, are not judged: telling a harmful instruction from a normal one is not something a deterministic check does reliably.
- Private registries and ecosystems pkgsniff does not support are out of scope. Git and URL installs are not checked: the hook blocks an agent's, and leaves the user's own to them. See the limitations in [README](../README.md#limitations) and [docs/agents.md](agents.md#limitations).

## Reporting

A way to get a package installed without the documented checks, to make pkgsniff run code, to leak private names, or to bypass the Action's isolation is a security issue. Report it privately as described in [SECURITY.md](../SECURITY.md).
