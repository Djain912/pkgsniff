import { combineVerdicts, evaluate, isYoung, verdictOf, wantsExtendedNames } from './checks.js';
import { versionKey } from './adapters/pep440.js';
import { importNameHint } from './import-names.js';
import { osvFindings, osvWanted, startOsv, type OsvResult } from './osv.js';
import { goPrivateMatch, matchesNamePattern, privateScopeOf } from './private-names.js';
import {
  RegistryError,
  type AllowRule,
  type CheckId,
  type Ecosystem,
  type EcosystemAdapter,
  type Finding,
  type LookupContext,
  type PackageFacts,
  type PackageReport,
  type PackageRequest,
  type Policy,
  type Verdict,
} from './types.js';

export type Mode = 'default' | 'strict' | 'agent' | 'relaxed';

export interface GuardResult {
  ecosystem: Ecosystem;
  reports: PackageReport[];
  verdict: Verdict;
  elapsedMs: number;
  mode: Mode;
  /** The AI agent installing, in agent mode. */
  agent?: string;
  /** The checks that ran. */
  checks: CheckId[];
}

/** How many dependencies are looked up at once. */
const DEPENDENCY_CONCURRENCY = 8;
/**
 * How many packages are looked up at once. Checking 150 at once timed out on npm (the big
 * registry documents queue behind each other) and set off the downloads API's rate limit.
 */
const LOOKUP_CONCURRENCY = 16;

const comparable = (ecosystem: Ecosystem, name: string): string =>
  ecosystem === 'pypi'
    ? name.toLowerCase().replace(/[-_.]+/g, '-')
    : ecosystem === 'crates'
      ? name.toLowerCase().replace(/-/g, '_')
      : ecosystem === 'rubygems'
        ? name.toLowerCase()
        : name;

/** Names kept on a private registry: never sent to OSV.dev. */
const isPrivate = (ecosystem: Ecosystem, name: string, ctx: LookupContext): boolean =>
  ctx.policy.checks.has('private-names') &&
  ((ecosystem === 'npm' && privateScopeOf(name, ctx.privateScopes) !== undefined) ||
    (ecosystem === 'go' && goPrivateMatch(name, ctx.privateScopes) !== undefined) ||
    matchesNamePattern(ecosystem, name, ctx.policy.privateNames));

/** The public registry whose JSON API has dependency metadata, per ecosystem that reads it there. */
const DEPENDENCY_API_REGISTRY: Partial<Record<Ecosystem, string>> = {
  pypi: 'https://pypi.org/simple',
  rubygems: 'https://rubygems.org',
};

/** The long list of popular names, loaded only when it could change the outcome. */
async function extendedFor(adapter: EcosystemAdapter, facts: PackageFacts, policy: Policy): Promise<ReadonlySet<string> | undefined> {
  if (!adapter.extendedNames || !wantsExtendedNames(facts, policy, adapter.popularNames)) return undefined;
  try {
    return await adapter.extendedNames();
  } catch {
    return undefined;
  }
}

/** Names you keep on a private registry: they skip the checks, or are blocked if someone published them publicly. */
async function privateReport(
  adapter: EcosystemAdapter,
  request: PackageRequest,
  ctx: LookupContext,
): Promise<PackageReport | undefined> {
  if (!ctx.policy.checks.has('private-names')) return undefined;
  const scope = adapter.ecosystem === 'npm' ? privateScopeOf(request.name, ctx.privateScopes) : undefined;
  const goPrivate = adapter.ecosystem === 'go' ? goPrivateMatch(request.name, ctx.privateScopes) : undefined;
  if (scope || goPrivate) {
    const message = scope ? `Comes from your private registry (${scope}, set in .npmrc); not checked.` : `A private module (${goPrivate}); not checked.`;
    return {
      request,
      findings: [{ check: 'private-names', severity: 'info', message }],
      verdict: 'pass',
      installSpec: request.raw,
    };
  }
  // With another registry set, that registry is the private one and is checked normally.
  if (ctx.registry || !matchesNamePattern(adapter.ecosystem, request.name, ctx.policy.privateNames)) return undefined;
  let facts: PackageFacts;
  try {
    facts = await adapter.lookup(request, ctx);
  } catch (err) {
    if (!(err instanceof RegistryError)) throw err;
    const findings: Finding[] = [
      { check: 'registry', severity: 'block', message: `${err.message}. Could not check that the private name "${request.name}" is not taken publicly, so it is blocked.` },
    ];
    return { request, findings, verdict: 'block' };
  }
  if (facts.exists) {
    return {
      request,
      facts,
      findings: [
        {
          check: 'private-names',
          severity: 'block',
          message:
            `"${request.name}" is one of your private package names, but a package with that name is on the public registry. ` +
            'This is how dependency-confusion attacks work: install it from your private registry by its exact version.',
        },
      ],
      verdict: 'block',
    };
  }
  return {
    request,
    findings: [{ check: 'private-names', severity: 'info', message: 'One of your private package names, and not on the public registry; not checked.' }],
    verdict: 'pass',
    installSpec: request.raw,
  };
}

/**
 * "pip install bs4" installs a placeholder that depends on beautifulsoup4, which is fine; telling
 * it from a different project under an import name needs its dependencies. PyPI's come with a
 * separate request, made only for these few names.
 */
async function loadImportNameDependencies(adapter: EcosystemAdapter, facts: PackageFacts, ctx: LookupContext): Promise<void> {
  if (facts.ecosystem !== 'pypi' || !facts.exists || facts.version === undefined || ctx.nested) return;
  if (!ctx.policy.checks.has('name-similarity') || facts.release?.dependencies !== undefined) return;
  if (importNameHint(facts.name)?.kind !== 'package') return;
  const deps = await adapter.dependenciesOf?.(facts, facts.version, ctx);
  if (deps === undefined) return;
  facts.release = { ...(facts.release ?? { version: facts.version }), dependencies: deps };
}

async function checkOne(
  adapter: EcosystemAdapter,
  request: PackageRequest,
  ctx: LookupContext,
  osv: Promise<OsvResult>,
): Promise<PackageReport> {
  const privately = await privateReport(adapter, request, ctx);
  if (privately) return privately;
  // Checks a config file allows for this package are off for it alone, not for its dependencies. An entry
  // for some versions waits for the version: until then its checks run, so the lookup has what they need.
  const matching = ctx.policy.allow.filter((rule) => rule.ecosystem === adapter.ecosystem && matchesNamePattern(rule.ecosystem, request.name, [rule.name]));
  const without = (policy: Policy, off: ReadonlySet<CheckId>): Policy =>
    off.size === 0 ? policy : { ...policy, checks: new Set([...policy.checks].filter((id) => !off.has(id))) };
  const always = new Set(matching.filter((rule) => !rule.versions).flatMap((rule) => rule.checks));
  const own: LookupContext = always.size === 0 ? ctx : { ...ctx, policy: without(ctx.policy, always) };
  let facts: PackageFacts;
  try {
    facts = await adapter.lookup(request, own);
  } catch (err) {
    if (!(err instanceof RegistryError)) throw err;
    // Fail closed: what can't be verified isn't installed.
    return {
      request,
      findings: [{ check: 'registry', severity: 'block', message: `${err.message}. Could not verify it, so it is blocked.` }],
      verdict: 'block',
    };
  }
  await loadImportNameDependencies(adapter, facts, own);
  // PyPI spells one version several ways (2.0, 2.0.0).
  const same = (v: string) => facts.version !== undefined && (adapter.ecosystem === 'pypi' ? versionKey(v) === versionKey(facts.version) : v === facts.version);
  const allowed = matching.filter((rule) => !rule.versions || rule.versions.some(same));
  const off = new Set(allowed.flatMap((rule) => rule.checks));
  // Allowing age accepts a new package and so its first release: cooldown is quiet about it, as where age blocks it.
  // A later release is checked as any other: a brand-new one is how a hijack shows.
  const first = facts.previous === undefined && (facts.releaseCount ?? 1) <= 1;
  const judged = without(own.policy, new Set([...off, ...(off.has('age') && first && isYoung(facts, ctx.policy, ctx.now) ? (['cooldown'] as const) : [])]));
  const findings = evaluate(facts, judged, ctx.now, adapter.popularNames, await extendedFor(adapter, facts, own.policy), !ctx.nested);
  // The known-malware answer and the dependency checks are awaited together, not one after the other.
  const known = async (): Promise<Finding[]> => {
    if (!facts.exists || facts.version === undefined || !osvWanted(own.policy)) return [];
    // The registry's spelling may differ from what was typed (crates.io, PyPI): ask again under it.
    const step1 =
      comparable(facts.ecosystem, facts.name) === comparable(facts.ecosystem, request.name)
        ? await osv
        : (await startOsv(ctx, facts.ecosystem, [facts.name]))[0]!;
    return osvFindings(own, facts, step1);
  };
  const dependencies = !ctx.nested && verdictOf(findings, false) !== 'block' ? dependencyFindings(adapter, facts, ctx, off.has('age'), request.extras) : Promise.resolve([]);
  const [knownFindings, dependencyResults] = await Promise.all([known(), dependencies]);
  findings.push(...knownFindings, ...dependencyResults);
  if (allowed.length > 0) {
    const ids = [...off].filter((id) => ctx.policy.checks.has(id));
    const from = [...new Set(allowed.filter((r) => r.checks.some((id) => ids.includes(id))).map(acceptedBy))].join('; ');
    if (ids.length > 0) findings.push({ check: 'allow', severity: 'info', message: `Not checked for this package: ${ids.join(', ')} (allowed in ${from}).` });
  }
  // Entries for other versions, that would have turned off something still on.
  const elsewhere = matching.filter((rule) => !allowed.includes(rule) && rule.checks.some((id) => !off.has(id)));
  if (elsewhere.length > 0 && facts.version !== undefined) {
    const versions = [...new Set(elsewhere.flatMap((rule) => rule.versions ?? []))].join(', ');
    const checks = [...new Set(elsewhere.flatMap((rule) => rule.checks.filter((id) => !off.has(id))))].join(', ');
    findings.push({
      check: 'allow',
      severity: 'info',
      message: `${checks} allowed in ${[...new Set(elsewhere.map((r) => r.from))].join(', ')} for ${versions} only, not ${facts.version}.`,
    });
  }
  const verdict = verdictOf(findings, ctx.policy.strict || ctx.policy.agent !== undefined);
  const report: PackageReport = { request, facts, findings, verdict };
  if (verdict !== 'block') report.installSpec = adapter.pinnedSpec(request, facts);
  return report;
}

/** "<file>: <reason>, until <day>", for the report's note. */
const acceptedBy = (rule: AllowRule): string =>
  `${rule.from}${rule.reason ? `: ${rule.reason}` : ''}${rule.expires ? `${rule.reason ? ',' : ':'} until ${rule.expires}` : ''}`;

/** Runs `work` over `items`, at most `limit` at a time. */
async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]!);
    }
  });
  await Promise.all(lanes);
  return out;
}

/**
 * The package's own registry dependencies: the ones this version adds (new-dependencies), or
 * all of them (dependencies, --deep). Each is checked like a package of its own, at the
 * version the package manager would pick, and only its blocking findings are reported.
 */
async function dependencyFindings(
  adapter: EcosystemAdapter,
  facts: PackageFacts,
  ctx: LookupContext,
  ageAllowed: boolean,
  extras: readonly string[] = [],
): Promise<Finding[]> {
  const all = ctx.policy.checks.has('dependencies');
  const added = ctx.policy.checks.has('new-dependencies');
  if ((!all && !added) || !adapter.dependencyRequest || !facts.exists || facts.version === undefined) return [];
  // A first release has nothing to compare with: the age check covers new packages. Where age is
  // allowed for this one, nothing did, so all its dependencies are checked.
  const firstRelease = facts.previous === undefined;
  if (!all && firstRelease && !ageAllowed) return [];

  // Extras change which requirements apply, so a dependencies list read without them isn't used.
  const useExtras = extras.length > 0;
  let deps = useExtras ? undefined : facts.release?.dependencies;
  let before = useExtras ? undefined : facts.previous?.dependencies;
  const readDeps = adapter.dependenciesOf !== undefined && facts.registry.replace(/\/+$/, '') === DEPENDENCY_API_REGISTRY[facts.ecosystem];
  const wantBefore = !all && facts.previous !== undefined;
  let failed = false;
  if (readDeps && (deps === undefined || (wantBefore && before === undefined))) {
    // PyPI and RubyGems: from their JSON APIs (both versions at once; cached for good).
    [deps, before] = await Promise.all([
      deps ?? adapter.dependenciesOf!(facts, facts.version, ctx, extras),
      wantBefore ? (before ?? adapter.dependenciesOf!(facts, facts.previous!.version, ctx, extras)) : Promise.resolve(before),
    ]);
    failed = deps === undefined || (wantBefore && before === undefined);
  }
  const check: CheckId = all ? 'dependencies' : 'new-dependencies';
  if (deps === undefined) {
    // A source that doesn't publish dependency metadata (a custom index) isn't a failure; a failed read is.
    if (failed) return [{ check, severity: 'warn', message: `Could not read the dependencies of ${facts.name}@${facts.version}, so the dependency checks did not run.` }];
    return [];
  }
  if (failed) {
    return [{ check, severity: 'warn', message: `Could not read the dependencies of ${facts.name}@${facts.previous!.version}, so new-dependencies could not compare this release.` }];
  }
  const isNew = (name: string) =>
    before !== undefined && !Object.keys(before).some((b) => comparable(facts.ecosystem, b) === comparable(facts.ecosystem, name));
  const picked = Object.entries(deps).filter(([name]) => all || firstRelease || isNew(name));
  if (picked.length === 0) return [];

  const checks = new Set(ctx.policy.checks);
  checks.delete('cooldown'); // the package manager picks the newest matching version, however new
  // The stale-version check is about the version the agent asked for; a dependency's version isn't its choice.
  if (ctx.policy.staleVersions) checks.delete('vulnerabilities');
  const depCtx: LookupContext = { ...ctx, nested: true, policy: { ...ctx.policy, checks } };
  const requests = picked.map(([name, req]) => ({ name, req, request: adapter.dependencyRequest!(name, req) }));
  const checkable = requests.filter((r) => r.request !== undefined);
  const publicOnes = checkable.filter((r) => !isPrivate(facts.ecosystem, r.request!.name, depCtx));
  const osv = startOsv(depCtx, facts.ecosystem, publicOnes.map((r) => r.request!.name));
  const osvFor = (r: (typeof checkable)[number]) => {
    const i = publicOnes.indexOf(r);
    return i === -1 ? Promise.resolve({}) : osv.then((all) => all[i] ?? {});
  };
  const reports = await mapLimit(checkable, DEPENDENCY_CONCURRENCY, (r) =>
    checkOne(adapter, r.request!, depCtx, osvFor(r)).catch(
      // checkOne turns registry errors into findings itself; anything else leaves the dependency unchecked, so it blocks.
      (e: unknown): PackageReport => ({
        request: r.request!,
        findings: [
          { check: 'registry', severity: 'block', message: `Could not check it (${e instanceof Error ? e.message : String(e)}), so it is blocked.` },
        ],
        verdict: 'block',
      }),
    ),
  );

  const findings: Finding[] = [];
  for (const { name, req } of requests.filter((r) => r.request === undefined)) {
    // A URL, git or file dependency: its code comes from wherever it points, and nothing checks it there.
    findings.push({
      check,
      severity: isNew(name) ? 'block' : 'warn',
      message: `Dependency "${name}"${isNew(name) ? ' (new in this version)' : ''} comes from ${JSON.stringify(req)}, not from the registry, so it can't be checked.`,
    });
  }
  reports.forEach((report, i) => {
    const { name, req } = checkable[i]!;
    const label = `Dependency "${name}${req && req !== '*' ? `@${req}` : ''}"${isNew(name) ? ' (new in this version)' : ''}`;
    for (const f of report.findings) {
      if (f.severity === 'block') findings.push({ check, severity: 'block', message: `${label}: ${f.message}` });
    }
  });
  if (all) {
    // Warnings a dependency has don't block the package, even where they would block the dependency itself.
    const blocked = reports.filter((r) => r.findings.some((f) => f.severity === 'block')).length;
    findings.push({
      check,
      severity: 'info',
      message: `Checked ${reports.length} direct dependenc${reports.length === 1 ? 'y' : 'ies'}: ${blocked === 0 ? 'none blocked' : `${blocked} blocked`}.`,
    });
  }
  return findings;
}

/** Looks up and checks every package in parallel. */
export async function checkPackages(
  adapter: EcosystemAdapter,
  requests: PackageRequest[],
  ctx: LookupContext,
): Promise<GuardResult> {
  const started = performance.now();
  // Asked of OSV.dev while the registry is being asked. Private names are never sent anywhere else.
  const publicRequests = requests.filter((r) => !isPrivate(adapter.ecosystem, r.name, ctx));
  const osv = startOsv(ctx, adapter.ecosystem, publicRequests.map((r) => r.name));
  const reports = await mapLimit(requests, LOOKUP_CONCURRENCY, (request) => {
    const i = publicRequests.indexOf(request);
    return checkOne(adapter, request, ctx, i === -1 ? Promise.resolve({}) : osv.then((all) => all[i] ?? {}));
  });
  return {
    ecosystem: adapter.ecosystem,
    reports,
    verdict: combineVerdicts(reports.map((r) => r.verdict)),
    elapsedMs: Math.round(performance.now() - started),
    mode: ctx.policy.strict ? 'strict' : ctx.policy.agent !== undefined ? 'agent' : ctx.policy.relaxed ? 'relaxed' : 'default',
    ...(ctx.policy.agent !== undefined ? { agent: ctx.policy.agent } : {}),
    checks: [...ctx.policy.checks],
  };
}
