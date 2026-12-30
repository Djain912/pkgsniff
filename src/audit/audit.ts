// "pkgsniff audit": every public-registry package a lockfile pins, looked up in OSV.dev's
// database of known malware (and, with the vulnerabilities check on, known vulnerabilities).
// One request per 1,000 packages, so even a large project takes about a second.

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ParsedArgs } from '../args.js';
import { advisoryIds } from '../osv.js';
import { matchesNamePattern, privateScopeOf, privateScopesFor } from '../private-names.js';
import type { ConfigInputs } from '../config.js';
import { configFor, lookupContext, policyFor } from '../setup.js';
import { UsageError } from '../types.js';
import { findLockfiles, LOCKFILE_NAMES, lockfileDefaultsFor, scanLockfile, type LockedPackage } from './lockfiles.js';

interface Io {
  out(text: string): void;
  err(text: string): void;
  color: boolean;
}

/** Bigger than a check's: a batch of 1,000 packages takes OSV.dev a few seconds. */
const AUDIT_TIMEOUT_MS = 30_000;

/** What "pkgsniff audit --json" prints. */
export interface AuditJson {
  verdict: 'pass' | 'warn' | 'block';
  files: Array<{ file: string; packages: number }>;
  packages: number;
  privateSkipped: number;
  sourceSkipped: number;
  checks: { malware: boolean; vulnerabilities: boolean };
  findings: Array<{ ecosystem: string; name: string; version: string; file: string; malware: string[]; vulnerabilities: string[] }>;
}

interface Located extends LockedPackage {
  file: string;
  /** npm scopes that .npmrc files send to a private registry, for this lockfile. */
  scopes?: ReadonlyMap<string, string>;
}

/** The lockfiles named, or found in the folders named (the current folder by default). */
export function lockfilesFrom(paths: string[], cwd: string): string[] {
  const files: string[] = [];
  for (const p of paths.length > 0 ? paths : [cwd]) {
    const full = path.resolve(cwd, p);
    let isDir: boolean;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      throw new UsageError(`${p} does not exist.`);
    }
    if (isDir) {
      const found = findLockfiles(full);
      if (found.length === 0 && paths.length > 0) throw new UsageError(`No lockfile in ${p} (looked for ${LOCKFILE_NAMES.join(', ')}).`);
      files.push(...found);
    } else files.push(full);
  }
  if (files.length === 0) throw new UsageError(`No lockfile here (looked for ${LOCKFILE_NAMES.join(', ')}). Name one: pkgsniff audit <file>`);
  return [...new Set(files)];
}

export async function runAudit(
  parsed: Extract<ParsedArgs, { command: 'audit' }>,
  cwd: string,
  io: Io,
  project?: ConfigInputs['project'],
): Promise<number> {
  const { options } = parsed;
  const config = configFor(cwd, options, project);
  const policy = policyFor(options, config);
  const malwareOn = policy.checks.has('malware');
  const vulnsOn = policy.checks.has('vulnerabilities');
  if (!malwareOn && !vulnsOn) {
    throw new UsageError('The malware and vulnerabilities checks are both off, so there is nothing to audit. Turn one on: --enable malware');
  }

  const files = lockfilesFrom(parsed.paths, cwd);
  const packages: Located[] = [];
  const perFile: Array<{ file: string; packages: number }> = [];
  let sourceSkipped = 0;
  // npm scopes on a private registry, from the .npmrc files where audit runs.
  const rootScopes = policy.checks.has('private-names') ? privateScopesFor(cwd) : undefined;
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      throw new UsageError(`Could not read ${file}: ${(e as Error).message}`);
    }
    let locked: LockedPackage[];
    try {
      const scanned = scanLockfile(file, text, lockfileDefaultsFor(path.dirname(file)));
      locked = scanned.packages;
      sourceSkipped += scanned.sourceSkipped;
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
    // A monorepo package can have its own .npmrc: its scopes count as well as those where audit runs.
    const scopes = rootScopes && new Map([...rootScopes, ...privateScopesFor(path.dirname(file))]);
    perFile.push({ file: path.relative(cwd, file) || file, packages: locked.length });
    for (const p of locked) packages.push({ ...p, file: path.relative(cwd, file) || file, ...(scopes ? { scopes } : {}) });
  }

  // Your private packages stay private: they are not sent to OSV.dev.
  const isPrivate = (p: Located) =>
    policy.checks.has('private-names') &&
    ((p.ecosystem === 'npm' && privateScopeOf(p.name, p.scopes) !== undefined) || matchesNamePattern(p.ecosystem, p.name, policy.privateNames));
  const unique = new Map<string, Located>();
  for (const p of packages) if (!isPrivate(p)) unique.set(`${p.ecosystem}\0${p.name}\0${p.version}`, p);
  const queried = [...unique.values()];
  const skipped = packages.filter(isPrivate).length;

  const ctx = lookupContext('npm', policy, { cwd, noCache: options.noCache });
  delete ctx.privateScopes;
  const started = performance.now();
  let ids: Array<string[] | undefined>;
  try {
    ids = await advisoryIds(ctx, queried, AUDIT_TIMEOUT_MS);
  } catch (e) {
    io.err(`pkgsniff audit: could not ask OSV.dev (${e instanceof Error ? e.message : String(e)}). Nothing was verified.`);
    return 1;
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);

  const hits = queried
    .map((p, i) => {
      const all = ids[i] ?? [];
      return { ...p, malware: malwareOn ? all.filter((id) => id.startsWith('MAL-')) : [], vulnerabilities: vulnsOn ? all.filter((id) => !id.startsWith('MAL-')) : [] };
    })
    .filter((h) => h.malware.length > 0 || h.vulnerabilities.length > 0);
  const malware = hits.filter((h) => h.malware.length > 0);
  const vulnerable = hits.filter((h) => h.vulnerabilities.length > 0);
  const verdict = malware.length > 0 || (options.strict && vulnerable.length > 0) ? 'block' : vulnerable.length > 0 ? 'warn' : 'pass';

  if (options.json) {
    io.out(
      JSON.stringify(
        {
          verdict,
          files: perFile,
          packages: queried.length,
          privateSkipped: skipped,
          sourceSkipped,
          checks: { malware: malwareOn, vulnerabilities: vulnsOn },
          findings: hits.map((h) => ({ ecosystem: h.ecosystem, name: h.name, version: h.version, file: h.file, malware: h.malware, vulnerabilities: h.vulnerabilities })),
        } satisfies AuditJson,
        null,
        2,
      ),
    );
    return verdict === 'block' ? 1 : 0;
  }

  const paint = (code: number) => (s: string) => (io.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const red = paint(31);
  const yellow = paint(33);
  const green = paint(32);
  const dim = paint(2);
  const lines: string[] = [];
  const what = [malwareOn ? 'known malware' : '', vulnsOn ? 'known vulnerabilities' : ''].filter(Boolean).join(' and ');
  lines.push(`pkgsniff audit: ${queried.length} locked packages checked for ${what} (${seconds}s)`);
  lines.push(dim(perFile.map((f) => `  ${f.file}: ${f.packages}`).join('\n')));
  if (skipped > 0) lines.push(dim(`  ${skipped} private packages skipped (not sent to OSV.dev)`));
  if (sourceSkipped > 0) lines.push(dim(`  ${sourceSkipped} packages skipped (not from a public registry, or no source recorded; not sent to OSV.dev)`));
  lines.push('');
  for (const h of malware) {
    lines.push(`${red('BLOCK')}  ${h.name}@${h.version} (${h.ecosystem}, ${h.file}): reported as malware: ${h.malware.join(', ')}`);
  }
  for (const h of vulnerable) {
    const shown = h.vulnerabilities.slice(0, 5).join(', ') + (h.vulnerabilities.length > 5 ? ` and ${h.vulnerabilities.length - 5} more` : '');
    lines.push(`${options.strict ? red('BLOCK') : yellow('WARN ')}  ${h.name}@${h.version} (${h.ecosystem}): ${shown}`);
  }
  if (hits.length > 0) lines.push('');
  if (malware.length > 0) {
    lines.push(red(`${malware.length} package${malware.length === 1 ? ' is' : 's are'} known malware. Remove ${malware.length === 1 ? 'it' : 'them'}, then check the machine: malware runs when it is installed.`));
  } else {
    lines.push(green(`No known malware${vulnsOn && vulnerable.length === 0 ? ' or vulnerabilities' : ''} in ${queried.length} packages.`));
  }
  if (vulnerable.length > 0) lines.push(`${vulnerable.length} package${vulnerable.length === 1 ? ' has' : 's have'} known vulnerabilities; details at https://osv.dev/vulnerability/<id>.`);
  if (!vulnsOn) lines.push(dim('Known vulnerabilities are not listed; add --enable vulnerabilities to see them.'));
  io.out(lines.join('\n'));
  return verdict === 'block' ? 1 : 0;
}
