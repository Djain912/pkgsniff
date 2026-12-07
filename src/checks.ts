import { ago, count, DAY_MS, HOUR_MS } from './format.js';
import { crateKey } from './adapters/crate-spec.js';
import { normalizePypiName } from './adapters/pypi.js';
import { findLookalike, findMavenLookalike, suggestMavenName, suggestName } from './similarity.js';
import type { Finding, PackageFacts, Policy, Severity, Verdict } from './types.js';

export const DEFAULT_POLICY: Policy = {
  strict: false,
  relaxed: false,
  minPackageAgeDays: 30,
  versionCooldownHours: 72,
  lowDownloads: 1_000,
  establishedAgeDays: 180,
  establishedDownloads: 10_000,
  lookalikeTrustedDownloads: 100_000,
};

const hostOf = (url: string): string => url.replace(/^https?:\/\//, '').replace(/\/.*$/, '');

/** The name as the registry compares it: PyPI ignores case and - _ . differences, crates.io case and - _. */
const comparableName = (f: PackageFacts): string =>
  f.ecosystem === 'pypi' ? normalizePypiName(f.name) : f.ecosystem === 'crates' ? crateKey(f.name) : f.name;

/** "Maven Central", "pypi.org". */
const registryLabel = (f: PackageFacts): string => f.registryName ?? hostOf(f.registry);

/** Check 1: the package exists and has an installable version. */
function checkExistence(f: PackageFacts, popular: ReadonlySet<string>): Finding[] {
  if (!f.exists) {
    const guess = f.ecosystem === 'maven' ? suggestMavenName(f.name, popular) : suggestName(comparableName(f), popular);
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
    return [{ check: 'existence', severity: 'block', message: `Cannot be installed: ${f.unresolvable}.` }];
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

/** Check 2: the package, and the version being installed, have been public long enough. */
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
  if (now.getTime() - f.createdAt.getTime() < policy.minPackageAgeDays * DAY_MS) {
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
  const cooldown = `${policy.versionCooldownHours} hours`;
  if (f.skippedNewer) {
    return [
      {
        check: 'age',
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
        check: 'age',
        severity: 'warn',
        message:
          `Version ${f.version} came out ${ago(f.versionPublishedAt, now)} (less than ${cooldown}). ` +
          'Hijacked accounts publish malicious versions of popular packages; an older version is safer.',
      },
    ];
  }
  return [];
}

/** Check 3: enough people use it. */
function checkPopularity(f: PackageFacts, policy: Policy): Finding[] {
  if (f.weeklyDownloads === null) {
    // Maven repositories publish no download counts at all, so there is nothing to say per artifact.
    if (f.firstParty || f.knownPopular || f.ecosystem === 'maven') return [];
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

/** Check 4: code that runs on the machine at install time (for crates: when they are built). */
function checkInstallScripts(f: PackageFacts, policy: Policy, now: Date): Finding[] {
  const scripts = Object.entries(f.installScripts);
  if (scripts.length === 0) return [];
  const crate = f.ecosystem === 'crates';
  const when = crate ? 'at build time' : 'at install time';
  const list = scripts
    .map(([hook, cmd]) => `${hook}: ${cmd.length > 80 ? `${cmd.slice(0, 77)}...` : cmd}`)
    .join('; ');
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
    return policy.relaxed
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

/** Check 5: the name imitates a popular package (typosquatting). */
function checkNameSimilarity(f: PackageFacts, policy: Policy, popular: ReadonlySet<string>): Finding[] {
  if (f.firstParty || f.knownPopular) return [];
  const target = f.ecosystem === 'maven' ? findMavenLookalike(f.name, popular) : findLookalike(comparableName(f), popular);
  if (target === undefined) return [];
  const downloads = f.weeklyDownloads;
  if (downloads !== null && downloads >= policy.lookalikeTrustedDownloads) return [];
  const message = `Name is very close to the popular package "${target}". Typosquats copy popular names; check which one you meant.`;
  // Maven repositories publish no download counts, so a lookalike there can only be flagged.
  if (f.ecosystem === 'maven') return [{ check: 'name-similarity', severity: 'warn', message }];
  if (downloads === null) {
    // The count couldn't be fetched (or a private registry has none): fail closed.
    return [
      {
        check: 'name-similarity',
        severity: 'block',
        message: `${message} Its weekly downloads are unknown, so it can't be told apart from a typosquat.`,
      },
    ];
  }
  return [{ check: 'name-similarity', severity: downloads < policy.establishedDownloads ? 'block' : 'warn', message }];
}

function checkDeprecation(f: PackageFacts): Finding[] {
  const out: Finding[] = [];
  if (f.deprecated) out.push({ check: 'deprecation', severity: 'warn', message: `Deprecated: ${f.deprecated}` });
  if (f.yanked !== undefined) {
    out.push({
      check: 'deprecation',
      severity: 'warn',
      message: `Version ${f.version} was yanked (withdrawn) by its maintainers${f.yanked ? `: ${f.yanked}` : ''}.`,
    });
  }
  return out;
}

/** Runs every check. A package that doesn't exist gets only the existence finding. */
export function evaluate(
  facts: PackageFacts,
  policy: Policy,
  now: Date,
  popular: ReadonlySet<string>,
): Finding[] {
  const existence = checkExistence(facts, popular);
  if (existence.length > 0) return existence;
  return [
    ...checkAge(facts, policy, now),
    ...checkPopularity(facts, policy),
    ...checkInstallScripts(facts, policy, now),
    ...checkNameSimilarity(facts, policy, popular),
    ...checkDeprecation(facts),
  ];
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
