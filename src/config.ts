// Which checks run. Settings are read in this order, later ones winning:
//   1. the defaults in check-list.ts
//   2. your user config: %APPDATA%\pkgsniff\config.json, or ~/.config/pkgsniff/config.json
//   3. the project's .pkgsniff.json (the nearest one, looking up from the current folder). It can
//      always turn checks on; it turns them off only once you ran "pkgsniff checks trust" on
//      that content, because a repo you just cloned can bring one.
//   4. PKGSNIFF_ENABLE / PKGSNIFF_DISABLE (comma-separated check ids)
//   5. --enable / --disable / --deep on the command line
// A config file looks like: {"checks": {"vulnerabilities": true, "popularity": false}, "privateNames": ["@acme/*"]}

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { ALL_CHECKS, CHECKS, checkInfo, DEFAULT_CHECKS, isCheckId } from './check-list.js';
import { UsageError, type CheckId } from './types.js';

export const PROJECT_CONFIG = '.pkgsniff.json';

export interface ConfigFile {
  checks?: Partial<Record<CheckId, boolean>>;
  privateNames?: string[];
}

export interface LoadedConfig {
  checks: ReadonlySet<CheckId>;
  privateNames: string[];
  /** Where each check's state was last set: "default", a file path, an environment variable or a flag. */
  sources: ReadonlyMap<CheckId, string>;
  /** Config files that were read. */
  files: string[];
  /** Checks the project's .pkgsniff.json turns off that stay on, because you haven't trusted it. */
  untrusted: CheckId[];
}

export interface ConfigInputs {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  enable?: string[];
  disable?: string[];
  deep?: boolean;
  /** Skip the user config file (tests). */
  userFile?: string | null;
  /** Read this instead of the nearest .pkgsniff.json (ci --base reads the base commit's); null for no project config. */
  project?: { file: string; text: string } | null;
  /** The list of trusted project files; null trusts none (tests). Default: next to the user config. */
  trustFile?: string | null;
}

/** Where the user config lives: %APPDATA%\pkgsniff on Windows, $XDG_CONFIG_HOME or ~/.config elsewhere. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.PKGSNIFF_CONFIG) return env.PKGSNIFF_CONFIG;
  if (platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'pkgsniff', 'config.json');
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'pkgsniff', 'config.json');
}

/** Where "pkgsniff checks trust" records the project files you trusted: next to your user config. */
const trustFileNextTo = (userFile: string): string => join(dirname(userFile), 'trusted.json');
export const trustFilePath = (env: NodeJS.ProcessEnv = process.env): string => trustFileNextTo(userConfigPath(env));

const trustKey = (file: string): string => (process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file));
/** A file's content, BOM and line endings aside: a checkout with other line endings stays trusted. */
const fingerprint = (text: string): string =>
  createHash('sha256').update(text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')).digest('hex');

function readTrusted(trustFile: string): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(readFileSync(trustFile, 'utf8'));
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** True when you trusted exactly this content of `file`. */
export function isTrusted(file: string, text: string, trustFile: string): boolean {
  return readTrusted(trustFile)[trustKey(file)] === fingerprint(text);
}

/** Records the current content of a project's .pkgsniff.json as trusted. */
export function trustProjectConfig(file: string, trustFile: string = trustFilePath()): void {
  const trusted = readTrusted(trustFile);
  trusted[trustKey(file)] = fingerprint(readFileSync(file, 'utf8'));
  writeJson(trustFile, trusted);
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

/** What install and check print when the project's .pkgsniff.json turns checks off that you haven't trusted. */
export function untrustedNote(ids: readonly CheckId[]): string | undefined {
  if (ids.length === 0) return undefined;
  return (
    `Note: this project's ${PROJECT_CONFIG} turns off ${ids.join(', ')}, which stays on until you trust the file: ` +
    'read it, then run "pkgsniff checks trust".'
  );
}

/** The nearest .pkgsniff.json at or above `cwd`. */
export function findProjectConfig(cwd: string): string | undefined {
  let dir = cwd;
  const { root } = parse(cwd);
  for (;;) {
    const file = join(dir, PROJECT_CONFIG);
    if (existsSync(file)) return file;
    if (dir === root) return undefined;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** "a,b c" -> ids; "all" means every check. Unknown ids are a usage error naming `origin`. */
export function parseCheckIds(values: string[], origin: string): CheckId[] {
  const ids: CheckId[] = [];
  for (const value of values) {
    for (const raw of value.split(/[,\s]+/)) {
      const id = raw.trim().toLowerCase();
      if (id === '') continue;
      if (id === 'all') ids.push(...ALL_CHECKS);
      else if (isCheckId(id)) ids.push(id);
      else throw new UsageError(`Unknown check "${raw}" in ${origin}. Run "pkgsniff checks" to see them all.`);
    }
  }
  return ids;
}

export function readConfigFile(path: string, text?: string): ConfigFile {
  let raw: unknown;
  try {
    raw = JSON.parse((text ?? readFileSync(path, 'utf8')).replace(/^﻿/, ''));
  } catch (e) {
    throw new UsageError(`Could not read ${path}: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new UsageError(`${path} must hold a JSON object.`);
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'checks' && key !== 'privateNames' && key !== '$schema') {
      throw new UsageError(`Unknown setting "${key}" in ${path}. Settings are "checks" and "privateNames".`);
    }
  }
  const out: ConfigFile = {};
  if (obj.checks !== undefined) {
    if (typeof obj.checks !== 'object' || obj.checks === null || Array.isArray(obj.checks)) {
      throw new UsageError(`"checks" in ${path} must be an object like {"popularity": false}.`);
    }
    const checks: Partial<Record<CheckId, boolean>> = {};
    for (const [id, on] of Object.entries(obj.checks)) {
      if (!isCheckId(id)) throw new UsageError(`Unknown check "${id}" in ${path}. Run "pkgsniff checks" to see them all.`);
      if (typeof on !== 'boolean') throw new UsageError(`"${id}" in ${path} must be true or false.`);
      checks[id] = on;
    }
    out.checks = checks;
  }
  if (obj.privateNames !== undefined) {
    if (!Array.isArray(obj.privateNames) || obj.privateNames.some((n) => typeof n !== 'string' || n.trim() === '')) {
      throw new UsageError(`"privateNames" in ${path} must be a list of names or patterns, like ["@acme/*", "acme-*"].`);
    }
    out.privateNames = (obj.privateNames as string[]).map((n) => n.trim());
  }
  return out;
}

export function loadConfig(inputs: ConfigInputs): LoadedConfig {
  const env = inputs.env ?? process.env;
  const on = new Set<CheckId>(DEFAULT_CHECKS);
  const sources = new Map<CheckId, string>(CHECKS.map((c) => [c.id, 'default']));
  const files: string[] = [];
  const privateNames: string[] = [];
  const untrusted: CheckId[] = [];
  const set = (id: CheckId, value: boolean, origin: string) => {
    if (!value && checkInfo(id).required) {
      // "--disable all" leaves the required check on; naming it alone is a mistake worth saying.
      return;
    }
    if (value) on.add(id);
    else on.delete(id);
    sources.set(id, origin);
  };
  const apply = (file: string, text?: string, trusted = true) => {
    const cfg = readConfigFile(file, text);
    files.push(file);
    for (const [id, value] of Object.entries(cfg.checks ?? {}) as Array<[CheckId, boolean]>) {
      if (!value && checkInfo(id).required) throw new UsageError(`"${id}" can't be turned off (in ${file}).`);
      if (!value && !trusted) untrusted.push(id);
      else set(id, value, file);
    }
    privateNames.push(...(cfg.privateNames ?? []));
  };

  const userFile = inputs.userFile === undefined ? userConfigPath(env) : inputs.userFile;
  if (userFile && existsSync(userFile)) apply(userFile);
  if (inputs.project) apply(inputs.project.file, inputs.project.text);
  else if (inputs.project === undefined) {
    const projectFile = findProjectConfig(inputs.cwd);
    if (projectFile && projectFile !== userFile) {
      const text = readFileSync(projectFile, 'utf8');
      const trustFile = inputs.trustFile !== undefined ? inputs.trustFile : userFile ? trustFileNextTo(userFile) : null;
      apply(projectFile, text, trustFile !== null && isTrusted(projectFile, text, trustFile));
    }
  }

  const fromList = (values: string[] | undefined, value: boolean, origin: string) => {
    const ids = parseCheckIds(values ?? [], origin);
    for (const id of ids) {
      if (!value && checkInfo(id).required && !(values ?? []).some((v) => /\ball\b/i.test(v))) {
        throw new UsageError(`"${id}" can't be turned off.`);
      }
      set(id, value, origin);
    }
  };
  if (env.PKGSNIFF_ENABLE) fromList([env.PKGSNIFF_ENABLE], true, 'PKGSNIFF_ENABLE');
  if (env.PKGSNIFF_DISABLE) fromList([env.PKGSNIFF_DISABLE], false, 'PKGSNIFF_DISABLE');
  fromList(inputs.enable, true, '--enable');
  fromList(inputs.disable, false, '--disable');
  if (inputs.deep) set('dependencies', true, '--deep');

  return { checks: on, privateNames, sources, files, untrusted };
}

/**
 * Turns checks on or off (or back to their default) in a config file, keeping its other
 * settings. Returns the file written.
 */
export function updateConfigFile(path: string, ids: CheckId[], action: 'enable' | 'disable' | 'reset'): string {
  const cfg: ConfigFile = existsSync(path) ? readConfigFile(path) : {};
  const checks: Partial<Record<CheckId, boolean>> = { ...cfg.checks };
  for (const id of ids) {
    if (action === 'disable' && checkInfo(id).required) {
      if (ids.length === ALL_CHECKS.size) continue;
      throw new UsageError(`"${id}" can't be turned off.`);
    }
    if (action === 'reset') delete checks[id];
    else checks[id] = action === 'enable';
  }
  const next: ConfigFile = {};
  if (Object.keys(checks).length > 0) next.checks = checks;
  if (cfg.privateNames && cfg.privateNames.length > 0) next.privateNames = cfg.privateNames;
  writeJson(path, next);
  return path;
}
