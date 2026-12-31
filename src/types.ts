import type { MetadataCache } from './cache.js';
import type { HttpGet, HttpPost } from './http.js';

export type Ecosystem = 'npm' | 'pypi' | 'crates' | 'maven' | 'rubygems' | 'go';

export interface ClientInfo {
  ecosystem: Ecosystem;
  /** How the user types it: "npm", "uv pip". */
  display: string;
  /** Subcommand that adds packages. */
  addVerb: string;
  /** Command that installs what the project already lists. */
  restore: string;
}

/** Package managers pkgsniff can install through. */
export const CLIENTS = {
  npm: { ecosystem: 'npm', display: 'npm', addVerb: 'install', restore: 'npm install' },
  pnpm: { ecosystem: 'npm', display: 'pnpm', addVerb: 'add', restore: 'pnpm install' },
  yarn: { ecosystem: 'npm', display: 'yarn', addVerb: 'add', restore: 'yarn install' },
  bun: { ecosystem: 'npm', display: 'bun', addVerb: 'add', restore: 'bun install' },
  pip: { ecosystem: 'pypi', display: 'pip', addVerb: 'install', restore: 'pip install -r requirements.txt' },
  uv: { ecosystem: 'pypi', display: 'uv', addVerb: 'add', restore: 'uv sync' },
  'uv-pip': { ecosystem: 'pypi', display: 'uv pip', addVerb: 'install', restore: 'uv pip install -r requirements.txt' },
  poetry: { ecosystem: 'pypi', display: 'poetry', addVerb: 'add', restore: 'poetry install' },
  pipenv: { ecosystem: 'pypi', display: 'pipenv', addVerb: 'install', restore: 'pipenv install' },
  /** cargo add: a dependency of the project. */
  cargo: { ecosystem: 'crates', display: 'cargo', addVerb: 'add', restore: 'cargo build' },
  /** cargo install: a command-line tool, built and installed for the user. */
  'cargo-install': { ecosystem: 'crates', display: 'cargo', addVerb: 'install', restore: 'cargo build' },
  // Maven and Gradle have no command that adds a dependency: "add" checks it and prints what to put in the build file.
  maven: { ecosystem: 'maven', display: 'maven', addVerb: 'add', restore: 'mvn install' },
  gradle: { ecosystem: 'maven', display: 'gradle', addVerb: 'add', restore: 'gradle build' },
  gem: { ecosystem: 'rubygems', display: 'gem', addVerb: 'install', restore: 'bundle install' },
  bundle: { ecosystem: 'rubygems', display: 'bundle', addVerb: 'add', restore: 'bundle install' },
  /** go get: a dependency of the module in this folder. */
  go: { ecosystem: 'go', display: 'go', addVerb: 'get', restore: 'go mod download' },
  /** go install pkg@version: a command, built and installed for the user. */
  'go-install': { ecosystem: 'go', display: 'go', addVerb: 'install', restore: 'go mod download' },
} as const satisfies Record<string, ClientInfo>;

export type Client = keyof typeof CLIENTS;
export const isClient = (value: string): value is Client => Object.hasOwn(CLIENTS, value);
export const ecosystemOf = (client: Client): Ecosystem => CLIENTS[client].ecosystem;

export type Severity = 'info' | 'warn' | 'block';
export type Verdict = 'pass' | 'warn' | 'block';

/** Every check pkgsniff can run; check-list.ts says what each does and whether it is on by default. */
export type CheckId =
  | 'existence'
  | 'age'
  | 'cooldown'
  | 'popularity'
  | 'install-scripts'
  | 'name-similarity'
  | 'deprecation'
  | 'new-install-script'
  | 'provenance'
  | 'new-publisher'
  | 'dormant'
  | 'version-jump'
  | 'size-jump'
  | 'private-names'
  | 'malware'
  | 'vulnerabilities'
  | 'new-dependencies'
  | 'dependencies'
  | 'hook-run-tools'
  | 'hook-manifest-edits'
  | 'hook-extensions'
  | 'hook-hidden-text'
  | 'hook-updates';

/** What a finding is about: a check, the registry being unreachable, several takeover signs together, or checks allowed for the package. */
export type FindingSource = CheckId | 'registry' | 'takeover' | 'allow';

/** The numbers the checks use that a config file can change ("thresholds"). For each, higher is stricter. */
export const THRESHOLDS = [
  'minPackageAgeDays',
  'versionCooldownHours',
  'lowDownloads',
  'establishedAgeDays',
  'establishedDownloads',
  'lookalikeTrustedDownloads',
] as const;
export type Threshold = (typeof THRESHOLDS)[number];
export const DEFAULT_THRESHOLDS: Readonly<Record<Threshold, number>> = {
  minPackageAgeDays: 30,
  versionCooldownHours: 72,
  lowDownloads: 1_000,
  establishedAgeDays: 180,
  establishedDownloads: 10_000,
  lookalikeTrustedDownloads: 100_000,
};
export const ECOSYSTEMS: readonly Ecosystem[] = ['npm', 'pypi', 'crates', 'maven', 'rubygems', 'go'];

/** Checks turned off for one package ("npm:left-pad": ["age"] in a config file). */
export interface AllowRule {
  /** github: a repository an agent fetches (owner/repo), for the age check. */
  ecosystem: Ecosystem | 'github';
  /** A name or pattern ("@acme/*"). */
  name: string;
  checks: readonly CheckId[];
  /** The config file that says so. */
  from: string;
  /** Why the risk was accepted. */
  reason?: string;
  /** The last day it applies, YYYY-MM-DD (UTC). */
  expires?: string;
  /** Only these versions, as the registry lists them; every version when absent. */
  versions?: readonly string[];
}

/** A package argument as the user (or agent) typed it, parsed. */
export interface PackageRequest {
  /** The argument exactly as typed, e.g. "react@^18". */
  raw: string;
  name: string;
  /**
   * npm: exact version, semver range or dist-tag ("latest" when none was given). PyPI: specifiers ("" for any).
   * crates.io: a Cargo version requirement ("" for any). RubyGems: a requirement such as "~> 8.1" ("" for any).
   * Go: a version query such as v1.6.0, v1, <v2 or a commit ("" for latest).
   */
  range: string;
  /** PyPI extras, e.g. ["socks"] for requests[socks]. */
  extras?: string[];
}

/** Registry facts about one package, in a shape every ecosystem adapter fills the same way. */
export interface PackageFacts {
  ecosystem: Ecosystem;
  name: string;
  /** Base URL of the registry that was asked. */
  registry: string;
  /** How to name the registry in messages, when its host name isn't clear ("Maven Central"). */
  registryName?: string;
  /** Set when only the registry's owner can publish there; says so. Age and lookalike checks don't apply. */
  firstParty?: string;
  exists: boolean;
  /** Set when the package exists but no version can be installed; says why. */
  unresolvable?: string;
  /** Exact version that will be installed. */
  version?: string;
  /** A newer matching version that was held back because it is inside the cooldown window. */
  skippedNewer?: { version: string; publishedAt: Date };
  createdAt?: Date;
  versionPublishedAt?: Date;
  /** Downloads in a week (the last 7 days, or a recent average); null when unknown. */
  weeklyDownloads: number | null;
  /**
   * Set instead of a download count when the package is on a bundled list of the most
   * downloaded ones (millions a week, far above every download threshold); says so.
   */
  knownPopular?: string;
  /**
   * Code that runs on the machine at install time: npm lifecycle scripts
   * ({ postinstall: "node install.js" }), a PyPI source build, or (at build time)
   * a crate's build script or proc macro.
   */
  installScripts: Record<string, string>;
  deprecated?: string;
  /** PyPI: the maintainers withdrew this release; the reason, or "" when none was given. */
  yanked?: string;
  /** The registry replaced the package with a security placeholder (malware takedown). */
  removedForSecurity?: boolean;
  /** Answered from the local cache without asking the registry. */
  fromCache?: boolean;
  /** More about the release being installed, for the takeover signals (what the registry says). */
  release?: ReleaseFacts;
  /** The release before it in version order, to compare with. */
  previous?: ReleaseFacts;
  /** The most recent release published before this one (any version line), for the dormant check. */
  lastReleaseBefore?: Date;
  /** How many releases the package has. */
  releaseCount?: number;
  /** npm: whether this release's publisher published an earlier release of the package. */
  publisherKnown?: boolean;
}

/** One release, as far as the registry describes it. Fields are missing when the registry doesn't say. */
export interface ReleaseFacts {
  version: string;
  publishedAt?: Date;
  /** npm account that published it. */
  publisher?: string;
  /** Built and signed by a CI pipeline (npm provenance, PyPI attestations). */
  provenance?: boolean;
  /** Bytes: unpacked size (npm), largest file (PyPI), archive (crates.io). */
  size?: number;
  /** Code that runs at install or build time, as for PackageFacts.installScripts. */
  installScripts?: Record<string, string>;
  /** Registry dependencies it declares, name -> requirement, when the registry lists them. */
  dependencies?: Record<string, string>;
}

export interface Finding {
  check: FindingSource;
  severity: Severity;
  message: string;
}

/** Thresholds the checks use. */
export interface Policy {
  /** Treat warnings as blocks. */
  strict: boolean;
  /**
   * Looser install-script rule: established packages only get a note, others a
   * warning, and only packages under `lowDownloads` weekly downloads are blocked.
   */
  relaxed: boolean;
  /** Packages first published more recently than this are blocked. */
  minPackageAgeDays: number;
  /** Versions published more recently than this are held back in favour of an older matching version. */
  versionCooldownHours: number;
  /** Fewer weekly downloads than this is a warning. */
  lowDownloads: number;
  /** A package at least this old with at least this many weekly downloads counts as established. */
  establishedAgeDays: number;
  establishedDownloads: number;
  /** Lookalike names with at least this many weekly downloads are trusted. */
  lookalikeTrustedDownloads: number;
  /** The checks that run (check-list.ts has the defaults; config and flags change them). */
  checks: ReadonlySet<CheckId>;
  /** Names that belong to your own private packages ("@acme/*", "acme-*"): they must not exist publicly. */
  privateNames: readonly string[];
  /** Checks the config files turn off for single packages. */
  allow: readonly AllowRule[];
  /** Who is installing when it is an AI agent ("Claude Code"): warnings then block, as with strict. */
  agent?: string;
  /**
   * The vulnerabilities check is on only because an AI agent is installing: models suggest the versions
   * they were trained on, so a version with a fixed release is flagged, and one nobody can fix yet isn't.
   */
  staleVersions?: boolean;
}

export interface PackageReport {
  request: PackageRequest;
  /** Missing when the registry could not be asked. */
  facts?: PackageFacts;
  findings: Finding[];
  verdict: Verdict;
  /** Exact spec handed to the package manager; only set when not blocked. */
  installSpec?: string;
}

export interface LookupContext {
  now: Date;
  policy: Policy;
  /** GET requests: httpGet, or a mock in tests. */
  fetch: HttpGet;
  /** Registry answers saved between runs; undefined disables caching. */
  cache?: MetadataCache;
  /** Registry base URL override. */
  registry?: string;
  timeoutMs: number;
  /** POST requests (OSV.dev); defaults to httpPost. A mock in tests. */
  post?: HttpPost;
  /**
   * Packages that don't come from the public registry, and who says so: npm scopes that .npmrc sends to a private
   * registry (scope -> registry host), and the Go module patterns of GOPRIVATE (pattern -> variable).
   */
  privateScopes?: ReadonlyMap<string, string>;
  /** Set while checking a package's dependencies, so their own dependencies aren't checked in turn. */
  nested?: boolean;
}

export interface Command {
  command: string;
  args: string[];
}

/** A package that passed the checks, with the exact spec pkgsniff pinned for it. */
export interface InstallItem {
  request: PackageRequest;
  spec: string;
}

/** One package ecosystem (npm, PyPI, crates.io, ...). */
export interface EcosystemAdapter {
  readonly ecosystem: Ecosystem;
  /** Well-known package names, for lookalike detection and "did you mean" hints. */
  readonly popularNames: ReadonlySet<string>;
  /** Parse a package argument. Throws UsageError for specs that cannot be verified. */
  parseSpec(raw: string): PackageRequest;
  /** Ask the registry about the package and pick the exact version that would be installed. */
  lookup(request: PackageRequest, ctx: LookupContext): Promise<PackageFacts>;
  /** Exact spec to install, so the version installed is the version checked. */
  pinnedSpec(request: PackageRequest, facts: PackageFacts): string;
  /**
   * The real package manager commands, run in order. With no items, a plain install of
   * what is already listed.
   */
  installCommands(items: InstallItem[], passthroughArgs: string[], client: Client): Command[];
  /**
   * For ecosystems with no add command (Maven, Gradle): what to put in the build file,
   * printed instead of running anything.
   */
  instructions?(items: InstallItem[], passthroughArgs: string[], client: Client): string;
  /** A much longer list of widely used names, for stricter lookalike matching; loaded only when needed. */
  extendedNames?(): Promise<ReadonlySet<string>>;
  /**
   * Registry dependencies (name -> requirement) of `version`, for registries that don't list
   * them in the document lookup() reads (PyPI). Undefined when unknown.
   */
  dependenciesOf?(facts: PackageFacts, version: string, ctx: LookupContext, extras?: readonly string[]): Promise<Record<string, string> | undefined>;
  /** A request for a dependency as the registry lists it, or undefined when it can't be checked (git, URL). */
  dependencyRequest?(name: string, requirement: string): PackageRequest | undefined;
}

/** Bad command line input. Exit code 2. */
export class UsageError extends Error {
  override name = 'UsageError';
}

/** The registry could not be asked or gave an unusable answer. */
export class RegistryError extends Error {
  override name = 'RegistryError';
}
