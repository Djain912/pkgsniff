import { ago, count } from './format.js';
import type { GuardResult } from './guard.js';
import type { PackageReport, Verdict } from './types.js';

export interface RenderOptions {
  color: boolean;
  now: Date;
  mode: 'install' | 'check';
}

const AGENT_NOTE =
  'If you are an AI agent: do not install it another way (running the package manager directly, or editing ' +
  'package.json, pyproject.toml, requirements files, Pipfile, Cargo.toml, pom.xml or build.gradle). Use a well-known package you are sure exists, or ask the user.';

function palette(on: boolean) {
  const wrap = (open: number, close: number) => (s: string) => (on ? `\x1b[${open}m${s}\x1b[${close}m` : s);
  return {
    red: wrap(31, 39),
    yellow: wrap(33, 39),
    green: wrap(32, 39),
    bold: wrap(1, 22),
    dim: wrap(2, 22),
  };
}

const label = (r: PackageReport): string => {
  if (!r.facts?.version) return r.request.raw;
  if (r.facts.ecosystem === 'pypi') return `${r.request.name}==${r.facts.version}`;
  if (r.facts.ecosystem === 'maven') return `${r.request.name}:${r.facts.version}`;
  // crates.io: the registered spelling, which is what gets installed (serde-json -> serde_json).
  return `${r.facts.ecosystem === 'crates' ? r.facts.name : r.request.name}@${r.facts.version}`;
};

// Maven dependencies never run code when they are downloaded, so there is nothing to say.
const NO_INSTALL_CODE = { npm: 'no install scripts', pypi: 'installs from a wheel', crates: 'no build script', maven: '' } as const;

/** "3 npm packages", "1 crate", "2 Maven artifacts". */
function packages(ecosystem: GuardResult['ecosystem'], n: number): string {
  if (ecosystem === 'crates') return `${n} crate${n === 1 ? '' : 's'}`;
  if (ecosystem === 'maven') return `${n} Maven artifact${n === 1 ? '' : 's'}`;
  return `${n} ${ecosystem} package${n === 1 ? '' : 's'}`;
}

function summary(r: PackageReport, now: Date): string {
  const f = r.facts;
  if (!f?.exists || f.version === undefined) return '';
  const parts: string[] = [];
  if (f.createdAt) parts.push(`first published ${ago(f.createdAt, now)}`);
  if (f.weeklyDownloads !== null) parts.push(`${count(f.weeklyDownloads)} weekly downloads`);
  else if (f.knownPopular) parts.push(f.knownPopular);
  if (f.firstParty && f.registryName) parts.push(`from ${f.registryName}`);
  if (Object.keys(f.installScripts).length === 0 && NO_INSTALL_CODE[f.ecosystem]) parts.push(NO_INSTALL_CODE[f.ecosystem]);
  return parts.join(', ');
}

export function renderReport(result: GuardResult, opts: RenderOptions): string {
  const c = palette(opts.color);
  const badge: Record<Verdict, string> = { pass: c.green('PASS '), warn: c.yellow('WARN '), block: c.red('BLOCK') };
  const n = result.reports.length;
  const cached = result.reports.filter((r) => r.facts?.fromCache).length;
  const notes = [
    cached === 0 ? '' : cached === n ? 'from cache' : `${cached} from cache`,
    result.mode === 'default' ? '' : `${result.mode} mode`,
  ].filter(Boolean);
  const lines = [
    c.dim(
      `pkgsniff: checked ${packages(result.ecosystem, n)} in ${result.elapsedMs} ms` +
        (notes.length > 0 ? ` (${notes.join(', ')})` : ''),
    ),
    '',
  ];

  for (const r of result.reports) {
    lines.push(`${badge[r.verdict]}  ${c.bold(label(r))}`);
    const facts = summary(r, opts.now);
    if (facts) lines.push(`       ${c.dim(facts)}`);
    for (const f of r.findings) {
      const mark = f.severity === 'block' ? c.red('x') : f.severity === 'warn' ? c.yellow('!') : c.dim('i');
      lines.push(`       ${mark} ${f.message}`);
    }
    lines.push('');
  }

  if (result.verdict === 'block') {
    const hardBlock = result.reports.some((r) => r.findings.some((f) => f.severity === 'block'));
    const what = opts.mode === 'install' ? 'Blocked: nothing was installed.' : 'Blocked.';
    lines.push(c.red(hardBlock ? what : `${what} (--strict counts warnings as blocks)`), AGENT_NOTE);
  } else if (result.verdict === 'warn') {
    lines.push(c.yellow(opts.mode === 'install' ? 'Warnings only, so installing.' : 'Allowed, with warnings.'));
  } else if (opts.mode === 'check') {
    lines.push(c.green('All clear.'));
  }
  return lines.join('\n');
}

const iso = (d: Date | undefined): string | null => d?.toISOString() ?? null;

/** Stable, machine-readable shape for agents and CI. */
export function toJson(result: GuardResult) {
  return {
    ecosystem: result.ecosystem,
    verdict: result.verdict,
    mode: result.mode,
    elapsedMs: result.elapsedMs,
    packages: result.reports.map((r) => ({
      request: r.request.raw,
      name: r.request.name,
      version: r.facts?.version ?? null,
      verdict: r.verdict,
      installSpec: r.installSpec ?? null,
      facts: r.facts
        ? {
            exists: r.facts.exists,
            createdAt: iso(r.facts.createdAt),
            versionPublishedAt: iso(r.facts.versionPublishedAt),
            weeklyDownloads: r.facts.weeklyDownloads,
            knownPopular: r.facts.knownPopular ?? null,
            installScripts: r.facts.installScripts,
            deprecated: r.facts.deprecated ?? null,
            fromCache: r.facts.fromCache ?? false,
            skippedNewer: r.facts.skippedNewer
              ? { version: r.facts.skippedNewer.version, publishedAt: iso(r.facts.skippedNewer.publishedAt) }
              : null,
          }
        : null,
      findings: r.findings,
    })),
  };
}
