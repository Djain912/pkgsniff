import { combineVerdicts, evaluate, verdictOf } from './checks.js';
import {
  RegistryError,
  type Ecosystem,
  type EcosystemAdapter,
  type LookupContext,
  type PackageReport,
  type PackageRequest,
  type Verdict,
} from './types.js';

export type Mode = 'default' | 'strict' | 'relaxed';

export interface GuardResult {
  ecosystem: Ecosystem;
  reports: PackageReport[];
  verdict: Verdict;
  elapsedMs: number;
  mode: Mode;
}

async function checkOne(
  adapter: EcosystemAdapter,
  request: PackageRequest,
  ctx: LookupContext,
): Promise<PackageReport> {
  let facts;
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
  const findings = evaluate(facts, ctx.policy, ctx.now, adapter.popularNames);
  const verdict = verdictOf(findings, ctx.policy.strict);
  const report: PackageReport = { request, facts, findings, verdict };
  if (verdict !== 'block') report.installSpec = adapter.pinnedSpec(request, facts);
  return report;
}

/** Looks up and checks every package in parallel. */
export async function checkPackages(
  adapter: EcosystemAdapter,
  requests: PackageRequest[],
  ctx: LookupContext,
): Promise<GuardResult> {
  const started = performance.now();
  const reports = await Promise.all(requests.map((request) => checkOne(adapter, request, ctx)));
  return {
    ecosystem: adapter.ecosystem,
    reports,
    verdict: combineVerdicts(reports.map((r) => r.verdict)),
    elapsedMs: Math.round(performance.now() - started),
    mode: ctx.policy.strict ? 'strict' : ctx.policy.relaxed ? 'relaxed' : 'default',
  };
}
