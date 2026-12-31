// Every check pkgsniff can run, whether it is on by default, and what it costs. Users turn
// checks on and off with "pkgsniff checks", a .pkgsniff.json file or --enable/--disable.
// Defaults: everything that needs no extra network request is on, plus the known-malware
// lookup (one request, sent alongside the registry's); slower or noisier checks are off.

import type { CheckId } from './types.js';

export type CheckGroup = 'registry' | 'takeover' | 'known' | 'dependencies' | 'private' | 'hook';

export interface CheckInfo {
  id: CheckId;
  group: CheckGroup;
  defaultOn: boolean;
  /** Can't be turned off: without it nothing else means anything. */
  required?: true;
  /** One line for "pkgsniff checks". */
  summary: string;
  /** What it adds to a check's time, when it isn't ~0. */
  cost?: string;
}

export const CHECKS: readonly CheckInfo[] = [
  // What the registry says about the package.
  { id: 'existence', group: 'registry', defaultOn: true, required: true, summary: 'The package exists, can be installed, and was not taken down as malware' },
  { id: 'age', group: 'registry', defaultOn: true, summary: 'Block packages first published less than 30 days ago' },
  { id: 'cooldown', group: 'registry', defaultOn: true, summary: 'Hold back versions less than 72 hours old; install the newest older one' },
  { id: 'popularity', group: 'registry', defaultOn: true, summary: 'Warn about packages with under 1,000 weekly downloads' },
  { id: 'install-scripts', group: 'registry', defaultOn: true, summary: 'Code that runs at install time (npm scripts, source builds, build scripts)' },
  { id: 'name-similarity', group: 'registry', defaultOn: true, summary: 'Names that imitate a popular package, and PyPI import names (cv2, sklearn)' },
  { id: 'deprecation', group: 'registry', defaultOn: true, summary: 'Deprecated, archived or yanked releases' },
  // Signs that a release of an existing package was hijacked. All from data the lookup already has.
  { id: 'new-install-script', group: 'takeover', defaultOn: true, summary: 'This version runs install code and the version before it did not' },
  { id: 'provenance', group: 'takeover', defaultOn: true, summary: 'The version before was built and signed by CI, this one was not' },
  { id: 'new-publisher', group: 'takeover', defaultOn: true, summary: 'Published by an npm account that never published the package before (a note alone; with other signs it warns or blocks)' },
  { id: 'dormant', group: 'takeover', defaultOn: true, summary: 'A new release after a year or more without one (a note alone; with other signs it warns or blocks)' },
  { id: 'version-jump', group: 'takeover', defaultOn: true, summary: 'Suspicious version numbers (99.0.0, 1.2.3 to 900.0.0)' },
  { id: 'size-jump', group: 'takeover', defaultOn: false, summary: 'A release 10 times bigger than the one before (noisy, so off)' },
  // Known bad packages, from OSV.dev.
  { id: 'malware', group: 'known', defaultOn: true, summary: 'Known malware reported to OSV.dev (OpenSSF malicious-packages)', cost: 'one request alongside the registry\'s; cached 6 hours' },
  { id: 'vulnerabilities', group: 'known', defaultOn: false, summary: 'Known vulnerabilities in the exact version (OSV.dev); critical ones block. On for AI agents, for holes a newer release fixes', cost: 'one more request when the package has any advisories' },
  // The package's own dependencies.
  { id: 'new-dependencies', group: 'dependencies', defaultOn: true, summary: 'Dependencies this version adds (that the version before did not have) are checked too', cost: 'usually none; one lookup per added dependency' },
  { id: 'dependencies', group: 'dependencies', defaultOn: false, summary: 'Check every direct dependency too (same as --deep)', cost: '+0.2-0.6 s on a first check, ~0 when cached' },
  // Your own names.
  { id: 'private-names', group: 'private', defaultOn: true, summary: 'Your private package names must not exist publicly (dependency confusion); scopes .npmrc sends elsewhere are skipped' },
  // What the agent hooks stop.
  { id: 'hook-run-tools', group: 'hook', defaultOn: true, summary: 'Hook: npx, npm create, pnpm dlx, yarn dlx, bunx, uvx and pipx must go through pkgsniff' },
  { id: 'hook-manifest-edits', group: 'hook', defaultOn: true, summary: 'Hook: check dependencies an edit adds to package.json, pyproject.toml, requirements, Pipfile, Cargo.toml or a Gemfile', cost: '~90 ms per manifest edit' },
  { id: 'hook-hidden-text', group: 'hook', defaultOn: true, summary: "Hook and ci: block text people can't see (zero-width, Unicode tag and bidirectional-control characters) added to an agent's instruction files: CLAUDE.md, AGENTS.md, Cursor rules, SKILL.md" },
  { id: 'hook-extensions', group: 'hook', defaultOn: true, summary: 'Hook and ci: check the package an MCP server, hook command or OpenCode plugin an agent adds would run (it must name an exact version), and GitHub repositories it clones or installs skills and plugins from', cost: 'one lookup per package or repository' },
  { id: 'hook-updates', group: 'hook', defaultOn: false, summary: 'Hook: npm update, poetry update, cargo update and similar must go through pkgsniff' },
];

/**
 * Checks a config file may turn off for one package ("allow"): they judge the package as a whole,
 * so once the user has looked at it, the answer stays the same. Not the signs of a hijacked
 * release (cooldown, new-install-script, ...), which a later release of the same package must
 * still set off, and not known malware, a missing package or what its dependencies do.
 */
const ALLOWABLE: ReadonlySet<string> = new Set<CheckId>(['age', 'popularity', 'install-scripts', 'name-similarity', 'deprecation']);
export const isAllowable = (id: string): id is CheckId => ALLOWABLE.has(id);

export const GROUP_TITLES: Record<CheckGroup, string> = {
  registry: 'Registry checks',
  takeover: 'Hijacked-release signs',
  known: 'Known bad packages',
  dependencies: 'Dependencies',
  private: 'Private names',
  hook: 'Agent hooks',
};

const BY_ID = new Map<string, CheckInfo>(CHECKS.map((c) => [c.id, c]));

export const isCheckId = (value: string): value is CheckId => BY_ID.has(value);
export const checkInfo = (id: CheckId): CheckInfo => BY_ID.get(id)!;

export const DEFAULT_CHECKS: ReadonlySet<CheckId> = new Set(CHECKS.filter((c) => c.defaultOn).map((c) => c.id));

/** Every check: for tests and "--enable all". */
export const ALL_CHECKS: ReadonlySet<CheckId> = new Set(CHECKS.map((c) => c.id));
