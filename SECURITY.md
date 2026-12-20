# Security policy

pkgsniff is a security tool, so ways around it are security issues. The [threat model](docs/threat-model.md) explains what pkgsniff protects, what it trusts and which risks are out of scope.

## Supported versions

Fixes go into the latest release on npm. Please update to it before reporting.

## What to report privately

- A package that should be blocked by the [documented checks](README.md#what-it-checks) but gets installed. One example is an install that runs a different version or source than the one pkgsniff checked.
- A command that installs packages without checking them and gets past the Claude Code hook. This doesn't apply to the gaps already listed in [docs/agents.md](docs/agents.md#limitations).
- A way to make pkgsniff run code, write files outside its cache, or leak data.
- A crafted registry answer, manifest or archive that makes a check pass when it should fail.

A good package that is wrongly blocked, or a bad package that passes because of a threshold, can go in a public issue ("Wrong verdict" template).

## How to report

Use GitHub's private vulnerability reporting: open the repository's **Security** tab and click **Report a vulnerability**, or go to <https://github.com/Djain912/pkgsniff/security/advisories/new>.

Please include:
- the pkgsniff version (`pkgsniff --version`), your OS and Node.js version;
- the exact command or hook input;
- what happened, and what you expected.

Please don't open a public issue, pull request or discussion until a fix is released.

## What happens next

- You'll get a reply within 7 days.
- Once the issue is confirmed, a fix and a GitHub security advisory will be prepared, crediting you unless you'd rather not be named.
- A coordinated disclosure date will be agreed with you.
