import { combineVerdicts, evaluate, verdictOf, wantsExtendedNames } from './checks.js';
import { importNameHint } from './import-names.js';
import { osvFindings, osvWanted, startOsv, type OsvResult } from './osv.js';
import { matchesPrivateName, privateScopeOf } from './private-names.js';
import {
  RegistryError,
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

export type Mode = 'default' | 'strict' | 'relaxed';

export interface GuardResult {
  ecosystem: Ecosystem;
  reports: PackageReport[];
  verdict: Verdict;
  elapsedMs: number;
  mode: Mode;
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
  ecosystem === 'pypi' ? name.toLowerCase().replace(/[-_.]+/g, '-') : ecosystem === 'crates' ? name.toLowerCase().replace(/-/g, '_') : name;

/** Names kept on a private registry: never sent to OSV.dev. */
const isPrivate = (ecosystem: Ecosystem, name: string, ctx: LookupContext): boolean =>
  ctx.policy.checks.has('private-names') &&
  ((ecosystem === 'npm' && privateScopeOf(name, ctx.privateScopes) !== undefined) || matchesPrivateName(ecosystem, name, ctx.policy.privateNames));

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
  if (scope) {
    return {
      request,
      findings: [{ check: 'private-names', severity: 'info', message: `Comes from your private registry (${scope}, set in .npmrc); not checked.` }],
      verdict: 'pass',
      installSpec: request.raw,
    };
  }
  // With another registry set, that registry is the private one and is checked normally.
  if (ctx.registry || !matchesPrivateName(adapter.ecosystem, request.name, ctx.policy.privateNames)) return undefined;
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
  let facts: PackageFacts;
  try {
    facts = await adapter.lookup(request, ctx);
  } catch (err) {
    if (!(err instanceof RegistryError)) throw err;
    // Fail closed: what can't be verified isn't installed.
    return {
      request,
      findings: [{ check: 'registry', severity: 'block', message: `${err.message}. Could not verify it, so it is blocked.` }],
      verdict: 'block',
    };
  }
  await loadImportNameDependencies(adapter, facts, ctx);
  const findings = evaluate(facts, ctx.policy, ctx.now, adapter.popularNames, await extendedFor(adapter, facts, ctx.policy), !ctx.nested);
  // The known-malware answer and the dependency checks are awaited together, not one after the other.
  const known = async (): Promise<Finding[]> => {
    if (!facts.exists || facts.version === undefined || !osvWanted(ctx.policy)) return [];
    // The registry's spelling may differ from what was typed (crates.io, PyPI): ask again under it.
    const step1 =
      comparable(facts.ecosystem, facts.name) === comparable(facts.ecosystem, request.name)
        ? await osv
        : (await startOsv(ctx, facts.ecosystem, [facts.name]))[0]!;
    return osvFindings(ctx, facts, step1);
  };
  const dependencies = !ctx.nested && verdictOf(findings, false) !== 'block' ? dependencyFindings(adapter, facts, ctx) : Promise.resolve([]);
  const [knownFindings, dependencyResults] = await Promise.all([known(), dependencies]);
  findings.push(...knownFindings, ...dependencyResults);
  const verdict = verdictOf(findings, ctx.policy.strict);
  const report: PackageReport = { request, facts, findings, verdict };
  if (verdict !== 'block') report.installSpec = adapter.pinnedSpec(request, facts);
  return report;
}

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
async function dependencyFindings(adapter: EcosystemAdapter, facts: PackageFacts, ctx: LookupContext): Promise<Finding[]> {
  const all = ctx.policy.checks.has('dependencies');
  const added = ctx.policy.checks.has('new-dependencies');
  if ((!all && !added) || !adapter.dependencyRequest || !facts.exists || facts.version === undefined) return [];

  let deps = facts.release?.dependencies;
  let before = facts.previous?.dependencies;
  if (adapter.dependenciesOf) {
    // PyPI: from its JSON API (both versions at once; cached for good).
    const wantBefore = !all && facts.previous !== undefined;
    [deps, before] = await Promise.all([
      deps ?? adapter.dependenciesOf(facts, facts.version, ctx),
      wantBefore ? (before ?? adapter.dependenciesOf(facts, facts.previous!.version, ctx)) : Promise.resolve(before),
    ]);
  }
  if (deps === undefined) return [];
  const isNew = (name: string) =>
    before !== undefined && !Object.keys(before).some((b) => comparable(facts.ecosystem, b) === comparable(facts.ecosystem, name));
  const picked = Object.entries(deps).filter(([name]) => all || isNew(name));
  // A first release has nothing to compare with; the age check covers new packages.
  if (picked.length === 0 || (!all && facts.previous === undefined)) return [];

  const checks = new Set(ctx.policy.checks);
  checks.delete('cooldown'); // the package manager picks the newest matching version, however new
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

  const check: CheckId = all ? 'dependencies' : 'new-dependencies';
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
    const blocked = reports.filter((r) => r.verdict === 'block').length;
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
    mode: ctx.policy.strict ? 'strict' : ctx.policy.relaxed ? 'relaxed' : 'default',
    checks: [...ctx.policy.checks],
  };
}
