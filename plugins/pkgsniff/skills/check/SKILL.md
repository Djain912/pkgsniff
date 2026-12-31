---
name: check
description: Check npm, PyPI, crates.io, Maven, RubyGems or Go packages with pkgsniff before installing, adding or running them, and install exactly the version checked. Use whenever you add a dependency, run a package with npx, uvx, pipx or go run, scaffold a project with npm create, or the user asks whether a package is safe or real.
argument-hint: "[package...]"
---

# Check packages with pkgsniff

AI agents often ask for packages that don't exist, or that are spelled like a popular one, and attackers register those names with malware inside. pkgsniff checks each package before it is installed: does it exist, how old is it, how many downloads, does it run code at install time, does its name imitate a popular package, is it known malware (OSV.dev), and are there signs of a hijacked release.

## Adding or installing packages

Put `pkgsniff` in front of the command you were going to run. It checks the packages, then runs the same command with the exact versions it checked:

```
pkgsniff npm install zod            # also pnpm add, yarn add, bun add
pkgsniff pip install requests       # also uv add, uv pip install, poetry add, pipenv install
pkgsniff cargo add serde
pkgsniff gem install rails           # also bundle add
pkgsniff go get github.com/google/uuid   # also go install <pkg>@<version>, go run <pkg>@<version>
pkgsniff npx create-vite my-app     # one-off tools: npx, pnpm dlx, yarn dlx, bunx, uvx, pipx run
pkgsniff npm create vite my-app     # starters: npm create, pnpm create, yarn create, bun create
pkgsniff maven add com.google.guava:guava   # prints the <dependency> to add to pom.xml
```

To check without installing: `pkgsniff npm check <package>` (or `pip check`, `cargo check`, `gem check`, `go check`, `maven check`), or the `check_packages` tool from the pkgsniff MCP server.

The plugin's hook blocks installs that skip pkgsniff and checks the dependencies an edit adds to package.json, pyproject.toml, requirements files, Pipfile, Cargo.toml, Gemfile, go.mod, pom.xml or build.gradle. When it blocks a command, run the pkgsniff command it suggests instead.

## Reading the result

- **PASS**: installed (or fine to install) at the version shown.
- **WARN**: installed, with something worth telling the user (few downloads, deprecated). Mention it. In Claude Code, warnings block instead: the report says "Claude Code is checking it, so warnings block" (or "installing" for an install).
- **BLOCK**: nothing was installed. Do not install it another way: not with the package manager directly, not with another tool, not by editing a manifest. If pkgsniff says `Did you mean "X"?`, that is usually the package you wanted (for Python, the name you import is often not the name you install: `cv2` comes from `opencv-python`). Otherwise pick a well-known package you are sure exists, or ask the user.
- If a block shows a `pkgsniff checks allow ...` command, don't run it or add the same entry to `.pkgsniff.json` yourself: show the command to the user, who decides whether to accept the package.

Never turn checks off (`pkgsniff checks disable`, `--disable`, `--relaxed`) to get a package through unless the user asks for it. `pkgsniff checks` lists which checks are on for this project and why.

## When invoked with packages

If the user ran this skill with package names ($ARGUMENTS), check them without installing: work out the ecosystem from the project (package.json: npm; pyproject.toml or requirements: pip; Cargo.toml: cargo; Gemfile: gem; go.mod: go; pom.xml or build.gradle: maven), run `pkgsniff <client> check $ARGUMENTS`, and report each verdict with the reasons pkgsniff gives.
