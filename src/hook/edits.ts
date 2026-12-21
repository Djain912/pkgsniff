// The hook for file edits: Java has no command that adds a dependency, so agents edit
// pom.xml, build.gradle(.kts) or the version catalog. When an edit adds an artifact, it is
// checked against the repository before the edit is made, and the edit is blocked if it fails.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GuardResult } from '../guard.js';
import type { CheckId, Client, PackageRequest } from '../types.js';
import { addedArtifacts, artifactsIn, buildFileKind, type BuildFileKind, type Declared } from './build-files.js';
import type { HookOutcome } from './claude.js';
import { hookChecks } from './hook-config.js';
import { addedDependencies, manifestKind, sourcesAdded, type ManifestDependency, type ManifestKind } from './manifests.js';
import { ASK_THE_USER, CLAUDE_SETTINGS, SETTINGS_FILE } from './prefilter.js';

interface TextEdit {
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
}

export interface EditEvent {
  tool_name?: unknown;
  cwd?: unknown;
  tool_input?: { file_path?: unknown; content?: unknown; edits?: unknown } & TextEdit;
}

const lf = (s: string) => s.replace(/\r\n/g, '\n');

/** Applies one Edit the way Claude Code does; undefined when old_string isn't in the text. */
function apply(text: string, edit: TextEdit): string | undefined {
  if (typeof edit.old_string !== 'string' || typeof edit.new_string !== 'string' || edit.old_string === '') return undefined;
  const oldText = lf(edit.old_string);
  const newText = lf(edit.new_string);
  const at = text.indexOf(oldText);
  if (at === -1) return undefined;
  return edit.replace_all === true ? text.split(oldText).join(newText) : text.slice(0, at) + newText + text.slice(at + oldText.length);
}

/**
 * The artifacts an Edit, MultiEdit or Write adds to a build file. When an edit doesn't
 * apply to the file as it is on disk, its new text is read on its own.
 */
export function artifactsAdded(event: EditEvent, read: (file: string) => string, privateGroups: string[]): Declared[] {
  const input = event.tool_input ?? {};
  const file = input.file_path;
  if (typeof file !== 'string') return [];
  const kind = buildFileKind(file);
  if (!kind) return [];
  let before = '';
  try {
    before = lf(read(file));
  } catch {
    // a new file
  }

  if (event.tool_name === 'Write') {
    return typeof input.content === 'string' ? addedArtifacts(before, lf(input.content), kind, privateGroups) : [];
  }
  const edits: TextEdit[] = event.tool_name === 'MultiEdit' && Array.isArray(input.edits) ? (input.edits as TextEdit[]) : [input];
  let after: string | undefined = before;
  for (const edit of edits) after = after === undefined ? undefined : apply(after, edit);
  if (after !== undefined) return addedArtifacts(before, after, kind, privateGroups);

  // Couldn't replay the edit: judge the new text by itself against what the file already has.
  const fragments = edits.map((e) => (typeof e.new_string === 'string' ? lf(e.new_string) : '')).join('\n');
  const text = kind === 'catalog' && !/^\s*\[libraries\]/m.test(fragments) ? `[libraries]\n${fragments}` : fragments;
  const ownGroup = artifactsIn(before, kind).ownGroup;
  return addedArtifacts(before, text, kind, ownGroup ? [...privateGroups, ownGroup] : privateGroups, true);
}

const coordinate = (d: Declared) => `${d.group}:${d.artifact}${d.version ? `:${d.version}` : ''}`;

/** What the agent is told when the edit is blocked. */
export function blockMessage(file: string, kind: BuildFileKind, result: GuardResult): string {
  const tool = kind === 'pom' ? 'maven' : 'gradle';
  const blocked = result.reports.filter((x) => x.verdict === 'block');
  const lines = [
    `pkgsniff blocked this edit to ${path.basename(file)}: it adds ${blocked.length === 1 ? 'a dependency that fails' : 'dependencies that fail'} the checks.`,
    '',
  ];
  for (const r of blocked) {
    lines.push(r.request.raw);
    for (const f of r.findings.filter((x) => x.severity === 'block')) lines.push(`  x ${f.message}`);
    lines.push('');
  }
  lines.push(
    `Fix the coordinates, or choose a well-known alternative you are sure exists; don't add it another way. ` +
      `"pkgsniff ${tool} add <groupId:artifactId>" checks an artifact and prints what to add, with the version to use.`,
  );
  return lines.join('\n');
}

/** Groups never checked: internal artifacts from a private repository (PKGSNIFF_MAVEN_PRIVATE_GROUPS=com.acme,org.acme). */
export const privateGroups = (env: NodeJS.ProcessEnv = process.env): string[] =>
  (env.PKGSNIFF_MAVEN_PRIVATE_GROUPS ?? '').split(',').map((g) => g.trim()).filter(Boolean);

export interface EditHookDeps {
  read(file: string): string;
  check(requests: PackageRequest[], cwd: string): Promise<GuardResult>;
  privateGroups: string[];
}

const defaultDeps: EditHookDeps = {
  read: (file) => readFileSync(file, 'utf8'),
  // Loaded only when an edit adds an artifact: most build-file edits don't, and they stay fast.
  async check(requests, cwd) {
    const [{ createMavenAdapter }, { configFor, lookupContext, policyFor }, { checkPackages }] = await Promise.all([
      import('../adapters/maven.js'),
      import('../setup.js'),
      import('../guard.js'),
    ]);
    let policy;
    try {
      policy = policyFor({ strict: false, relaxed: false }, configFor(cwd, { enable: [], disable: [], deep: false }));
    } catch {
      policy = (await import('../checks.js')).DEFAULT_POLICY;
    }
    return checkPackages(createMavenAdapter(cwd), requests, lookupContext('maven', policy, { cwd }));
  },
  privateGroups: privateGroups(),
};

/** The text of a manifest before and after an Edit, MultiEdit or Write; after is undefined when the edit doesn't apply. */
function replay(event: EditEvent, read: (file: string) => string): { before: string; after?: string } {
  const input = event.tool_input ?? {};
  let before = '';
  try {
    before = lf(read(input.file_path as string));
  } catch {
    // a new file
  }
  if (event.tool_name === 'Write') return typeof input.content === 'string' ? { before, after: lf(input.content) } : { before };
  const edits: TextEdit[] = event.tool_name === 'MultiEdit' && Array.isArray(input.edits) ? (input.edits as TextEdit[]) : [input];
  let after: string | undefined = before;
  for (const edit of edits) after = after === undefined ? undefined : apply(after, edit);
  return after === undefined ? { before } : { before, after };
}

/** What an edit adds to package.json, pyproject.toml, requirements*.txt, Pipfile or Cargo.toml, as `added` reads it. */
function manifestAdded<T>(event: EditEvent, read: (file: string) => string, added: (before: string, after: string, kind: ManifestKind) => T[]): T[] {
  const file = event.tool_input?.file_path;
  if (typeof file !== 'string') return [];
  const kind = manifestKind(file);
  if (!kind) return [];
  const { before, after } = replay(event, read);
  // An edit whose old text isn't in the file fails in Claude Code itself, so nothing is added.
  return after === undefined ? [] : added(before, after, kind);
}

/** Registry dependencies an edit adds to a manifest. */
export const dependenciesAdded = (event: EditEvent, read: (file: string) => string): ManifestDependency[] =>
  manifestAdded(event, read, addedDependencies);

const CHECK_CLIENT: Record<ManifestDependency['ecosystem'], Client> = { npm: 'npm', pypi: 'pip', crates: 'cargo' };

export interface ManifestHookDeps {
  read(file: string): string;
  checks(cwd: string): ReadonlySet<CheckId>;
  check(client: Client, raws: string[], cwd: string): Promise<GuardResult>;
}

const manifestDeps: ManifestHookDeps = {
  read: (file) => readFileSync(file, 'utf8'),
  checks: hookChecks,
  // Loaded only when an edit adds a dependency.
  async check(client, raws, cwd) {
    const [{ adapterFor, configFor, lookupContext, policyFor }, { checkPackages }] = await Promise.all([
      import('../setup.js'),
      import('../guard.js'),
    ]);
    let policy;
    try {
      policy = policyFor({ strict: false, relaxed: false }, configFor(cwd, { enable: [], disable: [], deep: false }));
    } catch {
      policy = (await import('../checks.js')).DEFAULT_POLICY;
    }
    // The package manager will install the newest matching version, however new: check that one.
    const checks = new Set(policy.checks);
    checks.delete('cooldown');
    const adapter = await adapterFor(client, cwd);
    const requests: PackageRequest[] = [];
    for (const raw of raws) {
      try {
        requests.push(adapter.parseSpec(raw));
      } catch {
        // a spec pkgsniff can't read is left to the package manager
      }
    }
    return checkPackages(adapter, requests, lookupContext(adapter.ecosystem, { ...policy, checks }, { cwd }));
  },
};

/** The hook for edits to package manifests: dependencies the edit adds are checked first. */
export async function decideManifestEdit(event: EditEvent, deps: ManifestHookDeps = manifestDeps): Promise<HookOutcome> {
  const file = event.tool_input?.file_path as string;
  const cwd = typeof event.cwd === 'string' ? event.cwd : path.dirname(file);
  if (!deps.checks(cwd).has('hook-manifest-edits')) return { exitCode: 0, stderr: '' };
  const sources = manifestAdded(event, deps.read, sourcesAdded);
  if (sources.length > 0) {
    const lines = [`pkgsniff blocked this edit to ${path.basename(file)}: it adds a package source pkgsniff can't check.`, ''];
    lines.push(...sources.map((s) => `  ${s}`), '');
    lines.push(
      'pkgsniff checks packages from the registry by name. A URL, a git repository or another index can hold anything, ' +
        'so adding one is for the user to decide: ask them, and do not do it another way.',
    );
    return { exitCode: 2, stderr: lines.join('\n') };
  }
  const added = dependenciesAdded(event, deps.read);
  if (added.length === 0) return { exitCode: 0, stderr: '' };

  const byEcosystem = new Map<ManifestDependency['ecosystem'], ManifestDependency[]>();
  for (const d of added) byEcosystem.set(d.ecosystem, [...(byEcosystem.get(d.ecosystem) ?? []), d]);
  const results = await Promise.all(
    [...byEcosystem].map(async ([ecosystem, list]) => ({ ecosystem, result: await deps.check(CHECK_CLIENT[ecosystem], list.map((d) => d.raw), cwd) })),
  );
  const blocked = results.flatMap(({ ecosystem, result }) =>
    result.reports.filter((r) => r.verdict === 'block').map((r) => ({ ecosystem, report: r })),
  );
  if (blocked.length === 0) return { exitCode: 0, stderr: '' };

  const lines = [
    `pkgsniff blocked this edit to ${path.basename(file)}: it adds ${blocked.length === 1 ? 'a dependency that fails' : 'dependencies that fail'} the checks.`,
    '',
  ];
  for (const { report } of blocked) {
    lines.push(report.request.raw);
    for (const f of report.findings.filter((x) => x.severity === 'block')) lines.push(`  x ${f.message}`);
    lines.push('');
  }
  const client = CHECK_CLIENT[blocked[0]!.ecosystem];
  lines.push(
    "Choose a well-known alternative you are sure exists, or ask the user; don't add it another way. " +
      `"pkgsniff ${client} check <package>" checks a package without installing it.`,
  );
  return { exitCode: 2, stderr: lines.join('\n') };
}

/**
 * What in a Claude Code settings file keeps the pkgsniff hook running: each hook entry that runs
 * pkgsniff, the pkgsniff plugin turned on, and hooks not turned off as a whole. Text that isn't a
 * JSON object keeps nothing.
 */
function hookProtections(text: string): Set<string> {
  const out = new Set<string>();
  let doc: unknown = {};
  try {
    if (text.trim() !== '') doc = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return out;
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return out;
  const settings = doc as { disableAllHooks?: unknown; enabledPlugins?: unknown; hooks?: { PreToolUse?: unknown } };
  if (settings.disableAllHooks !== true) out.add('hooks on');
  if (typeof settings.enabledPlugins === 'object' && settings.enabledPlugins !== null) {
    for (const [id, on] of Object.entries(settings.enabledPlugins)) if (on === true && id.startsWith('pkgsniff@')) out.add(`plugin ${id}`);
  }
  for (const group of Array.isArray(settings.hooks?.PreToolUse) ? settings.hooks.PreToolUse : []) {
    const g = group as { matcher?: unknown; hooks?: unknown } | null;
    for (const hook of Array.isArray(g?.hooks) ? g.hooks : []) {
      const command = (hook as { command?: unknown } | null)?.command;
      if (typeof command === 'string' && /\bpkgsniff\b/.test(command)) out.add(`hook ${String(g?.matcher)} ${command}`);
    }
  }
  return out;
}

/** Blocks an edit to Claude Code's settings that takes away anything that keeps the pkgsniff hook running. */
function decideClaudeSettingsEdit(event: EditEvent, file: string, read: (file: string) => string): HookOutcome {
  const { before, after } = replay(event, read);
  if (after === undefined) return { exitCode: 0, stderr: '' }; // Claude Code rejects the edit itself
  const kept = hookProtections(after);
  if ([...hookProtections(before)].every((p) => kept.has(p))) return { exitCode: 0, stderr: '' };
  return {
    exitCode: 2,
    stderr: `pkgsniff blocked this edit to ${path.basename(file)}: it turns off the pkgsniff hook in Claude Code's settings.\n\n${ASK_THE_USER}`,
  };
}

/** Blocks edits to pkgsniff's settings, and to the registry or index npm and pip install from. */
function decideSettingsEdit(event: EditEvent, file: string): HookOutcome {
  const input = event.tool_input ?? {};
  const edits = Array.isArray(input.edits) ? (input.edits as Array<TextEdit | null>).map((e) => e?.new_string) : [];
  const added = [input.content, input.new_string, ...edits].filter((t): t is string => typeof t === 'string').join('\n');
  const packageManagerConfig = !/\.pkgsniff\.json$|[\\/]pkgsniff[\\/](?:config|trusted)\.json$/i.test(file);
  // Package-manager config holds other settings too; only where packages come from is pkgsniff's business.
  if (packageManagerConfig && !/registry|index|replace-with|find-links|\[source/i.test(added)) return { exitCode: 0, stderr: '' };
  const what = packageManagerConfig ? 'it changes the registry packages are installed from' : "it changes pkgsniff's settings";
  return { exitCode: 2, stderr: `pkgsniff blocked this edit to ${path.basename(file)}: ${what}.\n\n${ASK_THE_USER}` };
}

export async function decideEdit(event: EditEvent, deps: EditHookDeps = defaultDeps): Promise<HookOutcome> {
  const target = event.tool_input?.file_path;
  if (typeof target === 'string' && SETTINGS_FILE.test(target)) return decideSettingsEdit(event, target);
  if (typeof target === 'string' && CLAUDE_SETTINGS.test(target)) return decideClaudeSettingsEdit(event, target, deps.read);
  if (typeof target === 'string' && !buildFileKind(target) && manifestKind(target)) return decideManifestEdit(event);
  const added = artifactsAdded(event, deps.read, deps.privateGroups);
  if (added.length === 0) return { exitCode: 0, stderr: '' };
  const file = event.tool_input?.file_path as string;
  const requests = added.map((d) => ({ raw: coordinate(d), name: `${d.group}:${d.artifact}`, range: d.version ?? '' }));
  const cwd = typeof event.cwd === 'string' ? event.cwd : path.dirname(file);
  const result = await deps.check(requests, cwd);
  if (result.verdict !== 'block' || !result.reports.some((r) => r.findings.some((f) => f.severity === 'block'))) {
    return { exitCode: 0, stderr: '' };
  }
  return { exitCode: 2, stderr: blockMessage(file, buildFileKind(file)!, result) };
}
