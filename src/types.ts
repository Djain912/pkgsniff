import type { MetadataCache } from './cache.js';
import type { HttpGet } from './http.js';

export type Ecosystem = 'npm' | 'pypi' | 'crates' | 'maven';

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
  /** cargo add: a dependency of the project. */
  cargo: { ecosystem: 'crates', display: 'cargo', addVerb: 'add', restore: 'cargo build' },
  /** cargo install: a command-line tool, built and installed for the user. */
  'cargo-install': { ecosystem: 'crates', display: 'cargo', addVerb: 'install', restore: 'cargo build' },
  // Maven and Gradle have no command that adds a dependency: "add" checks it and prints what to put in the build file.
  maven: { ecosystem: 'maven', display: 'maven', addVerb: 'add', restore: 'mvn install' },
  gradle: { ecosystem: 'maven', display: 'gradle', addVerb: 'add', restore: 'gradle build' },
} as const satisfies Record<string, ClientInfo>;

export type Client = keyof typeof CLIENTS;
export const isClient = (value: string): value is Client => Object.hasOwn(CLIENTS, value);
export const ecosystemOf = (client: Client): Ecosystem => CLIENTS[client].ecosystem;

export type Severity = 'info' | 'warn' | 'block';
export type Verdict = 'pass' | 'warn' | 'block';

export type CheckId =
  | 'registry'
  | 'existence'
  | 'age'
  | 'popularity'
  | 'install-scripts'
  | 'name-similarity'
  | 'deprecation';

/** A package argument as the user (or agent) typed it, parsed. */
export interface PackageRequest {
  /** The argument exactly as typed, e.g. "react@^18". */
  raw: string;
  name: string;
  /**
   * npm: exact version, semver range or dist-tag ("latest" when none was given). PyPI: specifiers ("" for any).
   * crates.io: a Cargo version requirement ("" for any).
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
}

export interface Finding {
  check: CheckId;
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
}

/** Bad command line input. Exit code 2. */
export class UsageError extends Error {
  override name = 'UsageError';
}

/** The registry could not be asked or gave an unusable answer. */
export class RegistryError extends Error {
  override name = 'RegistryError';
}
