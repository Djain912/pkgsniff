import { CLIENTS, type Client, type Ecosystem } from '../types.js';

export const MARK_START = '<!-- pkgsniff:start -->';
export const MARK_END = '<!-- pkgsniff:end -->';

/** Command Claude Code runs before each tool call it matches. Plain, so it works in bash and PowerShell. */
export const HOOK_COMMAND = 'pkgsniff hook claude';
/** Shell commands: installs that skip pkgsniff. */
export const HOOK_MATCHER = 'Bash|PowerShell';
/** File edits: dependencies added to pom.xml or Gradle files, which have no install command to catch. */
export const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit'];

/** The tools the hook needs to see for these package managers. */
export function hookTools(clients: Client[], manifestEdits = true): string[] {
  const tools = HOOK_MATCHER.split('|');
  // File edits: Java build files always (the only way to add a Java dependency); package
  // manifests unless the hook-manifest-edits check is off.
  return manifestEdits || clients.some((c) => CLIENTS[c].ecosystem === 'maven') ? [...tools, ...EDIT_TOOLS] : tools;
}

const LANGUAGE: Record<Ecosystem, string> = { npm: 'JavaScript', pypi: 'Python', crates: 'Rust', maven: 'Java', rubygems: 'Ruby', go: 'Go' };
const MANAGERS: Record<Ecosystem, string[]> = {
  npm: ['npm', 'pnpm', 'yarn', 'bun'],
  pypi: ['pip', 'uv', 'poetry', 'pipenv'],
  crates: ['cargo'],
  maven: [],
  rubygems: ['gem', 'bundle'],
  go: ['go get'],
};
const MANIFESTS: Record<Ecosystem, string[]> = {
  npm: ['package.json'],
  pypi: ['pyproject.toml', 'requirements files', 'Pipfile'],
  crates: ['Cargo.toml'],
  maven: [],
  rubygems: ['the Gemfile'],
  go: ['go.mod'],
};
const EXAMPLE: Record<Ecosystem, string> = { npm: 'zod', pypi: 'requests', crates: 'serde', maven: 'com.google.guava:guava', rubygems: 'rails', go: 'github.com/google/uuid' };
const DEV_EXAMPLE: Partial<Record<Client, string>> = {
  npm: '-D vitest',
  pnpm: '-D vitest',
  yarn: '-D vitest',
  bun: '--dev vitest',
  uv: '--dev pytest',
  poetry: '--group dev pytest',
  pipenv: '--dev pytest',
  cargo: '--dev insta',
  bundle: '--group test rspec',
};
const BUILD_FILE: Partial<Record<Client, string>> = { maven: 'pom.xml', gradle: 'build.gradle(.kts) or the version catalog' };

const command = (client: Client, rest: string) => `\`pkgsniff ${CLIENTS[client].display} ${rest}\``;
const isJava = (c: Client) => CLIENTS[c].ecosystem === 'maven';

/** "a", "a or b", "a, b or c". */
function either(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

/** The instructions agents get, naming the project's package managers. */
export function rulesBody(clients: Client[]): string {
  const several = clients.length > 1;
  const language = (c: Client) => (several ? ` (${LANGUAGE[CLIENTS[c].ecosystem]})` : '');
  const bullets: string[] = [];

  // Package managers with an add command: install only through pkgsniff.
  const installers = clients.filter((c) => !isJava(c));
  const ecosystems = [...new Set(installers.map((c) => CLIENTS[c].ecosystem))];
  if (installers.length > 0) {
    const add = (c: Client) => command(c, `${CLIENTS[c].addVerb} <package...>`) + language(c);
    const examples = installers.map((c) => {
      const pkg = EXAMPLE[CLIENTS[c].ecosystem];
      const dev = DEV_EXAMPLE[c];
      const verb = CLIENTS[c].addVerb;
      return dev ? `${command(c, `${verb} ${pkg}`)} or ${command(c, `${verb} ${dev}`)}` : command(c, `${verb} ${pkg}`);
    });
    bullets.push(
      `Add packages only with ${installers.map(add).join(' and ')}, for example ${examples.join('; ')}. ` +
        `Never install packages by name with ${either(ecosystems.flatMap((e) => MANAGERS[e]))} directly.`,
    );
    if (ecosystems.includes('crates')) {
      bullets.push('Install Rust command-line tools with `pkgsniff cargo install <crate>` instead of `cargo install <crate>`.');
    }
    if (ecosystems.includes('rubygems')) {
      bullets.push('Install Ruby command-line tools with `pkgsniff gem install <gem>` instead of `gem install <gem>`.');
    }
    if (ecosystems.includes('go')) {
      bullets.push(
        'Install Go tools with `pkgsniff go install <package>@<version>` and run them with `pkgsniff go run <package>@<version> [args]` instead of `go install` or `go run` with a version.',
      );
    }
    if (ecosystems.includes('npm')) {
      bullets.push(
        'Run one-off tools with `pkgsniff npx <package> [args]` instead of `npx <package>` (likewise `pkgsniff pnpm dlx`, `pkgsniff yarn dlx`, `pkgsniff bunx`), and start projects with `pkgsniff npm create <name>` instead of `npm create <name>` or `npm init <name>` (likewise `pkgsniff pnpm create`, `pkgsniff yarn create`, `pkgsniff bun create`). It checks the package, then runs it at the version checked.',
      );
    }
    if (ecosystems.includes('pypi')) {
      bullets.push('Run Python tools with `pkgsniff uvx <package> [args]` or `pkgsniff pipx run <package>` instead of `uvx` or `pipx` directly.');
    }
    bullets.push(`Don't add dependencies by editing ${either(ecosystems.flatMap((e) => MANIFESTS[e]))} by hand.`);
  }

  // Maven and Gradle have no add command: check first, then edit the build file.
  for (const c of clients.filter(isJava)) {
    bullets.push(
      `Before adding a ${several ? 'Java ' : ''}dependency to ${BUILD_FILE[c]}, run ${command(c, 'add <groupId:artifactId>')}, ` +
        `e.g. ${command(c, `add ${EXAMPLE.maven}`)}. It checks the artifact and prints what to add, with the version to use; add exactly that.`,
    );
  }
  if (clients.some(isJava)) {
    bullets.push(
      "Don't add Java dependencies pkgsniff hasn't checked. In Claude Code, an edit that adds an unchecked dependency is checked when it is made, and blocked if the artifact doesn't exist or is brand new.",
    );
  }

  const checkArg = (c: Client) => (isJava(c) ? '<groupId:artifactId>' : '<package>');
  bullets.push(
    `To check a package without installing it: ${either(clients.map((c) => command(c, `check ${checkArg(c)}`)))}.`,
    "If pkgsniff blocks a package, don't install it another way. Choose a well-known alternative you are sure exists, or ask the user. When pkgsniff detects an AI agent, warnings block too.",
    "If a block shows a `pkgsniff checks allow ...` command, don't run it or add the same entry to `.pkgsniff.json` yourself: show the command to the user, who decides whether to accept the package.",
    "Don't add `--relaxed` or `--disable`, or turn checks off in `.pkgsniff.json`, to get past a block. Only do that when the user asks for it.",
    'If pkgsniff prints a warning, tell the user about it in your reply.',
    'Call `pkgsniff` itself, not `npx pkgsniff`, `uvx pkgsniff` or `pipx run pkgsniff`: a package with that name on another registry may not be this tool. If the command is missing, ask the user to install it.',
    `Installing what is already listed (${either(clients.map((c) => `\`${CLIENTS[c].restore}\``))}) is fine.`,
  );

  return `## Installing packages: use pkgsniff

This project checks every new dependency with pkgsniff before it is installed. pkgsniff blocks package names that don't exist (often hallucinated), packages less than 30 days old, lookalikes of popular package names, known malware, releases that look hijacked, and little-known packages that run code when they are installed or built.

${bullets.map((b) => `- ${b}`).join('\n')}`;
}

/** The marked section that goes into CLAUDE.md and AGENTS.md. */
export function markdownSection(clients: Client[]): string {
  return `${MARK_START}\n${rulesBody(clients)}\n${MARK_END}`;
}

/** Front matter for a new Cursor project rule that always applies. */
export const CURSOR_FRONT_MATTER = `---
description: Install packages only through pkgsniff
alwaysApply: true
---

`;
