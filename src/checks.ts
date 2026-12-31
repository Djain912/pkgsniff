import { DEFAULT_CHECKS } from './check-list.js';
import { ago, count, DAY_MS, HOUR_MS } from './format.js';
import { crateKey } from './adapters/crate-spec.js';
import { normalizePypiName } from './adapters/pypi.js';
import { gemSpelling } from './adapters/rubygems.js';
import { importHintText, importNameHint } from './import-names.js';
import { findGoLookalike, findLookalikeDetailed, findMavenLookalike, suggestGoName, suggestMavenName, suggestName, type Lookalike } from './similarity.js';
import { DEFAULT_THRESHOLDS, type CheckId, type Finding, type PackageFacts, type Policy, type Severity, type Verdict } from './types.js';

export const DEFAULT_POLICY: Policy = {
  strict: false,
  relaxed: false,
  ...DEFAULT_THRESHOLDS,
  checks: DEFAULT_CHECKS,
  privateNames: [],
  allow: [],
};

/** A release after this long without one counts as a dormant package waking up. */
const DORMANT_DAYS = 365;
/** ...but only while that release is recent: one that has been out for months has been looked at. */
const DORMANT_RECENT_DAYS = 90;
/** size-jump: this many times bigger than the release before, and at least this many bytes more. */
const SIZE_RATIO = 10;
const SIZE_MIN_GROWTH = 1_000_000;

const hostOf = (url: string): string => url.replace(/^https?:\/\//, '').replace(/\/.*$/, '');

/** The name as the registry compares it: PyPI ignores case and - _ . differences, crates.io case and - _, rubygems.org case. */
const comparableName = (f: PackageFacts): string =>
  f.ecosystem === 'pypi' ? normalizePypiName(f.name) : f.ecosystem === 'crates' ? crateKey(f.name) : f.ecosystem === 'rubygems' ? f.name.toLowerCase() : f.name;

/** "Maven Central", "pypi.org". */
const registryLabel = (f: PackageFacts): string => f.registryName ?? hostOf(f.registry);

/** Check 1: the package exists and has an installable version. Always on. */
function checkExistence(f: PackageFacts, popular: ReadonlySet<string>, extended?: ReadonlySet<string>): Finding[] {
  // "cv2", "sqlite3": what you import, not what you install.
  const hint = f.ecosystem === 'pypi' ? importNameHint(f.name) : undefined;
  if (!f.exists && hint) {
    return [{ check: 'existence', severity: 'block', message: `Not found on ${registryLabel(f)}.${importHintText(hint)}` }];
  }
  if (!f.exists) {
    const found =
      f.ecosystem === 'maven'
        ? suggestMavenName(f.name, popular)
        : f.ecosystem === 'go'
          ? suggestGoName(f.name, popular)
          : (suggestName(comparableName(f), popular) ??
          (extended ? suggestName(comparableName(f), extended, true) : undefined) ??
          // "numpy-py", "env-cross": a known name with a word added or moved.
          findLookalikeDetailed(comparableName(f), popular, extended, f.ecosystem)?.target);
    // Gems are compared in lower case, but installed as published: "redcloth" is a 404, "RedCloth" isn't.
    const spelled = f.ecosystem === 'rubygems' ? (gemSpelling(found ?? f.name) ?? found) : found;
    const guess = spelled === f.name ? undefined : spelled;
    return [
      {
        check: 'existence',
        severity: 'block',
        message:
          `Not found on ${registryLabel(f)}. The name may be hallucinated.` +
          (guess ? ` Did you mean "${guess}"?` : ''),
      },
    ];
  }
  if (f.unresolvable) {
    return [{ check: 'existence', severity: 'block', message: `Cannot be installed: ${f.unresolvable}.${hint ? importHintText(hint) : ''}` }];
  }
  if (f.removedForSecurity) {
    const host = registryLabel(f);
    return [
      {
        check: 'existence',
        severity: 'block',
        message:
          f.ecosystem === 'pypi'
            ? `${host} has quarantined this project, which it does for projects reported as malware: it was taken down as malicious.`
            : `${host} replaced this package with a security placeholder: it was taken down as malicious.`,
      },
    ];
  }
  return [];
}

export const isYoung = (f: PackageFacts, policy: Policy, now: Date): boolean =>
  f.createdAt !== undefined && now.getTime() - f.createdAt.getTime() < policy.minPackageAgeDays * DAY_MS;

/** The package has been public long enough. */
function checkAge(f: PackageFacts, policy: Policy, now: Date): Finding[] {
  if (!f.createdAt) {
    if (f.firstParty) return [];
    // Without an age, only wide use speaks for the package (fail closed otherwise).
    const widelyUsed =
      f.knownPopular !== undefined || (f.weeklyDownloads !== null && f.weeklyDownloads >= policy.establishedDownloads);
    return widelyUsed
      ? [{ check: 'age', severity: 'warn', message: 'The registry does not say when this package was created.' }]
      : [
          {
            check: 'age',
            severity: 'block',
            message: 'The registry does not say when this package was created, and it is not widely used, so it could be brand-new.',
          },
        ];
  }
  if (isYoung(f, policy, now)) {
    return [
      {
        check: 'age',
        severity: 'block',
        message:
          `First published ${ago(f.createdAt, now)} (less than ${policy.minPackageAgeDays} days). ` +
          'Attackers register names that AI tools hallucinate, so brand-new packages are blocked.',
      },
    ];
  }
  return [];
}

/** The version being installed has been out long enough (newer ones were held back when picking it). */
function checkCooldown(f: PackageFacts, policy: Policy, now: Date): Finding[] {
  // A brand-new package is blocked by the age check; saying its version is new too adds nothing.
  if (policy.checks.has('age') && isYoung(f, policy, now)) return [];
  const cooldown = `${policy.versionCooldownHours} hours`;
  if (f.skippedNewer) {
    return [
      {
        check: 'cooldown',
        severity: 'info',
        message:
          `${f.skippedNewer.version} came out ${ago(f.skippedNewer.publishedAt, now)}; using ${f.version} instead ` +
          `(versions newer than ${cooldown} are held back).`,
      },
    ];
  }
  if (f.versionPublishedAt && now.getTime() - f.versionPublishedAt.getTime() < policy.versionCooldownHours * HOUR_MS) {
    return [
      {
        check: 'cooldown',
        severity: 'warn',
        message:
          `Version ${f.version} came out ${ago(f.versionPublishedAt, now)} (less than ${cooldown}). ` +
          'Hijacked accounts publish malicious versions of popular packages; an older version is safer.',
      },
    ];
  }
  return [];
}

/** Enough people use it. */
function checkPopularity(f: PackageFacts, policy: Policy): Finding[] {
  if (f.weeklyDownloads === null) {
    // Maven repositories and the Go module proxy publish no download counts at all, so there is nothing to say per package.
    if (f.firstParty || f.knownPopular || f.ecosystem === 'maven' || f.ecosystem === 'go') return [];
    return [{ check: 'popularity', severity: 'info', message: 'Weekly downloads unknown.' }];
  }
  if (f.weeklyDownloads < policy.lowDownloads) {
    return [
      {
        check: 'popularity',
        severity: 'warn',
        message: `Only ${count(f.weeklyDownloads)} weekly downloads.`,
      },
    ];
  }
  return [];
}

function isEstablished(f: PackageFacts, policy: Policy, now: Date): boolean {
  return (
    f.createdAt !== undefined &&
    now.getTime() - f.createdAt.getTime() >= policy.establishedAgeDays * DAY_MS &&
    (f.knownPopular !== undefined || (f.weeklyDownloads !== null && f.weeklyDownloads >= policy.establishedDownloads))
  );
}

const scriptList = (scripts: Record<string, string>): string =>
  Object.entries(scripts)
    .map(([hook, cmd]) => `${hook}: ${cmd.length > 80 ? `${cmd.slice(0, 77)}...` : cmd}`)
    .join('; ');

/** Code that runs on the machine at install time (for crates: when they are built). */
function checkInstallScripts(f: PackageFacts, policy: Policy, now: Date): Finding[] {
  if (Object.keys(f.installScripts).length === 0) return [];
  const crate = f.ecosystem === 'crates';
  const when = crate ? 'at build time' : 'at install time';
  const list = scriptList(f.installScripts);
  const finding = (severity: Severity, message: string): Finding[] => [{ check: 'install-scripts', severity, message }];
  const notEstablished =
    `is not an established package (${policy.establishedAgeDays}+ days old with ` +
    `${count(policy.establishedDownloads)}+ weekly downloads)`;

  if (isEstablished(f, policy, now)) {
    const usual = !crate
      ? 'Common for packages with native binaries; make sure that is expected.'
      : f.installScripts['build script'] !== undefined
        ? 'Many crates have one (to detect the compiler or build native code); make sure that is expected.'
        : 'Derive and attribute macros work this way; make sure that is expected.';
    // Many everyday packages do (esbuild, serde): no reason to stop an agent, which blocks on warnings.
    return policy.relaxed || policy.agent !== undefined
      ? finding('info', `Runs code ${when} (${list}).`)
      : finding('warn', `Runs code ${when} (${list}). ${usual}`);
  }
  if (!policy.relaxed) return finding('block', `Runs code ${when} (${list}) and ${notEstablished}.`);
  // --relaxed: only obscure packages are still blocked for running install scripts.
  if (f.weeklyDownloads !== null && f.weeklyDownloads < policy.lowDownloads) {
    return finding(
      'block',
      `Runs code ${when} (${list}) and has only ${count(f.weeklyDownloads)} weekly downloads. ` +
        'Blocked even with --relaxed.',
    );
  }
  return finding('warn', `Runs code ${when} (${list}) and ${notEstablished}. Allowed because of --relaxed.`);
}

const LOOKALIKE_TEXT: Record<Lookalike['how'], (l: Lookalike) => string> = {
  typo: (l) => `Name is very close to the popular package "${l.target}".`,
  'same-letters': (l) => `Name is the popular package "${l.target}" with different separators or capitals.`,
  'look-alike': (l) => `Name looks like the popular package "${l.target}" written with look-alike characters (rn for m, 1 for l, 0 for o).`,
  reordered: (l) => `Name is the popular package "${l.target}" with its words reordered.`,
  'added-word': (l) => `Name is the popular package "${l.target}" with "${l.extra}" added.`,
  scope: (l) => `Name copies the scoped package "${l.target}" without its scope.`,
  host: (l) => `Name is the popular module "${l.target}" on another host.`,
};

/** The name imitates a popular package (typosquatting and combosquatting). */
function checkNameSimilarity(
  f: PackageFacts,
  policy: Policy,
  now: Date,
  popular: ReadonlySet<string>,
  extended: ReadonlySet<string> | undefined,
): Finding[] {
  if (f.firstParty || f.knownPopular) return [];
  const downloads = f.weeklyDownloads;
  if (downloads !== null && downloads >= policy.lookalikeTrustedDownloads) return [];
  let found: Lookalike | undefined;
  if (f.ecosystem === 'maven') {
    const target = findMavenLookalike(f.name, popular);
    found = target === undefined ? undefined : { target, how: 'typo', strong: true };
  } else if (f.ecosystem === 'go') {
    found = findGoLookalike(f.name, popular);
  } else {
    found = findLookalikeDetailed(comparableName(f), popular, extended, f.ecosystem);
  }
  if (found === undefined) return [];
  const message = `${LOOKALIKE_TEXT[found.how](found)} Typosquats copy popular names; check which one you meant.`;
  const finding = (severity: Severity, extra = ''): Finding[] => [{ check: 'name-similarity', severity, message: message + extra }];
  // Maven repositories and the Go module proxy publish no download counts, so a lookalike there can only be flagged.
  if (f.ecosystem === 'maven' || f.ecosystem === 'go') return finding('warn');
  if (found.strong) {
    // A near-copy of one of the best-known names.
    if (downloads === null) return finding('block', " Its weekly downloads are unknown, so it can't be told apart from a typosquat.");
    return finding(downloads < policy.establishedDownloads ? 'block' : 'warn');
  }
  // Looser matches (added words, the longer list): plenty of real packages look like this, so
  // only little-used ones that are fairly new are blocked; older ones are flagged.
  if (downloads !== null && downloads >= policy.establishedDownloads) return [];
  const recent = f.createdAt === undefined || now.getTime() - f.createdAt.getTime() < policy.establishedAgeDays * DAY_MS;
  if (downloads === null) return finding(recent ? 'block' : 'warn', ' Its weekly downloads are unknown.');
  return finding(downloads < policy.lowDownloads && recent ? 'block' : 'warn');
}

function checkDeprecation(f: PackageFacts): Finding[] {
  const out: Finding[] = [];
  if (f.deprecated) out.push({ check: 'deprecation', severity: 'warn', message: `Deprecated: ${f.deprecated}` });
  if (f.yanked !== undefined) {
    out.push({
      check: 'deprecation',
      severity: 'warn',
      message: `Version ${f.version} was yanked (withdrawn) by its maintainers${f.yanked ? `: ${f.yanked.replace(/\.+$/, '')}` : ''}.`,
    });
  }
  return out;
}

// --- signs of a hijacked release -----------------------------------------------------------
// Each compares the release being installed with the one before it, using what the registry
// lookup already returned, so none of them costs a request.

/** Script commands compared with their spacing normalised: "node  x.js" and "node x.js" run the same. */
const scriptKey = (command: string): string => command.replace(/\s+/g, ' ').trim();

/** npm: lifecycle hooks this version adds that run a command the version before didn't (a renamed hook isn't new code). */
function addedNpmHooks(now: Record<string, string>, before: Record<string, string>): Record<string, string> {
  const oldCommands = new Set(Object.values(before).map(scriptKey));
  return Object.fromEntries(Object.entries(now).filter(([hook, command]) => !Object.hasOwn(before, hook) && !oldCommands.has(scriptKey(command))));
}

/** This version runs install code and the version before it didn't, or (npm) adds a hook to the ones it had. */
function checkNewInstallScript(f: PackageFacts, policy: Policy): Finding[] {
  const before = f.previous?.installScripts;
  if (before === undefined || Object.keys(f.installScripts).length === 0) return [];
  if (Object.keys(before).length > 0) {
    // Other registries' "scripts" are files found in the package, not hooks: only npm's can be compared one by one.
    const added = f.ecosystem === 'npm' ? addedNpmHooks(f.installScripts, before) : {};
    if (Object.keys(added).length === 0) return [];
    return [
      {
        check: 'new-install-script',
        severity: policy.relaxed ? 'warn' : 'block',
        message:
          `${f.version} adds an install script ${f.previous!.version} didn't have (${scriptList(added)}). ` +
          'Hijacked packages often add one in a new release.',
      },
    ];
  }
  if (f.ecosystem === 'pypi') {
    // Wheels are often uploaded a little after the source release, so this one only warns.
    return [
      {
        check: 'new-install-script',
        severity: 'warn',
        message: `${f.version} has no wheel for this machine, so its build code would run; ${f.previous!.version} had one.`,
      },
    ];
  }
  const when = f.ecosystem === 'crates' ? 'at build time' : 'at install time';
  return [
    {
      check: 'new-install-script',
      severity: policy.relaxed ? 'warn' : 'block',
      message:
        `${f.version} runs code ${when} (${scriptList(f.installScripts)}) and ${f.previous!.version} before it didn't. ` +
        'Hijacked packages often add an install script in a new release.',
    },
  ];
}

/** The release before was built and signed by CI; this one wasn't. */
function checkProvenance(f: PackageFacts): Finding[] {
  if (f.previous?.provenance !== true || f.release?.provenance !== false) return [];
  const what = f.ecosystem === 'pypi' ? 'PyPI attestations' : 'npm provenance';
  return [
    {
      check: 'provenance',
      severity: 'warn',
      message:
        `${f.version} was published without ${what}, but ${f.previous.version} before it was built and signed by CI. ` +
        'A release from outside the usual pipeline can mean a stolen token.',
    },
  ];
}

/** npm: published by an account that never published this package before (and not from CI). */
function checkNewPublisher(f: PackageFacts): Finding[] {
  const publisher = f.release?.publisher;
  if (publisher === undefined || f.publisherKnown !== false || f.release?.provenance === true) return [];
  if ((f.releaseCount ?? 0) < 2) return [];
  // Alone this is common (new maintainers, new release accounts), so it is a note; with another
  // sign of a hijacked release it blocks (see evaluate).
  return [
    {
      check: 'new-publisher',
      severity: 'info',
      message: `${f.version} was published by "${publisher}", who never published an earlier version of this package.`,
    },
  ];
}

/** A new release after a long silence: abandoned packages get taken over. */
function checkDormant(f: PackageFacts, now: Date): Finding[] {
  const published = f.versionPublishedAt;
  const before = f.lastReleaseBefore;
  if (!published || !before) return [];
  const gapDays = (published.getTime() - before.getTime()) / DAY_MS;
  if (gapDays < DORMANT_DAYS || now.getTime() - published.getTime() > DORMANT_RECENT_DAYS * DAY_MS) return [];
  const years = Math.floor(gapDays / 365);
  // Alone a note (projects do come back); with another sign of a hijacked release it blocks.
  return [
    {
      check: 'dormant',
      severity: 'info',
      message:
        `${f.version} came out ${ago(published, now)}, the first release in ${years === 1 ? 'over a year' : `${years} years`}. ` +
        'Abandoned packages are sometimes taken over by someone new.',
    },
  ];
}

const majorOf = (version: string): number | undefined => {
  const m = /^v?(\d+)/.exec(version);
  return m ? Number(m[1]) : undefined;
};

/** Version numbers like 99.0.0, or a jump from 1.2.3 to 900.0.0: dependency-confusion attacks use them to win. */
/** Calendar versions: 2024.1.0, 20231013. Not the 99.0.0 of a dependency-confusion attack. */
function looksLikeDate(major: number): boolean {
  return (major >= 1990 && major <= 2100) || (major >= 19900101 && major <= 21001231);
}

function checkVersionJump(f: PackageFacts): Finding[] {
  // Needs the release history; Maven lookups don't read it.
  if (f.version === undefined || f.knownPopular || f.releaseCount === undefined) return [];
  const major = majorOf(f.version);
  if (major === undefined || major < 50 || looksLikeDate(major)) return [];
  const previousMajor = f.previous ? majorOf(f.previous.version) : undefined;
  if (previousMajor !== undefined && major < 10 * Math.max(1, previousMajor)) return [];
  const few = (f.releaseCount ?? 0) <= 2;
  const message =
    previousMajor === undefined
      ? `${f.version} is the first release, numbered ${major}.x.`
      : `The version number jumps from ${f.previous!.version} to ${f.version}.`;
  return [
    {
      check: 'version-jump',
      severity: few ? 'block' : 'warn',
      message: `${message} Dependency-confusion attacks publish huge version numbers so they win over a private package of the same name.`,
    },
  ];
}

/** A release far bigger than the one before. */
function checkSizeJump(f: PackageFacts): Finding[] {
  const now = f.release?.size;
  const before = f.previous?.size;
  if (now === undefined || before === undefined || before <= 0) return [];
  if (now < before * SIZE_RATIO || now - before < SIZE_MIN_GROWTH) return [];
  const mb = (n: number) => `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)} MB`;
  return [
    {
      check: 'size-jump',
      severity: 'warn',
      message: `${f.version} is ${mb(now)}, ${Math.round(now / before)} times the size of ${f.previous!.version} (${mb(before)}).`,
    },
  ];
}

/** Signs of a hijacked release that mean little alone but a lot together. */
const TAKEOVER_SIGNS: ReadonlySet<string> = new Set(['new-install-script', 'provenance', 'new-publisher', 'dormant']);
/**
 * A PyPI name that is what you import, not what you install: "pip install sklearn" for
 * scikit-learn. Only for packages asked for by name; a package's own dependencies are the
 * author's choice.
 */
function checkImportName(f: PackageFacts, policy: Policy): Finding[] {
  if (f.ecosystem !== 'pypi' || f.firstParty) return [];
  const hint = importNameHint(f.name);
  if (hint === undefined) return [];
  if (hint.kind === 'stdlib') {
    return [
      {
        check: 'name-similarity',
        severity: 'warn',
        message:
          `${hint.importName} comes with Python (it is in the standard library), so you probably don't need to install it. ` +
          `The ${f.name} project on PyPI is a backport or a different library.` +
          (hint.note ? ` ${hint.note}` : ''),
      },
    ];
  }
  // A placeholder that installs the right project ("bs4" -> beautifulsoup4) is fine.
  if (f.release?.dependencies?.[normalizePypiName(hint.target)] !== undefined) return [];
  return [
    {
      check: 'name-similarity',
      severity: policy.relaxed ? 'warn' : 'block',
      message: `"import ${hint.importName}" comes from ${hint.target}, and this ${f.name} is a different project. Did you mean "${hint.target}"?`,
    },
  ];
}

/**
 * The signs about the release itself. A new publisher after a long silence, with neither of
 * these, is also how new maintainers revive a package (create-ecdh 4.0.5, cors 2.8.6), so that
 * pair only warns.
 */
const STRONG_TAKEOVER_SIGNS: ReadonlySet<string> = new Set(['new-install-script', 'provenance']);

type CheckRun = (f: PackageFacts, policy: Policy, now: Date, popular: ReadonlySet<string>, extended: ReadonlySet<string> | undefined, direct: boolean) => Finding[];

const CHECKS_IN_ORDER: Array<[CheckId, CheckRun]> = [
  ['age', (f, p, n) => checkAge(f, p, n)],
  ['cooldown', (f, p, n) => checkCooldown(f, p, n)],
  ['popularity', (f, p) => checkPopularity(f, p)],
  ['install-scripts', (f, p, n) => checkInstallScripts(f, p, n)],
  [
    'name-similarity',
    (f, p, n, pop, ext, direct) => {
      const imported = direct ? checkImportName(f, p) : [];
      return imported.length > 0 ? imported : checkNameSimilarity(f, p, n, pop, ext);
    },
  ],
  ['deprecation', (f) => checkDeprecation(f)],
  ['new-install-script', (f, p) => checkNewInstallScript(f, p)],
  ['provenance', (f) => checkProvenance(f)],
  ['new-publisher', (f) => checkNewPublisher(f)],
  ['dormant', (f, _p, n) => checkDormant(f, n)],
  ['version-jump', (f) => checkVersionJump(f)],
  ['size-jump', (f) => checkSizeJump(f)],
];

/**
 * Runs every enabled check on what the registry said. A package that doesn't exist gets only
 * the existence finding. `extended` is the long list of popular names, when it was loaded.
 */
export function evaluate(
  facts: PackageFacts,
  policy: Policy,
  now: Date,
  popular: ReadonlySet<string>,
  extended?: ReadonlySet<string>,
  /** False for a package's dependencies, which the user didn't name. */
  direct = true,
): Finding[] {
  const existence = checkExistence(facts, popular, extended);
  if (existence.length > 0) return existence;
  const findings: Finding[] = [];
  for (const [id, run] of CHECKS_IN_ORDER) if (policy.checks.has(id)) findings.push(...run(facts, policy, now, popular, extended, direct));

  const signs = findings.filter((f) => TAKEOVER_SIGNS.has(f.check));
  if (signs.length >= 2 && !signs.every((s) => s.severity === 'block')) {
    const list = signs.map((s) => s.check).join(', ');
    findings.push(
      signs.some((s) => STRONG_TAKEOVER_SIGNS.has(s.check))
        ? { check: 'takeover', severity: 'block', message: `${signs.length} signs of a hijacked release together (${list}), so it is blocked.` }
        : {
            check: 'takeover',
            severity: 'warn',
            message:
              `A new publisher released this after a long silence (${list}). Abandoned packages get taken over this way, ` +
              'but new maintainers also revive them like this: check who published it before relying on it.',
          },
    );
  }
  return findings;
}

/**
 * Whether the long list of popular names could change the outcome: the package is missing
 * (better "did you mean") or is a little-used name that might imitate one.
 */
export function wantsExtendedNames(facts: PackageFacts, policy: Policy, popular: ReadonlySet<string>): boolean {
  if (facts.ecosystem === 'maven' || facts.ecosystem === 'go') return false;
  if (!facts.exists) return true;
  if (!policy.checks.has('name-similarity') || facts.firstParty || facts.knownPopular) return false;
  if (popular.has(comparableName(facts))) return false;
  return facts.weeklyDownloads === null || facts.weeklyDownloads < policy.establishedDownloads;
}

export function verdictOf(findings: Finding[], strict: boolean): Verdict {
  if (findings.some((f) => f.severity === 'block')) return 'block';
  if (findings.some((f) => f.severity === 'warn')) return strict ? 'block' : 'warn';
  return 'pass';
}

export function combineVerdicts(verdicts: Verdict[]): Verdict {
  if (verdicts.includes('block')) return 'block';
  if (verdicts.includes('warn')) return 'warn';
  return 'pass';
}
