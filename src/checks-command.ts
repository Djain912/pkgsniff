// "pkgsniff checks": which checks run, and turning them on or off.

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ParsedArgs } from './args.js';
import { CHECKS, GROUP_TITLES, type CheckGroup } from './check-list.js';
import {
  allowableChecks,
  allowInConfigFile,
  allowNote,
  findProjectConfig,
  isDay,
  isTrusted,
  loadConfig,
  parseCheckIds,
  PROJECT_CONFIG,
  trustFilePath,
  trustProjectConfig,
  untrustedNote,
  updateConfigFile,
  userConfigPath,
} from './config.js';
import { DEFAULT_THRESHOLDS, THRESHOLDS, UsageError, type AllowRule, type CheckId } from './types.js';

interface Io {
  out(text: string): void;
  color: boolean;
}

/** Where a setting came from, shortened for the list. */
function sourceLabel(source: string, cwd: string): string {
  if (source === 'default') return '';
  if (source === userConfigPath()) return 'your config';
  if (basename(source) === PROJECT_CONFIG) return source === join(cwd, PROJECT_CONFIG) ? PROJECT_CONFIG : source;
  return source;
}

const DAY_MS = 86_400_000;

/** "2027-06-30" as given, or "90d" counted from today; checked against acceptedRisks.maxDays, which fills it in when absent. */
function expiryFor(value: string | undefined, today: Date, maxDays: number | undefined, from: string[]): string | undefined {
  const day = (offset: number) => new Date(today.getTime() + offset * DAY_MS).toISOString().slice(0, 10);
  const relative = value === undefined ? undefined : /^(\d+)d$/i.exec(value);
  if ((value !== undefined && !relative && !isDay(value)) || Number(relative?.[1] ?? 0) > 36_500) {
    throw new UsageError(`--expires takes a date like 2027-06-30, or a number of days like 90d.`);
  }
  const expires = value === undefined ? undefined : relative ? day(Number(relative[1])) : value;
  if (expires !== undefined && expires < day(0)) throw new UsageError(`--expires ${value} is in the past.`);
  if (maxDays === undefined) return expires;
  if (expires === undefined) return day(maxDays);
  if (expires > day(maxDays)) throw new UsageError(`Accepted risks here must expire within ${maxDays} days (acceptedRisks in ${from.join(', ')}): ${day(maxDays)} at the latest.`);
  return expires;
}

/** "npm:x  age (set by .pkgsniff.json; 1.3.0 only; until 2027-06-30: reviewed by security)". */
const describeRule = (r: AllowRule, from: string): string =>
  [`set by ${from}`, r.versions ? `${r.versions.join(', ')} only` : '', r.expires ? `until ${r.expires}` : ''].filter(Boolean).join('; ') + (r.reason ? `: ${r.reason}` : '');

export function runChecksCommand(parsed: Extract<ParsedArgs, { command: 'checks' }>, cwd: string, io: Io, now: Date = new Date()): number {
  const { options } = parsed;
  if (parsed.action === 'trust') {
    const file = findProjectConfig(cwd);
    if (!file) throw new UsageError(`No ${PROJECT_CONFIG} here or in a folder above.`);
    loadConfig({ cwd, project: { file, text: readFileSync(file, 'utf8') } }); // refuse a file that doesn't load
    trustProjectConfig(file);
    io.out(`Trusted ${file}. If it changes, pkgsniff asks again before it turns checks off.`);
    return 0;
  }
  if (parsed.action !== 'list') {
    const ids: CheckId[] =
      parsed.action === 'allow'
        ? allowableChecks(parsed.ids, 'the command line')
        : parsed.action === 'reset' && parsed.ids.length === 0
          ? CHECKS.map((c) => c.id)
          : parseCheckIds(parsed.ids, 'the command line');
    const file = parsed.global ? userConfigPath() : (findProjectConfig(cwd) ?? join(cwd, PROJECT_CONFIG));
    // You changed it yourself, so it stays trusted; a file you hadn't trusted stays untrusted.
    const trusted = !parsed.global && (!existsSync(file) || isTrusted(file, readFileSync(file, 'utf8'), trustFilePath()));
    if (parsed.action === 'allow') {
      const rules = loadConfig({ cwd, now }).acceptedRisks;
      if (rules.maxDays === 0) throw new UsageError(`Allow entries are turned off here (acceptedRisks in ${rules.from.join(', ')}).`);
      if (rules.requireReason && parsed.reason === undefined) {
        throw new UsageError(`Say why with --reason "<why>": acceptedRisks in ${rules.from.join(', ')} requires a reason for each allow entry.`);
      }
      const expires = expiryFor(parsed.expires, now, rules.maxDays, rules.from);
      const { key, entry } = allowInConfigFile(
        file,
        parsed.package!,
        ids,
        {
          ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
          ...(expires !== undefined ? { expires } : {}),
          ...(parsed.versions ? { versions: parsed.versions } : {}),
        },
        now.toISOString().slice(0, 10),
      );
      if (trusted) trustProjectConfig(file);
      const scope = [entry.versions ? `for ${entry.versions.join(', ')} only` : '', entry.expires ? `until ${entry.expires}` : ''].filter(Boolean).join(', ');
      io.out(`Allowed for ${key}: ${entry.checks.join(', ')} (in ${file}${scope ? `, ${scope}` : ''}). Those checks don't run for it; every other check still does.`);
      if (!trusted && !parsed.global) io.out(`${file} isn't trusted, so this applies once you trust it: read it, then run "pkgsniff checks trust".`);
      return 0;
    }
    updateConfigFile(file, ids, parsed.action);
    if (trusted) trustProjectConfig(file);
    const what = parsed.action === 'reset' ? 'Back to the default' : parsed.action === 'enable' ? 'Turned on' : 'Turned off';
    const shown = parsed.action === 'reset' && parsed.ids.length === 0 ? 'every check' : [...new Set(ids)].join(', ');
    io.out(`${what}: ${shown} (in ${file}).`);
    const after = loadConfig({ cwd, now });
    const locked = parsed.action === 'enable' ? [] : ids.filter((id) => after.managed !== undefined && after.sources.get(id) === after.managed && after.checks.has(id));
    if (locked.length > 0) io.out(`${[...new Set(locked)].join(', ')} stay${locked.length === 1 ? 's' : ''} on: your organization's policy (${after.managed}) turns ${locked.length === 1 ? 'it' : 'them'} on.`);
    io.out('Run "pkgsniff checks" to see what runs now.');
    return 0;
  }

  const config = loadConfig({ cwd, enable: options.enable, disable: options.disable, deep: options.deep, now });
  if (options.json) {
    io.out(
      JSON.stringify(
        {
          files: config.files,
          managed: config.managed ?? null,
          privateNames: config.privateNames,
          allow: config.allow.map((r) => ({
            package: `${r.ecosystem}:${r.name}`,
            checks: r.checks,
            from: r.from,
            reason: r.reason ?? null,
            expires: r.expires ?? null,
            versions: r.versions ?? null,
          })),
          notApplied: config.notApplied,
          acceptedRisks: config.acceptedRisks,
          thresholds: config.thresholds,
          untrusted: config.untrusted,
          ignored: config.ignored,
          checks: CHECKS.map((c) => ({
            id: c.id,
            group: c.group,
            on: config.checks.has(c.id),
            default: c.defaultOn,
            setBy: config.sources.get(c.id),
            summary: c.summary,
            ...(c.cost ? { cost: c.cost } : {}),
          })),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const paint = (code: number) => (s: string) => (io.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const green = paint(32);
  const dim = paint(2);
  const bold = paint(1);
  const width = Math.max(...CHECKS.map((c) => c.id.length));
  const lines: string[] = [];
  lines.push(`pkgsniff checks: ${config.checks.size} of ${CHECKS.length} on`);
  if (config.files.length > 0) lines.push(dim(`Settings from: ${config.files.join(', ')}`));
  if (config.managed) lines.push(dim(`Your organization's policy is ${config.managed}: what it turns on stays on, and its thresholds can only be raised.`));
  let group: CheckGroup | undefined;
  for (const c of CHECKS) {
    if (c.group !== group) {
      group = c.group;
      lines.push('', bold(GROUP_TITLES[group]));
    }
    const on = config.checks.has(c.id);
    const state = on ? green('on ') : dim('off');
    const from = sourceLabel(config.sources.get(c.id) ?? 'default', cwd);
    const locked = config.managed !== undefined && on && config.sources.get(c.id) === config.managed;
    const notes = [c.required ? 'always on' : '', from ? `set by ${from}${locked ? ', locked' : ''}` : '', on && c.cost ? c.cost : ''].filter(Boolean);
    lines.push(`  ${state}  ${c.id.padEnd(width)}  ${c.summary}${notes.length > 0 ? dim(` (${notes.join('; ')})`) : ''}`);
  }
  if (config.privateNames.length > 0) lines.push('', `Private names: ${config.privateNames.join(', ')}`);
  if (config.allow.length > 0) {
    lines.push('', 'Turned off for one package:');
    for (const r of config.allow) lines.push(`  ${r.ecosystem}:${r.name}  ${r.checks.join(', ')}${dim(` (${describeRule(r, sourceLabel(r.from, cwd))})`)}`);
  }
  const rules = config.acceptedRisks;
  if (rules.requireReason || rules.maxDays !== undefined) {
    const said = [rules.requireReason ? 'give a reason' : '', rules.maxDays === 0 ? '' : rules.maxDays !== undefined ? `expire within ${rules.maxDays} days` : ''].filter(Boolean);
    lines.push('', rules.maxDays === 0 ? `Allow entries are turned off (acceptedRisks in ${rules.from.join(', ')}).` : `Allow entries must ${said.join(' and ')} (acceptedRisks in ${rules.from.join(', ')}).`);
  }
  const changed = THRESHOLDS.filter((t) => config.thresholds[t] !== DEFAULT_THRESHOLDS[t]);
  if (changed.length > 0) lines.push('', `Thresholds: ${changed.map((t) => `${t} ${config.thresholds[t]} (default ${DEFAULT_THRESHOLDS[t]})`).join(', ')}`);
  const note = untrustedNote(config.untrusted, config.ignored);
  if (note) lines.push('', note);
  const lapsed = allowNote(config.notApplied);
  if (lapsed) lines.push('', lapsed);
  lines.push(
    '',
    'Turn checks on or off for this project:  pkgsniff checks enable vulnerabilities   /   pkgsniff checks disable popularity',
    'For all your projects, add --global. For one run: --enable <ids> / --disable <ids>. Back to defaults: pkgsniff checks reset',
  );
  io.out(lines.join('\n'));
  return 0;
}
