// "pkgsniff checks": which checks run, and turning them on or off.

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ParsedArgs } from './args.js';
import { CHECKS, GROUP_TITLES, type CheckGroup } from './check-list.js';
import {
  findProjectConfig,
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
import { UsageError, type CheckId } from './types.js';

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

export function runChecksCommand(parsed: Extract<ParsedArgs, { command: 'checks' }>, cwd: string, io: Io): number {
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
      parsed.action === 'reset' && parsed.ids.length === 0 ? CHECKS.map((c) => c.id) : parseCheckIds(parsed.ids, 'the command line');
    const file = parsed.global ? userConfigPath() : (findProjectConfig(cwd) ?? join(cwd, PROJECT_CONFIG));
    // You changed it yourself, so it stays trusted; a file you hadn't trusted stays untrusted.
    const trusted = !parsed.global && (!existsSync(file) || isTrusted(file, readFileSync(file, 'utf8'), trustFilePath()));
    updateConfigFile(file, ids, parsed.action);
    if (trusted) trustProjectConfig(file);
    const what = parsed.action === 'reset' ? 'Back to the default' : parsed.action === 'enable' ? 'Turned on' : 'Turned off';
    const shown = parsed.action === 'reset' && parsed.ids.length === 0 ? 'every check' : [...new Set(ids)].join(', ');
    io.out(`${what}: ${shown} (in ${file}).`);
    io.out('Run "pkgsniff checks" to see what runs now.');
    return 0;
  }

  const config = loadConfig({ cwd, enable: options.enable, disable: options.disable, deep: options.deep });
  if (options.json) {
    io.out(
      JSON.stringify(
        {
          files: config.files,
          privateNames: config.privateNames,
          untrusted: config.untrusted,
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
  let group: CheckGroup | undefined;
  for (const c of CHECKS) {
    if (c.group !== group) {
      group = c.group;
      lines.push('', bold(GROUP_TITLES[group]));
    }
    const on = config.checks.has(c.id);
    const state = on ? green('on ') : dim('off');
    const from = sourceLabel(config.sources.get(c.id) ?? 'default', cwd);
    const notes = [c.required ? 'always on' : '', from ? `set by ${from}` : '', on && c.cost ? c.cost : ''].filter(Boolean);
    lines.push(`  ${state}  ${c.id.padEnd(width)}  ${c.summary}${notes.length > 0 ? dim(` (${notes.join('; ')})`) : ''}`);
  }
  if (config.privateNames.length > 0) lines.push('', `Private names: ${config.privateNames.join(', ')}`);
  const note = untrustedNote(config.untrusted);
  if (note) lines.push('', note);
  lines.push(
    '',
    'Turn checks on or off for this project:  pkgsniff checks enable vulnerabilities   /   pkgsniff checks disable popularity',
    'For all your projects, add --global. For one run: --enable <ids> / --disable <ids>. Back to defaults: pkgsniff checks reset',
  );
  io.out(lines.join('\n'));
  return 0;
}
