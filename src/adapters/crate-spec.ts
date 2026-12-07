import { valid, validRange } from '../semver.js';
import { UsageError, type PackageRequest } from '../types.js';

// Crate names and Cargo version requirements. Kept apart from crates.ts so the Claude Code
// hook, which runs before every shell command, doesn't load the archive reader.

/** cargo add (a dependency) or cargo install (a tool): they read a bare version differently. */
export type CargoMode = 'add' | 'install';

/** crates.io names ignore case and treat - and _ as the same. */
export const crateKey = (name: string): string => name.toLowerCase().replace(/-/g, '_');

const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const VERSION_RE = /^(?:\*|\d+(?:\.(?:\d+|\*)(?:\.(?:\d+|\*))?)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

/**
 * A Cargo version requirement as a node-semver range. A bare version means ^ for
 * cargo add and exactly that version for cargo install, as Cargo reads them.
 * Undefined when it isn't a valid requirement.
 */
export function cargoRange(req: string, mode: CargoMode): string | undefined {
  const out: string[] = [];
  for (const part of req.split(',')) {
    const m = /^\s*(\^|~|=|>=|<=|>|<)?\s*(\S+)\s*$/.exec(part);
    const ver = m?.[2];
    if (!m || ver === undefined || !VERSION_RE.test(ver)) return undefined;
    const op = m[1];
    if (op) out.push(`${op}${ver}`);
    else if (ver.includes('*')) out.push(ver);
    else if (mode === 'install') {
      if (valid(ver) === null) return undefined; // cargo install wants MAJOR.MINOR.PATCH or an operator
      out.push(`=${ver}`);
    } else out.push(`^${ver}`);
  }
  const range = out.join(' ');
  return validRange(range) === null ? undefined : range;
}

/** "serde", "serde@1", "serde@=1.0.200", "tokio@>=1.40, <2". */
export function parseCrateSpec(raw: string, mode: CargoMode): PackageRequest {
  const arg = raw.trim();
  if (/[\\/]|^\.|:\/\//.test(arg)) {
    throw new UsageError(`"${raw}" is a path or URL, not a crate on crates.io. pkgsniff can only verify crates.io crates.`);
  }
  const at = arg.indexOf('@');
  const name = at === -1 ? arg : arg.slice(0, at);
  const req = at === -1 ? '' : arg.slice(at + 1).trim();
  if (!NAME_RE.test(name)) throw new UsageError(`"${name}" is not a valid crate name.`);
  if (at !== -1 && req === '') throw new UsageError(`"${raw}": put a version after @, e.g. ${name}@1.0.0.`);
  if (req !== '' && cargoRange(req, mode) === undefined) {
    throw new UsageError(
      mode === 'install' && /^\d+(?:\.\d+)?$/.test(req)
        ? `"${raw}": cargo install needs a full version (${name}@${req}${req.includes('.') ? '.0' : '.0.0'}) or a requirement (${name}@^${req}).`
        : `"${req}" in "${raw}" is not a valid version requirement.`,
    );
  }
  return { raw, name, range: req };
}
