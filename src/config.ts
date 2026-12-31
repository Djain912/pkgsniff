// Which checks run. Settings are read in this order, later ones winning:
//   0. the organization's policy file (managedPolicyPath), which an administrator puts on each machine.
//      The checks it turns off and its thresholds are where everyone starts; the checks it turns on
//      stay on, and its thresholds can only be raised, whatever comes below.
//   1. the defaults in check-list.ts
//   2. your user config: %APPDATA%\pkgsniff\config.json, or ~/.config/pkgsniff/config.json
//   3. the project's .pkgsniff.json (the nearest one, looking up from the current folder). It can
//      always turn checks on; it turns them off only once you ran "pkgsniff checks trust" on
//      that content, because a repo you just cloned can bring one.
//   4. PKGSNIFF_ENABLE / PKGSNIFF_DISABLE (comma-separated check ids)
//   5. --enable / --disable / --deep on the command line
// A config file looks like: {"checks": {"vulnerabilities": true, "popularity": false}, "privateNames": ["@acme/*"],
//   "allow": {"npm:left-pad": ["age"]}, "thresholds": {"minPackageAgeDays": 60}}
// The untrusted-project rule covers all of it: such a file can turn checks on and raise thresholds,
// but not turn checks off, allow packages or lower thresholds.
// An allow entry can be an accepted risk: {"checks": ["age"], "reason": "...", "expires": "2027-06-30",
// "versions": ["1.3.0"]}. "acceptedRisks": {"requireReason": true, "maxDays": 90}, in any of the files,
// makes every entry outside the policy file give a reason and expire within that many days.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { ALL_CHECKS, CHECKS, checkInfo, DEFAULT_CHECKS, isAllowable, isCheckId } from './check-list.js';
import { matchesNamePattern } from './private-names.js';
import {
  DEFAULT_THRESHOLDS,
  ECOSYSTEMS,
  THRESHOLDS,
  UsageError,
  type AllowRule,
  type CheckId,
  type Ecosystem,
  type Threshold,
} from './types.js';

export const PROJECT_CONFIG = '.pkgsniff.json';
/** How many privateNames, and how long, a project file you haven't trusted may add: each costs a match per package name. */
const UNTRUSTED_PRIVATE_NAMES = 1000;
const UNTRUSTED_PATTERN_LENGTH = 256;

/** An accepted risk: the checks turned off for one package, and why, until when and for which versions. */
export interface AllowEntry {
  checks: CheckId[];
  reason?: string;
  /** The last day it applies, YYYY-MM-DD (UTC). */
  expires?: string;
  versions?: string[];
}

/** What every allow entry must say. */
export interface AcceptedRisks {
  requireReason?: boolean;
  /** It must expire within this many days; 0 turns allow entries off. */
  maxDays?: number;
}

export interface ConfigFile {
  $schema?: string;
  checks?: Partial<Record<CheckId, boolean>>;
  privateNames?: string[];
  /** "npm:left-pad" -> the checks turned off for that package, or an accepted risk. */
  allow?: Record<string, CheckId[] | AllowEntry>;
  thresholds?: Partial<Record<Threshold, number>>;
  acceptedRisks?: AcceptedRisks;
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
  /** The other settings it loosens that don't apply until you trust it ("allows npm:left-pad", "sets lowDownloads to 10"). */
  ignored: string[];
  allow: AllowRule[];
  thresholds: Record<Threshold, number>;
  /** The organization's policy file, when there is one. */
  managed?: string;
  /** Allow entries that don't apply, and why ("npm:x in .pkgsniff.json: it expired on 2027-01-31"). */
  notApplied: string[];
  /** What allow entries must say, the strictest of every file, and the files that say so. */
  acceptedRisks: { requireReason: boolean; maxDays?: number; from: string[] };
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
  /** The organization's policy file; null for none (tests). Default: managedPolicyPath(). */
  managedFile?: string | null;
  /** Today, for expiry dates. */
  now?: Date;
}

/**
 * Where an administrator puts the organization's policy: %ProgramData%\pkgsniff\policy.json on Windows,
 * /Library/Application Support/pkgsniff/policy.json on macOS, /etc/pkgsniff/policy.json elsewhere.
 * The hook stops an agent from writing it, or from moving ProgramData for a command that runs pkgsniff.
 */
export function managedPolicyPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (platform === 'win32') return join(env.ProgramData || env.ALLUSERSPROFILE || 'C:\\ProgramData', 'pkgsniff', 'policy.json');
  if (platform === 'darwin') return '/Library/Application Support/pkgsniff/policy.json';
  return '/etc/pkgsniff/policy.json';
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

/** What install and check print about allow entries that don't apply. */
export function allowNote(notApplied: readonly string[]): string | undefined {
  return notApplied.length === 0 ? undefined : `Note: ${notApplied.length === 1 ? 'this allow entry doesn\'t' : 'these allow entries don\'t'} apply: ${notApplied.join('; ')}.`;
}

/** What install and check print when the project's .pkgsniff.json loosens checks and you haven't trusted it. */
export function untrustedNote(ids: readonly CheckId[], ignored: readonly string[] = []): string | undefined {
  const trust = 'read it, then run "pkgsniff checks trust".';
  if (ignored.length === 0) {
    return ids.length === 0 ? undefined : `Note: this project's ${PROJECT_CONFIG} turns off ${ids.join(', ')}, which stays on until you trust the file: ${trust}`;
  }
  const what = [...(ids.length > 0 ? [`turns off ${ids.join(', ')}`] : []), ...ignored].join('; ');
  return `Note: this project's ${PROJECT_CONFIG} loosens pkgsniff (${what}), which doesn't apply until you trust the file: ${trust}`;
}

/** "npm:left-pad" -> npm, left-pad. A Maven name keeps its own colon: "maven:com.google.guava:guava". */
/** A package name, or a pattern with *, in each ecosystem: no version (left-pad@1.3.0 and guava:33.0 would never match). */
const ALLOW_NAME: Record<Ecosystem | 'github', RegExp> = {
  github: /^[\w.-]+\/[\w.*-]+$/,
  npm: /^(?:@[\w.*~-]+\/)?[\w.*~-]+$/,
  pypi: /^[\w.*-]+$/,
  crates: /^[\w*-]+$/,
  maven: /^[\w.*-]+:[\w.*-]+$/,
  rubygems: /^[\w.*-]+$/,
  go: /^[\w.*~+-]+(?:\/[\w.*~+-]+)*$/,
};

export function parseAllowKey(key: string, origin: string): { ecosystem: Ecosystem | 'github'; name: string } {
  const at = key.indexOf(':');
  const ecosystem = key.slice(0, Math.max(at, 0)).trim().toLowerCase() as Ecosystem | 'github';
  const name = key.slice(at + 1).trim();
  if (at === -1 || !(ecosystem === 'github' || ECOSYSTEMS.includes(ecosystem)) || !ALLOW_NAME[ecosystem].test(name)) {
    throw new UsageError(
      `"${key}" in ${origin}: name the package as <ecosystem>:<name>, like npm:left-pad, pypi:requests, crates:serde, maven:com.google.guava:guava, rubygems:rails or go:github.com/google/uuid, with no version (a repository: github:owner/repo).`,
    );
  }
  return { ecosystem, name };
}

/** The checks to turn off for one package, each one a config file may turn off for it. */
export function allowableChecks(values: readonly string[], origin: string): CheckId[] {
  const ids = [...new Set(values.map((v) => v.trim().toLowerCase()))];
  for (const id of ids) {
    if (!isCheckId(id)) throw new UsageError(`Unknown check "${id}" in ${origin}. Run "pkgsniff checks" to see them all.`);
    if (!isAllowable(id)) {
      const can = CHECKS.filter((c) => isAllowable(c.id)).map((c) => c.id);
      throw new UsageError(`"${id}" can't be turned off for one package (in ${origin}). These can: ${can.join(', ')}.`);
    }
  }
  return ids as CheckId[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A real calendar day written YYYY-MM-DD. */
export const isDay = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
const DAY_MS = 86_400_000;
const daysFrom = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

function allowChecks(key: string, ids: unknown, path: string): CheckId[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string')) {
    throw new UsageError(`"${key}" in ${path} must list the checks to turn off for it, like ["age"].`);
  }
  return allowableChecks(ids as string[], path);
}

/** {"checks": [...], "reason": "...", "expires": "2027-06-30", "versions": ["1.3.0"]}, checked. */
function allowEntry(key: string, value: unknown, path: string): AllowEntry {
  if (!isObject(value)) {
    throw new UsageError(
      `"${key}" in ${path} must list the checks to turn off for it, like ["age"], or be an accepted risk like ` +
        '{"checks": ["age"], "reason": "reviewed by security", "expires": "2027-06-30", "versions": ["1.3.0"]}.',
    );
  }
  for (const k of Object.keys(value)) {
    if (k !== 'checks' && k !== 'reason' && k !== 'expires' && k !== 'versions') {
      throw new UsageError(`Unknown setting "${k}" for "${key}" in ${path}. An allow entry has "checks", "reason", "expires" and "versions".`);
    }
  }
  const entry: AllowEntry = { checks: allowChecks(key, value.checks, path) };
  if (value.reason !== undefined) {
    if (typeof value.reason !== 'string' || value.reason.trim() === '') throw new UsageError(`"reason" for "${key}" in ${path} must be some text.`);
    entry.reason = value.reason.trim();
  }
  if (value.expires !== undefined) {
    if (typeof value.expires !== 'string' || !isDay(value.expires)) throw new UsageError(`"expires" for "${key}" in ${path} must be a date like "2027-06-30".`);
    entry.expires = value.expires;
  }
  if (value.versions !== undefined) {
    if (/^github:/i.test(key)) throw new UsageError(`"versions" for "${key}" in ${path}: a repository has no versions; leave it out.`);
    if (!Array.isArray(value.versions) || value.versions.length === 0 || value.versions.some((v) => typeof v !== 'string' || !/^\S+$/.test(v))) {
      throw new UsageError(`"versions" for "${key}" in ${path} must list versions, like ["1.3.0"].`);
    }
    entry.versions = value.versions as string[];
  }
  return entry;
}

/** Why an allow entry doesn't apply today, if it doesn't. `rules` is undefined for the policy file's own entries. */
function allowProblem(entry: AllowEntry, today: string, rules?: LoadedConfig['acceptedRisks']): string | undefined {
  if (entry.expires !== undefined && entry.expires < today) return `it expired on ${entry.expires}`;
  if (!rules) return undefined;
  const by = `acceptedRisks in ${rules.from.join(', ')}`;
  if (rules.maxDays === 0) return `allow entries are turned off (${by})`;
  if (rules.requireReason && entry.reason === undefined) return `it gives no reason, which ${by} requires`;
  if (rules.maxDays !== undefined && (entry.expires === undefined || daysFrom(today, entry.expires) > rules.maxDays)) {
    return `it must expire within ${rules.maxDays} days (${by})`;
  }
  return undefined;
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
  if (!isObject(raw)) throw new UsageError(`${path} must hold a JSON object.`);
  const obj = raw;
  for (const key of Object.keys(obj)) {
    if (key !== 'checks' && key !== 'privateNames' && key !== 'allow' && key !== 'thresholds' && key !== 'acceptedRisks' && key !== '$schema') {
      throw new UsageError(`Unknown setting "${key}" in ${path}. Settings are "checks", "privateNames", "allow", "thresholds" and "acceptedRisks".`);
    }
  }
  const out: ConfigFile = {};
  if (typeof obj.$schema === 'string') out.$schema = obj.$schema;
  if (obj.checks !== undefined) {
    if (!isObject(obj.checks)) {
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
  if (obj.allow !== undefined) {
    if (!isObject(obj.allow)) throw new UsageError(`"allow" in ${path} must be an object like {"npm:left-pad": ["age"]}.`);
    const allow: Record<string, CheckId[] | AllowEntry> = {};
    for (const [key, value] of Object.entries(obj.allow)) {
      parseAllowKey(key, path);
      allow[key] = Array.isArray(value) ? allowChecks(key, value, path) : allowEntry(key, value, path);
    }
    out.allow = allow;
  }
  if (obj.acceptedRisks !== undefined) {
    const rules = obj.acceptedRisks;
    if (!isObject(rules)) throw new UsageError(`"acceptedRisks" in ${path} must be an object like {"requireReason": true, "maxDays": 90}.`);
    const accepted: AcceptedRisks = {};
    for (const [k, v] of Object.entries(rules)) {
      if (k === 'requireReason') {
        if (typeof v !== 'boolean') throw new UsageError(`"requireReason" in ${path} must be true or false.`);
        accepted.requireReason = v;
      } else if (k === 'maxDays') {
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new UsageError(`"maxDays" in ${path} must be a whole number, 0 or more.`);
        accepted.maxDays = v;
      } else {
        throw new UsageError(`Unknown setting "${k}" in "acceptedRisks" in ${path}. It has "requireReason" and "maxDays".`);
      }
    }
    out.acceptedRisks = accepted;
  }
  if (obj.thresholds !== undefined) {
    if (!isObject(obj.thresholds)) throw new UsageError(`"thresholds" in ${path} must be an object like {"minPackageAgeDays": 60}.`);
    const thresholds: Partial<Record<Threshold, number>> = {};
    for (const [name, value] of Object.entries(obj.thresholds)) {
      if (!(THRESHOLDS as readonly string[]).includes(name)) {
        throw new UsageError(`Unknown threshold "${name}" in ${path}. Thresholds are ${THRESHOLDS.join(', ')}.`);
      }
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new UsageError(`"${name}" in ${path} must be a whole number, 0 or more.`);
      }
      thresholds[name as Threshold] = value;
    }
    out.thresholds = thresholds;
  }
  return out;
}

export function loadConfig(inputs: ConfigInputs): LoadedConfig {
  const env = inputs.env ?? process.env;
  const today = (inputs.now ?? new Date()).toISOString().slice(0, 10);
  // Every file is read first: the rules for allow entries come from all of them, the strictest winning.
  const read = (file: string, text?: string, trusted = true) => ({ file, cfg: readConfigFile(file, text), trusted });
  const managedFile = inputs.managedFile === undefined ? managedPolicyPath(env) : inputs.managedFile;
  const managed = managedFile && existsSync(managedFile) ? read(managedFile) : undefined;
  const userFile = inputs.userFile === undefined ? userConfigPath(env) : inputs.userFile;
  const layers: Array<ReturnType<typeof read>> = [];
  if (userFile && userFile !== managedFile && existsSync(userFile)) layers.push(read(userFile));
  if (inputs.project) layers.push(read(inputs.project.file, inputs.project.text));
  else if (inputs.project === undefined) {
    const projectFile = findProjectConfig(inputs.cwd);
    if (projectFile && projectFile !== userFile && projectFile !== managedFile) {
      const text = readFileSync(projectFile, 'utf8');
      const trustFile = inputs.trustFile !== undefined ? inputs.trustFile : userFile ? trustFileNextTo(userFile) : null;
      layers.push(read(projectFile, text, trustFile !== null && isTrusted(projectFile, text, trustFile)));
    }
  }
  const acceptedRisks: LoadedConfig['acceptedRisks'] = { requireReason: false, from: [] };
  // Rules only tighten, so an untrusted project's count too.
  for (const { file, cfg } of managed ? [managed, ...layers] : layers) {
    const rules = cfg.acceptedRisks;
    if (!rules || (!rules.requireReason && rules.maxDays === undefined)) continue;
    if (rules.requireReason) acceptedRisks.requireReason = true;
    if (rules.maxDays !== undefined && (acceptedRisks.maxDays === undefined || rules.maxDays < acceptedRisks.maxDays)) acceptedRisks.maxDays = rules.maxDays;
    acceptedRisks.from.push(file);
  }

  const on = new Set<CheckId>(DEFAULT_CHECKS);
  const sources = new Map<CheckId, string>(CHECKS.map((c) => [c.id, 'default']));
  const files: string[] = [];
  const privateNames: string[] = [];
  const untrusted: CheckId[] = [];
  const ignored: string[] = [];
  const allow: AllowRule[] = [];
  const notApplied: string[] = [];
  const thresholds: Record<Threshold, number> = { ...DEFAULT_THRESHOLDS, ...managed?.cfg.thresholds };
  const set = (id: CheckId, value: boolean, origin: string) => {
    if (!value && checkInfo(id).required) {
      // "--disable all" leaves the required check on; naming it alone is a mistake worth saying.
      return;
    }
    if (value) on.add(id);
    else on.delete(id);
    sources.set(id, origin);
  };
  const admit = (key: string, value: CheckId[] | AllowEntry, file: string, fromPolicy = false) => {
    const entry = Array.isArray(value) ? { checks: value } : value;
    const why = allowProblem(entry, today, fromPolicy ? undefined : acceptedRisks);
    if (why) return notApplied.push(`${key} in ${file}: ${why}`);
    const rule = { ...parseAllowKey(key, file), ...entry, from: file };
    // A pattern (npm:*) would turn a check the policy locks on off for every package it matches: only the policy may.
    const locked = fromPolicy || !rule.name.includes('*') ? [] : rule.checks.filter((id) => managed?.cfg.checks?.[id] === true);
    if (locked.length > 0) notApplied.push(`${key} in ${file}: ${locked.join(', ')} ${locked.length === 1 ? 'is' : 'are'} locked on by ${managed!.file}`);
    const checks = rule.checks.filter((id) => !locked.includes(id));
    if (checks.length > 0) allow.push({ ...rule, checks });
  };
  const offChecks = (cfg: ConfigFile) => Object.entries(cfg.checks ?? {}).filter(([, v]) => !v).map(([id]) => id as CheckId);
  for (const id of managed ? offChecks(managed.cfg) : []) {
    if (checkInfo(id).required) throw new UsageError(`"${id}" can't be turned off (in ${managed!.file}).`);
    set(id, false, managed!.file); // where everyone starts
  }
  if (managed) files.push(managed.file);
  for (const { file, cfg, trusted } of layers) {
    files.push(file);
    for (const [id, value] of Object.entries(cfg.checks ?? {}) as Array<[CheckId, boolean]>) {
      if (!value && checkInfo(id).required) throw new UsageError(`"${id}" can't be turned off (in ${file}).`);
      if (!value && !trusted) {
        // Say only what trusting the file would change.
        if (on.has(id) && managed?.cfg.checks?.[id] !== true) untrusted.push(id);
      } else set(id, value, file);
    }
    const names = cfg.privateNames ?? [];
    const kept = trusted ? names : names.filter((n) => n.length <= UNTRUSTED_PATTERN_LENGTH).slice(0, UNTRUSTED_PRIVATE_NAMES);
    if (kept.length < names.length) ignored.push(`lists ${names.length - kept.length} privateNames beyond ${UNTRUSTED_PRIVATE_NAMES}, or longer than ${UNTRUSTED_PATTERN_LENGTH} characters`);
    privateNames.push(...kept);
    for (const [key, value] of Object.entries(cfg.allow ?? {})) {
      if (trusted) admit(key, value, file);
      else ignored.push(`allows ${key}`);
    }
    for (const [name, value] of Object.entries(cfg.thresholds ?? {}) as Array<[Threshold, number]>) {
      // Raising a threshold only makes checks stricter, so an untrusted file may do that. Not the cooldown:
      // a long one installs old versions, with their known holes.
      if (trusted || (value >= thresholds[name] && name !== 'versionCooldownHours')) thresholds[name] = value;
      else if (value >= (managed?.cfg.thresholds?.[name] ?? 0)) ignored.push(`sets ${name} to ${value}`); // below the policy's floor, trust wouldn't help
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

  if (managed) {
    // The policy's word is final where it is stricter: what it turns on, and its thresholds as a floor.
    for (const [id, value] of Object.entries(managed.cfg.checks ?? {}) as Array<[CheckId, boolean]>) if (value) set(id, true, managed.file);
    for (const [name, value] of Object.entries(managed.cfg.thresholds ?? {}) as Array<[Threshold, number]>) thresholds[name] = Math.max(thresholds[name], value);
    privateNames.push(...(managed.cfg.privateNames ?? []));
    for (const [key, value] of Object.entries(managed.cfg.allow ?? {})) admit(key, value, managed.file, true);
  }

  return { checks: on, privateNames, sources, files, untrusted, ignored, allow, thresholds, notApplied, acceptedRisks, ...(managed ? { managed: managed.file } : {}) };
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
  writeConfigFile(path, { ...cfg, checks });
  return path;
}

/**
 * Turns checks off for one package in a config file ("npm:left-pad": ["age"]), keeping its other settings,
 * with why, until when and for which versions when given (each replacing what the entry said). Returns the key
 * and the entry written.
 */
export function allowInConfigFile(
  path: string,
  key: string,
  ids: CheckId[],
  more: Omit<AllowEntry, 'checks'> = {},
  today = new Date().toISOString().slice(0, 10),
): { key: string; entry: AllowEntry } {
  const cfg: ConfigFile = existsSync(path) ? readConfigFile(path) : {};
  const { ecosystem, name } = parseAllowKey(key, 'the command line');
  if (ecosystem === 'github' && more.versions) throw new UsageError('--version: a repository has no versions; leave it out.');
  const canonical = `${ecosystem}:${name}`;
  // The entry for this package however it is spelled (pypi:Django, typing_extensions), so there is one, not two.
  const entries = Object.entries(cfg.allow ?? {});
  const at = entries.findIndex(([k]) => {
    const p = parseAllowKey(k, path);
    if (p.ecosystem !== ecosystem || p.name.includes('*')) return p.ecosystem === ecosystem && p.name === name;
    return ecosystem === 'github' ? p.name.toLowerCase() === name.toLowerCase() : matchesNamePattern(ecosystem, name, [p.name]);
  });
  const had = at === -1 ? undefined : entries[at]![1];
  const before: AllowEntry = had === undefined ? { checks: [] } : Array.isArray(had) ? { checks: had } : had;
  if (more.expires === undefined && before.expires !== undefined && before.expires < today) {
    throw new UsageError(`The entry for ${canonical} expired on ${before.expires}: give it a new date with --expires <YYYY-MM-DD|90d>.`);
  }
  const [reason, expires, versions] = [more.reason ?? before.reason, more.expires ?? before.expires, more.versions ?? before.versions];
  const entry: AllowEntry = {
    checks: [...new Set([...before.checks, ...ids])],
    ...(reason !== undefined ? { reason } : {}),
    ...(expires !== undefined ? { expires } : {}),
    ...(versions !== undefined ? { versions } : {}),
  };
  allowEntry(canonical, entry, 'the command line'); // what the file can't hold would stop every later run
  const plain = entry.reason === undefined && entry.expires === undefined && entry.versions === undefined;
  const value = plain ? entry.checks : entry;
  if (at === -1) entries.push([canonical, value]);
  else entries[at] = [canonical, value];
  writeConfigFile(path, { ...cfg, allow: Object.fromEntries(entries) });
  return { key: canonical, entry };
}

/** Writes a config file in one key order, leaving out empty settings. */
function writeConfigFile(path: string, cfg: ConfigFile): void {
  const next: ConfigFile = {};
  if (cfg.$schema) next.$schema = cfg.$schema;
  if (cfg.checks && Object.keys(cfg.checks).length > 0) next.checks = cfg.checks;
  if (cfg.privateNames && cfg.privateNames.length > 0) next.privateNames = cfg.privateNames;
  if (cfg.allow && Object.keys(cfg.allow).length > 0) next.allow = cfg.allow;
  if (cfg.thresholds && Object.keys(cfg.thresholds).length > 0) next.thresholds = cfg.thresholds;
  if (cfg.acceptedRisks && Object.keys(cfg.acceptedRisks).length > 0) next.acceptedRisks = cfg.acceptedRisks;
  writeJson(path, next);
}
