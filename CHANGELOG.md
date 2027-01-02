# Changelog

All notable changes to pkgsniff are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.1] - 2027-01-02

### Security

- When an AI agent is installing, a package is now blocked if OSV.dev can't be asked about known malware (down, rate-limited or unreachable), as it already was with `--strict`. Before, the malware check only noted that it couldn't ask and the install went ahead. A person's install still goes ahead, with the note.

### Fixed

- The cache deletes entries that haven't been written for 30 days, checking at most once a day. Before, it grew until `pkgsniff cache clear`.
- On Node.js versions that ignore `HTTPS_PROXY` and `HTTP_PROXY` (before 22.21, and 23.x to 24.4), pkgsniff now says so once, instead of every package being blocked as unreachable behind a proxy with no hint why.

## [0.5.0] - 2027-01-01

### Added

- Go modules: `pkgsniff go get <module>` and `pkgsniff go install <pkg>@<version>` check the modules on proxy.golang.org, then run go with the exact versions checked; `pkgsniff go run <pkg>@<version>` checks, then runs it; `pkgsniff go check` checks only. The checks: existence (a module the proxy refuses to serve, as it does for removed malware, is blocked), age from the GitHub repository's creation date, lookalikes of about 520 popular modules (another owner or host with the same repository name), retracted versions, `// Deprecated:` comments, the cooldown, and OSV.dev. The agent hooks catch `go get`, `go install`, `go run` and edits to `go.mod` and `go.work` (also through `go mod edit`), and stop the agent from setting `GOPROXY`, `GOPRIVATE`, `GONOSUMDB` or `GOSUMDB` (also with `go env -w`) or rewriting Go's settings files. `pkgsniff audit` reads `go.sum`; `pkgsniff ci` and the GitHub Action check what a change adds to `go.mod` and `go.sum`. Modules matching `GOPRIVATE` or `GONOSUMDB` are left alone and never sent to OSV.dev.
- Behind a company proxy, pkgsniff's requests go through `HTTPS_PROXY` or `HTTP_PROXY`, except to the hosts `NO_PROXY` lists (Node.js 22.21+ or 24.5+). Before, it connected directly, so every package was blocked as unreachable. A proxy that inspects HTTPS also needs Node's `NODE_EXTRA_CA_CERTS` or `NODE_USE_SYSTEM_CA=1`.
- A new check, `hook-hidden-text` (on): the agent hooks block an edit that adds characters people can't see (zero-width characters, Unicode tag characters, bidirectional controls, variation selectors that hide bytes) to an agent's instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, Cursor and Windsurf rules, Copilot instructions, `SKILL.md`), and `pkgsniff ci` blocks a change that adds them. AI agents read that text and people don't: the TrapDoor packages (May 2026) planted instruction files hidden this way. Emoji, flags, right-to-left text and the scripts that need joiners pass.
- `pkgsniff mcp check` checks the MCP servers, hook commands and OpenCode plugins the AI agents on this machine start: the current folder's configs and the user's (Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Codex, Gemini CLI, Copilot CLI, Cline, OpenCode, Zed). Each package gets the checks the hook gives one an agent adds, and must name an exact version; the report shows the config to write. The hook only sees servers added from now on, so ones set up before it, or by hand, were never checked, and one with no exact version runs whatever release is newest at every start.
- `pkgsniff ci` (and the GitHub Action) checks the MCP servers, hook commands and OpenCode plugins a change adds to an agent's config (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `claude_desktop_config.json`, `.claude/settings.json` and the other files the hook reads), as the hook checks an agent's edit: the package each starts gets the project's checks at its exact version, a launch with no exact version or one that starts a git or URL source is blocked, and the line is marked. A cloned repository's or a pull request's MCP servers were checked only when an agent edited them. It follows `hook-extensions`.

### Security

- The agent hooks block a shell command that writes a package manifest or build file (`echo x >> requirements.txt`, `sed -i ... package.json`, `cat > Cargo.toml`, `cp`, `mv`, `tee`, `curl -o`, `Set-Content`, a `node -e`, `python -c`, `ruby -e` or heredoc script that writes it, `bash -c`, `npm pkg set dependencies.x=1`), whose added dependencies went unchecked and were then installed by a restore such as `pip install -r requirements.txt`. The agent is told to use the Edit or Write tool, which pkgsniff checks. The hook works out which file each command writes, so commands that only read a manifest (`jq . package.json > out.json`, `cp package.json dist/`) pass, and so do `pip freeze > requirements.txt` and `uv export`. It follows `hook-manifest-edits`.
- They block uninstalling pkgsniff with npm, pnpm, yarn or bun, after which the hook `pkgsniff init` sets up fails and the agent's commands run unchecked.
- `--strict` blocks a package when OSV.dev can't be asked about known malware, instead of letting the other checks decide.
- The agent hooks block an install fed by `xargs` (`cat list | xargs pip install`, `xargs -I {} npx {}`): the packages came from its input, which pkgsniff never saw. Before, `xargs` was dropped and the bare `pip install` passed as a restore.

### Fixed

- A shell write to an MCP config is judged per command, so `cp .env.example .env && cat .mcp.json` is no longer blocked.

## [0.4.1] - 2026-12-30

### Security

- A registry redirect to another origin no longer carries the `Authorization`, `Proxy-Authorization` or `Cookie` header.
- The agent hooks block more ways around pkgsniff: an abbreviated or clustered registry flag after `pkgsniff <package manager>` (`--reg=<url>`, `-qi<url>`), `--config.registry=` for pnpm, `setx CLAUDECODE 0` (and `AI_AGENT`, `PKGSNIFF_AGENT`, through `SetEnvironmentVariable` or `reg add HKCU\Environment`), `npx pkgsniff@<an older version>`, and a quoted Windows path such as `"C:\Users\me\AppData\Roaming\npm\npm.cmd" install x`, whose backslashes were read as escapes. They also block setting `PIP_TRUSTED_HOST`, `PIP_NO_BINARY`, `UV_NO_BINARY`, `UV_INSECURE_HOST`, `npm_config_strict_ssl`, `POETRY_REPOSITORIES_<name>_URL`, `POETRY_CONFIG_FILE` or `NODE_TLS_REJECT_UNAUTHORIZED`, and writing an MCP config or an agent's settings with `truncate`, `patch`, `perl -i`, `curl -o` or `wget -O`.
- Install and one-off tool commands refuse more flags that point the package manager at another config or registry: `--config.<key>` (pnpm), `-c`/`--config` (Bun), `--use-yarnrc` (Yarn), `--config-file` and `--allow-insecure-host` (uv), and `--script-shell` (npm). `npx ../../file` is no longer taken for one of the project's own bins.
- A partial edit of `.npmrc`, `pip.conf` or another registry config is replayed against the file, so changing only the value of `registry=` is caught. An edit that changes pkgsniff's hook timeout or type in an agent's settings is blocked, and so is any edit of a settings file pkgsniff can't read. Reordering a hook's keys is not a change.
- The Copilot hook blocks a tool call whose arguments aren't valid JSON, instead of letting it run.
- `claude mcp add -e` and `claude mcp add-json` with an `env` entry that moves the registry (`npm_config_registry`, `UV_INDEX_URL`...) are blocked.
- Edits that add packages through npm `overrides`, Yarn `resolutions` or `pnpm.overrides` (including `parent>child` selectors), `[build-system] requires`, or uv's `override-dependencies` and `constraint-dependencies` are checked, and a git or URL override is blocked.
- `privateNames` patterns are matched in linear time; before, a crafted pattern in a cloned repository's `.pkgsniff.json` could hang pkgsniff. A project file you haven't trusted can add at most 1,000 names of up to 256 characters.
- TOML nested more than 64 levels deep is refused instead of overflowing the stack. The MCP server remembers at most 1,000 cancelled requests. Registry answers can't set `__proto__` on pkgsniff's objects. `pkgsniff maven add --scope` takes only Maven's scopes.
- On Windows, `cmd.exe` runs the install with delayed expansion off, so an argument such as `a!PATH!b` is passed as typed.
- `bun.lock` entries with a blank registry and `pnpm-lock.yaml` entries with only an integrity hash follow the project's default registry (`.npmrc`, `bunfig.toml`): when it is private, `pkgsniff audit` and `pkgsniff ci` skip them instead of sending their names to OSV.dev. `pkgsniff audit` also reads the `.npmrc` next to each lockfile in a monorepo. `http://rubygems.org` (plain HTTP) no longer counts as rubygems.org.

### Fixed

- `new-install-script` blocks an npm release that adds a lifecycle hook (say `preinstall`) when the release before had a different one. A hook renamed with the same command, or a changed command, is not flagged.
- `vulnerabilities` reads the severity from a CVSS v3 vector when the advisory gives no grade, so a critical hole with only a vector blocks.
- A malware report's versions are compared by the registry's rules: PyPI `2.0` is `2.0.0`.
- PyPI extras: `requests[socks]` checks the dependencies the extra pulls in, whatever case or separators the metadata uses for the extra's name.
- PyPI wheels: on Linux, musllinux wheels count only on musl and manylinux wheels only on a new enough glibc. An environment marker with an unbalanced parenthesis is no longer read as false.
- When PyPI or rubygems.org dependency metadata can't be read, `dependencies` and `new-dependencies` warn instead of passing silently.
- RubyGems: an empty file list in the wrong shape is an error, not a gem without code, and `my_extconf.rb` or `extconf_win.rb` counts as a native extension.
- npm: an empty `attestations` object is not signed provenance.
- `uvx --with "requests>=2,<3"` keeps the version range whole.

## [0.4.0] - 2026-12-30

Upgrading: older pkgsniff versions stop with "Unknown setting" on a config file that has `allow`, `thresholds` or `acceptedRisks`, or an allow entry written as an object, so upgrade everyone on a project before adding them. When an AI agent runs pkgsniff, warnings now block; if you type in an agent's terminal yourself, set `PKGSNIFF_AGENT=0`.

### Security

- The Claude Code hook blocks more ways for the agent to loosen pkgsniff: `pkgsniff checks allow`; `pkgsniff checks disable`, `reset` and `trust` with pkgsniff's flags before or inside them (`pkgsniff --json checks disable x`, `pkgsniff checks --global disable x`), which got past it before; pkgsniff run through node (`node node_modules/pkgsniff/dist/cli.js checks disable x`, also without `.js`); the action behind a flag's value, an escape, a variable or a shell (`pkgsniff --enable checks checks trust`, `pkgsniff checks \trust`, `pkgsniff checks $a`, `bash -c "pkgsniff checks trust"`); and, in a command that runs pkgsniff, changing `CLAUDECODE`, `AI_AGENT` or `PKGSNIFF_AGENT` in any way (`unset`, `env -u`, `export`, `Set-Item Env:`, quotes inside the name), clearing the environment (`env -i`), or pointing `APPDATA`, `XDG_CONFIG_HOME` or `HOME` at another user config.
- `eval "npm install x"` is blocked like `bash -c "npm install x"`. Before, it got past the hook.
- The hook matches settings files however their path is spelled: doubled separators, `.` and `..` parts, a trailing `::$DATA` or trailing dots (`C:/ProgramData/pkgsniff//policy.json`, `.claude/./settings.json`). Before, those edits got past it. It also blocks `pkgsniff checks` when a flag's value hides the action (`pkgsniff checks --reason enable allow x age`, `pkgsniff checks --enable enable trust`), moving or deleting pkgsniff's settings folders (`rm -rf /etc/pkgsniff`, `cd C:\ProgramData\pkgsniff; Set-Content policy.json ...`), and moving the folders they are in for later sessions (`setx APPDATA ...`, `[Environment]::SetEnvironmentVariable('ProgramData', ...)`, `reg add HKCU\Environment`).
- When a project's `.pkgsniff.json` can't be read, the hook leaves out that file only. Before, it fell back to the defaults, without the user's settings or the organization's policy, so a broken file in a cloned repository turned off what they turned on.
- `pkgsniff ci` run two or more folders below the repository root could read the wrong `.pkgsniff.json` at the base commit on Windows, and judge the change without it. Its output also keeps each message on one line, so text from a registry or a pull request can't start a GitHub workflow command.
- Checking a package no longer runs a program from the project. A virtualenv's Python version is read from `pyvenv.cfg` instead of running the project's `.venv` Python. Python on PATH, `rustc` and `git` (in `pkgsniff ci`) are started from the home folder, so on Windows a `python.exe`, `rustc.exe` or `git.exe` in the project's folder isn't run in their place, and rustup doesn't follow the project's `rust-toolchain.toml`.
- The Claude Code hook blocks hook input it can't read, instead of reporting an error and letting the command run.
- The hook blocks the agent from rewriting or deleting any agent's hook file, or its folder, with a shell command; from file edits that remove pkgsniff's entry, change it (its event, matcher, timeout or fail-closed setting) or turn hooks off; and from changing Cline hook scripts (the project's and `~/Documents/Cline/Hooks`) or OpenCode plugins at all. The files: the ones above, Codex's `config.toml`, Copilot's `.github/copilot/settings.json`, Devin's `.devin/config.json` and `opencode.json`. Before, only Claude Code's settings were protected.
- The agent hooks block a shell command that writes an MCP config (`echo '{...}' > .mcp.json`): the Edit and Write tools, which are checked, have to make that change. They also block an edit to an agent's settings that adds an `env` entry turning pkgsniff off or moving the registry (`PKGSNIFF_*`, `CLAUDECODE`, `npm_config_registry`, `UV_INDEX_URL`...), an MCP server whose `env` moves the registry, `bundle plugin install`, and `BUNDLE_GEMFILE` or `--gemfile` pointing at a file that isn't a Gemfile.
- An MCP server that runs `bash -c "npx -y a@1.0.0 && npx -y b"` has each command checked; before, only the first. `npx @scope/tool` is checked on the registry even when the project has a `tool` bin: npm runs the scoped package, not the local one. A `code --add-mcp` definition pkgsniff can't read is blocked when it starts a package.
- When the Claude Code plugin can't download pkgsniff, its hook blocks the commands and edits pkgsniff's hook would check, instead of letting every command run unchecked; the rest run. During a hook call the download is stopped after 25 seconds, so the download and then the check fit in the hook's 60 seconds.

### Added

- An open benchmark: [docs/benchmark.md](docs/benchmark.md) replays pkgsniff's real checks on 2,599 malicious and legitimate npm, PyPI and crates.io releases, each with the registry data as it was shortly after publishing (removed malware is not counted as caught because it is gone today). It reports recall with and without OSV.dev and without the cooldown, false alarms on popular and new packages, which checks fire, and the 14 headline incidents, which also run as regression tests. `npm run bench` scores the committed dataset; `npm run bench:collect` rebuilds it.
- `allow` in `.pkgsniff.json` or your user config turns checks off for one package: `{"allow": {"npm:left-pad": ["age"]}}`. Keys are `npm:`, `pypi:`, `crates:`, `maven:` or `rubygems:` and a name (`maven:com.google.guava:guava`); `*` works as in `privateNames`, with each registry's name rules. Only `age`, `popularity`, `install-scripts`, `name-similarity` and `deprecation` can be allowed, not the cooldown, the signs of a hijacked release, `existence`, `malware`, `vulnerabilities`, `private-names` or the dependency checks. The checks are off for every version of the package but not for its dependencies, and the report says so: "Not checked for this package: age (allowed in <file>)." Allowing `age` also quiets the cooldown while a young package has only its first release, as the age block would; its later releases still get the cooldown.
- Accepted risks: an `allow` entry can be `{"checks": [...], "reason": "...", "expires": "2027-06-30", "versions": ["1.3.0"]}`. It stops applying the day after it expires, a `versions` list limits it to those exact versions, and the report shows the reason and the date. `pkgsniff checks allow` writes them with `--reason`, `--expires <date or 90d>` and `--version`.
- `acceptedRisks` in a config file: `{"requireReason": true, "maxDays": 90}` makes every allow entry give a reason and expire within that many days (`0` turns allow entries off). The strictest file wins. Entries that break it, or expired, don't apply, and install, check and `pkgsniff checks` say so.
- An organization-wide policy file, put on each machine by an administrator: `%ProgramData%\pkgsniff\policy.json`, `/Library/Application Support/pkgsniff/policy.json` or `/etc/pkgsniff/policy.json`. The checks it turns on stay on whatever a project, the user, `PKGSNIFF_DISABLE` or `--disable` say; its thresholds are a floor; the checks it turns off are only the starting point; its private names and allow entries apply everywhere; another file's allow entry can't turn off a check it locks on with a pattern (`npm:*`). `pkgsniff checks` shows it and marks the checks it locks. The agent hooks block writing it, and changing `ProgramData` or `ALLUSERSPROFILE` for a command that runs pkgsniff.
- `pkgsniff ci --base` shows what a pull request changes in `.pkgsniff.json` files, subfolders' included, as they will be once merged: allow entries that start to apply (in the job summary and as notices on their lines), checks turned off and thresholds lowered. Entries that won't apply are warnings, and a `.pkgsniff.json` the change leaves unreadable makes the result a warning. JSON: `acceptedRisks` and `policyNotes`. `pkgsniff checks --json` adds `managed`, `notApplied`, `acceptedRisks`, and each allow entry's `reason`, `expires` and `versions`.
- `allow` takes `github:owner/repo` (and `github:owner/*`) with `age`, for a young repository you decided to fetch; a block on a repository prints the command. A private repository, seen with `GH_TOKEN`, isn't held back for its age.
- `pkgsniff checks allow <ecosystem>:<package> <check...>` adds an `allow` entry to the project's `.pkgsniff.json` (`--global`: your user config), keeping a trusted or new file trusted. To remove one, edit the file. When every warning and block on a blocked package can be allowed, the report prints the exact command, and so do the Claude Code hook's messages for manifest and build-file edits.
- `thresholds` in a config file: `minPackageAgeDays` (default 30), `versionCooldownHours` (72), `lowDownloads` (1000), `establishedAgeDays` (180), `establishedDownloads` (10000) and `lookalikeTrustedDownloads` (100000). Whole numbers, 0 or more; for each, higher is stricter.
- A project's `.pkgsniff.json` you haven't trusted can raise thresholds, as it can turn checks on, except `versionCooldownHours`: a longer cooldown installs older versions, so it waits for trust too. Its `allow` entries and lowered thresholds wait for `pkgsniff checks trust`, like the checks it turns off, and the note lists what it ignores ("loosens pkgsniff (allows npm:x; sets minPackageAgeDays to 7) ..."). Your user config always applies. `pkgsniff ci --base` trusts the base commit's file, as before.
- Agent mode: when an AI agent runs pkgsniff to install or check packages, or to run a tool such as `npx`, warnings block and nothing is installed. Install scripts in an established package (esbuild, serde) stay a note, since many everyday packages have them. The report says "(Claude Code is installing it, so warnings block)". An agent is known by `CLAUDECODE` (Claude Code), `CODEX_SANDBOX` or `CODEX_THREAD_ID` (Codex), `GEMINI_CLI`, `COPILOT_CLI` (GitHub Copilot), `CURSOR_AGENT`, `CLINE_ACTIVE`, `WINDSURF_CASCADE_TERMINAL`, or `AI_AGENT` (any agent). Not in `pkgsniff ci` or `pkgsniff audit`. The variables are a hint: an agent without the hook can unset them.
- `PKGSNIFF_AGENT=1` turns agent mode on and `PKGSNIFF_AGENT=0` off, for a person typing in an agent's terminal, such as Claude Code's IDE terminal, where `CLAUDECODE` is set.
- Hooks for other coding agents: `pkgsniff hook <agent>` reads the pre-tool event of OpenAI Codex, GitHub Copilot (CLI, cloud agent, VS Code), Cursor, Gemini CLI, Devin (Desktop and CLI), Windsurf, Cline or OpenCode and answers in that agent's format, with the Claude Code hook's checks and messages. It blocks installs, one-off tools and dependency-adding edits that skip pkgsniff (Cursor: shell commands only).
- `pkgsniff init --agent <list>` (or `--agent all`) adds the hook where each agent reads it: `.codex/hooks.json`, `.github/hooks/pkgsniff.json`, `.cursor/hooks.json`, `.gemini/settings.json`, `.devin/hooks.v1.json`, `.windsurf/hooks.json`, `.clinerules/hooks/PreToolUse` (and `PreToolUse.ps1`), or an OpenCode plugin in `.opencode/plugins/pkgsniff.js`. It adds to an existing file and keeps the rest; a file it can't read is left alone. On Windows, the Codex, Copilot and Windsurf hooks run `pkgsniff.cmd`, since PowerShell's default policy won't run npm's `pkgsniff.ps1`. Without `--agent`, `init` adds Claude Code's hook as before; `--no-hook` now skips every agent's.
- `pkgsniff ci --base` (and so the GitHub Action on pull requests) runs every check on each package a lockfile pins that it did not pin at the base: new packages, the transitive ones too, and new versions of packages already there. Before, lockfiles were only looked up for known malware. It reads `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `uv.lock`, `poetry.lock`, `Pipfile.lock` and `Cargo.lock`, in any folder. The exact version locked is checked, so one released in the last 72 hours warns. Python packages are checked for every platform and Python version, since a lockfile pins them for all. A PyTorch-index version such as `2.5.1+cu124` is checked as the PyPI release `2.5.1`. The report lists only the locked packages with a warning or a block, plus a count; `--json` lists all of them with `"locked": true`. A lockfile pkgsniff can't read stops the run with exit code 2 instead of letting its new pins through.
- Agent hooks check MCP servers, hook commands and OpenCode plugins an agent adds, by editing an MCP config (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `~/.claude.json`, Claude Desktop's, Windsurf's, Cline's, Kiro's, Zed's, Codex's `config.toml`, `opencode.json`...) or an agent's settings, or with `claude mcp add`, `codex mcp add`, `gemini mcp add`, `copilot mcp add`, `cline mcp install`, `code --add-mcp` or `npx add-mcp`. The package the server starts with `npx`, `uvx` or `pipx` is checked, and it must name an exact version: `npx -y server` fetches whatever is newest at every start. The block says which version pkgsniff checked and how to write the command. Git and URL sources, and commands that install packages at each start, are blocked. New check `hook-extensions`, on by default.
- Agent hooks look up GitHub repositories an agent fetches: `git clone`, `git submodule add`, `gh repo clone`, `degit`/`tiged`, `npx skills add`, `claude plugin marketplace add` and `--marketplace`, `codex` and `copilot` plugin marketplaces, `copilot plugin install`, `gemini extensions install`, `gemini skills install`, `gh skill install`. A repository created less than 30 days ago is blocked (the `age` check), since AI agents make up repository and skill names (HalluSquatting). `GH_TOKEN` or `GITHUB_TOKEN` raises GitHub's limit of 60 lookups an hour; when GitHub doesn't answer, the command runs.
- When an AI agent installs and you haven't set the `vulnerabilities` check yourself, it is on, and flags only holes that a newer release fixes, with that release: models suggest the versions they were trained on. Holes nobody can fix yet stay quiet.
- RubyGems: `pkgsniff gem install`, `pkgsniff bundle add` and `pkgsniff gem check` (versions as `rails:8.1.4` or `"rails:~> 8.1"`, or with `-v`) run every registry check on rubygems.org gems. A native extension or a `rubygems_plugin.rb` counts as code that runs at install time. `pkgsniff install` uses bundle in a folder with a `Gemfile`. The agent hooks send `gem install` and `bundle add` through pkgsniff, check gems an edit adds to a `Gemfile`, `gems.rb` or gemspec, block gems from git, a path or another source, and stop the agent from changing `.gemrc`, `.bundle/config`, `BUNDLE_MIRROR__*` or `gem sources`. `pkgsniff audit` and `pkgsniff ci` read `Gemfile.lock`. Lookalikes are compared with the 3,000 most downloaded gems, and the runtime dependencies a new version adds are checked like the gem. As `gem` and Bundler do, versions the installed Ruby can't run are skipped unless named exactly. `*.gemfile`, `Gemfile.*`, `gem.deps.rb` and their locks count as Gemfiles. A release that starts running code at install time, when the one before didn't, is blocked.

### Changed

- The Claude Code hook's checks of manifest and build-file edits, and the MCP `check_packages` tool, run in agent mode: warnings block too (before, only blocks did). The hook's message shows warnings with `!`.
- JSON: `mode` can be `"agent"`, and a new `agent` field names the agent (`null` otherwise). A finding's `check` can be `"allow"`. `pkgsniff checks --json` adds `allow`, `thresholds` and `ignored`.
- `pkgsniff checks enable`, `disable` and `reset` keep `allow`, `thresholds` and `$schema` in the file. Before, they kept only `checks` and `privateNames`.
- The `--deep` summary counts a dependency as blocked only if it has a blocking finding; its own warnings don't count.

### Fixed

- An HTTP 429, 500, 502, 503 or 504 from a registry, or a connection that fails before the registry answers, is tried once more within the same time limit, instead of blocking the package straight away. A `Retry-After` longer than 2 seconds is not waited for. Download counts are retried too: without one, a package that runs install scripts can't count as established and is blocked, which a rate limit could do to many packages at once in `pkgsniff ci` on a large lockfile change.
- The stale-version check counts a hole only when a release newer than the version checked fixes it (an advisory can list older fixes for other lines), and only for the package the agent asked for, not its dependencies. When the fix is still in its cooldown, the hole is a note.
- PyPI dependencies for another platform are left out: `torch` on Windows or macOS was blocked over `nvidia-cublas; platform_system == "Linux"`. Markers pkgsniff can't judge (`python_version`) still count.
- "Did you mean" for gems gives the name as published (`CFPropertyList`, `RedCloth`): rubygems.org looks names up case by case.
- An advisory saying a version contains malicious code or a backdoor counts as malware, not as a vulnerability.
- `claude mcp add` with several `-e KEY=value` pairs, `uv run --with name==version` servers (allowed when pinned and passing), Zed's `arguments`, `git clone --sparse` and `-s` are read correctly; `echo git clone <url>` is no longer looked up.
- The threat model no longer says releases carry npm provenance: versions published by hand, including every version up to 0.3.1, have none. It also states the hook's time limits.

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

[Unreleased]: https://github.com/Djain912/pkgsniff/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/Djain912/pkgsniff/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Djain912/pkgsniff/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/Djain912/pkgsniff/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Djain912/pkgsniff/compare/v0.3.1...v0.4.0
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
