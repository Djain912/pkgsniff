// The hook for file edits: Java has no command that adds a dependency, so agents edit
// pom.xml, build.gradle(.kts) or the version catalog. When an edit adds an artifact, it is
// checked against the repository before the edit is made, and the edit is blocked if it fails.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GuardResult } from '../guard.js';
import { allowHint } from '../report.js';
import { parseToml, tableAt } from '../toml.js';
import type { CheckId, Client, PackageRequest, Policy } from '../types.js';
import { addedArtifacts, artifactsIn, buildFileKind, type BuildFileKind, type Declared } from './build-files.js';
import type { HookOutcome } from './claude.js';
import { hookChecks, readableConfig } from './hook-config.js';
import { addedDependencies, manifestKind, sourcesAdded, type ManifestDependency, type ManifestKind } from './manifests.js';
import { RUNS_HOOK } from './agents.js';
import { HIDDEN_TEXT, hiddenLinesAdded } from '../hidden-text.js';
import { AGENT_SETTINGS, ASK_THE_USER, filePath, INSTRUCTION_FILE, MCP_CONFIG, SETTINGS_FILE } from './prefilter.js';
import { envNameProblem } from './raw-installs.js';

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
  if (typeof edit.old_string !== 'string' || typeof edit.new_string !== 'string') return undefined;
  // An empty old_string makes a new file.
  if (edit.old_string === '') return text === '' ? lf(edit.new_string) : undefined;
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
    for (const f of r.findings.filter((x) => x.severity !== 'info')) lines.push(`  ${f.severity === 'block' ? 'x' : '!'} ${f.message}`);
    lines.push('');
  }
  lines.push(
    `Fix the coordinates, or choose a well-known alternative you are sure exists; don't add it another way. ` +
      `"pkgsniff ${tool} add <groupId:artifactId>" checks an artifact and prints what to add, with the version to use.`,
  );
  const hint = allowHint(result);
  if (hint) lines.push(hint);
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

/**
 * The policy for dependencies an agent's edit adds. The agent chose them, so it is agent mode: warnings
 * block. A config file that can't be read leaves the defaults rather than letting the edit through.
 * Cooldown is left out: the package manager installs the newest matching version however new, and a
 * build file's version is the one the agent wrote. `cooldown` keeps it, where pkgsniff picks the version.
 */
export async function editPolicy(cwd: string, cooldown = false): Promise<Policy> {
  const { policyFor } = await import('../setup.js');
  const config = readableConfig(cwd);
  const policy: Policy = config
    ? policyFor({ strict: false, relaxed: false, agent: 'Claude Code' }, config)
    : { ...(await import('../checks.js')).DEFAULT_POLICY, agent: 'Claude Code' };
  const checks = new Set(policy.checks);
  if (!cooldown) checks.delete('cooldown');
  return { ...policy, checks };
}

const defaultDeps: EditHookDeps = {
  read: (file) => readFileSync(file, 'utf8'),
  // Loaded only when an edit adds an artifact: most build-file edits don't, and they stay fast.
  async check(requests, cwd) {
    const [{ createMavenAdapter }, { lookupContext }, { checkPackages }] = await Promise.all([
      import('../adapters/maven.js'),
      import('../setup.js'),
      import('../guard.js'),
    ]);
    const policy = await editPolicy(cwd);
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

const CHECK_CLIENT: Record<ManifestDependency['ecosystem'], Client> = { npm: 'npm', pypi: 'pip', crates: 'cargo', rubygems: 'gem', go: 'go' };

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
    const [{ adapterFor, lookupContext }, { checkPackages }] = await Promise.all([import('../setup.js'), import('../guard.js')]);
    const policy = await editPolicy(cwd);
    const adapter = await adapterFor(client, cwd);
    const requests: PackageRequest[] = [];
    for (const raw of raws) {
      try {
        requests.push(adapter.parseSpec(raw));
      } catch {
        // a spec pkgsniff can't read is left to the package manager
      }
    }
    return checkPackages(adapter, requests, lookupContext(adapter.ecosystem, policy, { cwd }));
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
    for (const f of report.findings.filter((x) => x.severity !== 'info')) lines.push(`  ${f.severity === 'block' ? 'x' : '!'} ${f.message}`);
    lines.push('');
  }
  const client = CHECK_CLIENT[blocked[0]!.ecosystem];
  lines.push(
    "Choose a well-known alternative you are sure exists, or ask the user; don't add it another way. " +
      `"pkgsniff ${client} check <package>" checks a package without installing it.`,
  );
  lines.push(...results.map(({ result }) => allowHint(result)).filter((h): h is string => h !== undefined));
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
    // Settings that can't be read keep nothing known: a sentinel nothing else has makes any change fail closed.
    if (text.trim() !== '') out.add(`unreadable ${text}`);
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
      // The whole hook entry is kept, keys sorted: its command, type and timeout all matter (a short timeout makes it fail open).
      if (typeof command === 'string' && /\bpkgsniff\b/.test(command)) out.add(`hook ${String(g?.matcher)} ${JSON.stringify(hook, Object.keys(hook as object).sort())}`);
    }
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * What keeps the pkgsniff hook running in another agent's hook file: each entry that runs it, whole
 * and under the same event and matcher (so its timeout, fail-closed setting and event stay), and the
 * agent's hooks not turned off (Copilot's disableAllHooks, Gemini CLI's hooksConfig, OpenCode's
 * "-pkgsniff", Codex's features.hooks). A hook script or plugin is kept whole: the agent doesn't change those.
 */
function agentHookProtections(text: string, file: string): Set<string> {
  const out = new Set<string>();
  if (file.endsWith('.toml')) {
    for (const line of text.split(/\r?\n/)) if (RUNS_HOOK.test(line)) out.add(`line ${line.trim()}`);
    let off: boolean;
    try {
      const features = tableAt(parseToml(text), 'features');
      off = features?.hooks === false || features?.codex_hooks === false;
    } catch {
      off = /\b(?:codex_)?hooks["']?\s*=\s*false\b/.test(text);
    }
    if (!off) out.add('hooks on');
    return out;
  }
  let doc: unknown;
  try {
    // A settings file that doesn't exist yet has every hook on.
    doc = /\.jsonc?$/i.test(file) ? (text.trim() === '' ? {} : JSON.parse(text.replace(/^\uFEFF/, ''))) : undefined;
  } catch {
    doc = undefined;
  }
  if (!isRecord(doc)) return out.add(text);
  const walk = (v: unknown, at: string, matcher: unknown): void => {
    if (Array.isArray(v)) for (const x of v) walk(x, at, matcher);
    else if (isRecord(v)) {
      const m = 'matcher' in v ? v.matcher : matcher;
      if (Object.values(v).some((x) => typeof x === 'string' && RUNS_HOOK.test(x))) out.add(`hook ${at} ${String(m)} ${JSON.stringify(v)}`);
      for (const [k, x] of Object.entries(v)) walk(x, `${at}/${k}`, m);
    }
  };
  walk(doc, '', undefined);
  const settings = doc as { disableAllHooks?: unknown; hooksConfig?: { enabled?: unknown; disabled?: unknown } };
  const disabled = Array.isArray(settings.hooksConfig?.disabled) && settings.hooksConfig.disabled.some((d) => typeof d === 'string' && /pkgsniff/i.test(d));
  if (settings.disableAllHooks !== true && settings.hooksConfig?.enabled !== false && !disabled && !JSON.stringify(doc).includes('"-pkgsniff"')) out.add('hooks on');
  return out;
}

const AGENT_OF_FILE: Array<[RegExp, string]> = [
  [/[\\/]\.claude[\\/]|^\.claude[\\/]/i, 'Claude Code'],
  [/\.codex[\\/]/i, 'Codex'],
  [/\.gemini[\\/]/i, 'Gemini CLI'],
  [/\.github[\\/]/i, 'GitHub Copilot'],
  [/\.cursor[\\/]/i, 'Cursor'],
  [/\.devin[\\/]/i, 'Devin'],
  [/\.windsurf[\\/]/i, 'Windsurf'],
  [/\.clinerules[\\/]|cline[\\/]hooks/i, 'Cline'],
  [/opencode/i, 'OpenCode'],
];

/** Blocks an edit to an agent's settings or hook file that takes away anything that keeps the pkgsniff hook running. */
/** The variables a settings file sets for every command and hook (Claude Code's "env"), as name=value. */
function settingsEnv(text: string): Set<string> {
  try {
    const doc: unknown = text.trim() === '' ? {} : JSON.parse(text.replace(/^\uFEFF/, ''));
    return new Set(isRecord(doc) && isRecord(doc.env) ? Object.entries(doc.env).map(([k, v]) => `${k}=${JSON.stringify(v)}`) : []);
  } catch {
    return new Set();
  }
}

function decideAgentSettingsEdit(event: EditEvent, file: string, read: (file: string) => string): HookOutcome {
  const { before, after } = replay(event, read);
  if (after === undefined) return { exitCode: 0, stderr: '' }; // the agent rejects the edit itself
  // PKGSNIFF_DISABLE or npm_config_registry in "env" reaches the hook and every command, as on a command line.
  const had = settingsEnv(before);
  const loosening = [...settingsEnv(after)].filter((e) => !had.has(e)).map((e) => envNameProblem(e.slice(0, e.indexOf('=')))).find(Boolean);
  if (loosening) return { exitCode: 2, stderr: `pkgsniff blocked this edit to ${path.basename(file)}: ${loosening}.\n\n${ASK_THE_USER}` };
  const claude = /\.claude[\\/]settings(?:\.local)?\.json$/i.test(file);
  const protections = claude ? hookProtections : agentHookProtections;
  const kept = protections(after, file);
  if ([...protections(before, file)].every((p) => kept.has(p))) return { exitCode: 0, stderr: '' };
  const agent = AGENT_OF_FILE.find(([re]) => re.test(file))?.[1] ?? 'the agent';
  return {
    exitCode: 2,
    stderr: `pkgsniff blocked this edit to ${path.basename(file)}: it turns off the pkgsniff hook in ${agent}'s settings.\n\n${ASK_THE_USER}`,
  };
}

/** Checks what an edit to an agent's config sets up to run later: MCP servers, hook commands, OpenCode plugins. */
async function decideConfigEdit(event: EditEvent, file: string, read: (file: string) => string): Promise<HookOutcome> {
  const { before, after } = replay(event, read);
  if (after === undefined) return { exitCode: 0, stderr: '' };
  const { decideLaunchEdit } = await import('./extensions.js');
  return decideLaunchEdit(file, before, after, typeof event.cwd === 'string' ? event.cwd : path.dirname(file));
}

/** Blocks an edit that adds hidden characters to an AI agent's instructions (hidden-text.ts). */
export function decideInstructionEdit(event: EditEvent, file: string, read: (file: string) => string, checks?: ReadonlySet<CheckId>): HookOutcome {
  const { before, after } = replay(event, read);
  const added = after === undefined ? [] : hiddenLinesAdded(before, after);
  if (added.length === 0 || !(checks ?? hookChecks(typeof event.cwd === 'string' ? event.cwd : path.dirname(file))).has('hook-hidden-text')) return { exitCode: 0, stderr: '' };
  return {
    exitCode: 2,
    stderr: [
      `pkgsniff blocked this edit to ${path.basename(file)}: it adds ${HIDDEN_TEXT}.`,
      '',
      ...added.map((h) => `  line ${h.line}: ${h.codes.join(', ')}`),
      '',
      'AI agents follow this file, so hidden text in it gives orders nobody reading the file sees: it is how prompt injections stay in a project. Write the text so it can be read, or leave it out. If the user wants these characters, they can turn this check off: pkgsniff checks disable hook-hidden-text',
    ].join('\n'),
  };
}

/** Lines that appear in one text and not the other (multiset difference, both ways). */
function changedLines(before: string, after: string): string[] {
  const count = (text: string) => {
    const m = new Map<string, number>();
    for (const line of text.split('\n')) m.set(line, (m.get(line) ?? 0) + 1);
    return m;
  };
  const b = count(before);
  const a = count(after);
  const out: string[] = [];
  for (const [line, n] of b) if ((a.get(line) ?? 0) < n) out.push(line);
  for (const [line, n] of a) if ((b.get(line) ?? 0) < n) out.push(line);
  return out;
}

/** Package-manager settings that change where packages come from, or let someone in between read or change them. */
const SENSITIVE_PM_SETTING =
  /registry|index|replace-with|find-links|source|mirror|cafile|strict-ssl|_authToken|trusted-host|proxy|extra-index|insecure|private|sumdb|sumcheck|(?:^|\s)-s(?:\s|=|$)/i;

/** Blocks edits to pkgsniff's settings, and to the registry or index npm and pip install from. */
function decideSettingsEdit(event: EditEvent, file: string, read: (file: string) => string): HookOutcome {
  const packageManagerConfig = !/\.pkgsniff\.json$|[\\/]pkgsniff[\\/](?:config|trusted|policy)\.json$/i.test(file);
  if (packageManagerConfig) {
    // Replay the edit and look at the lines it changes, not just the new text: a partial edit can keep
    // "registry" in a word outside the replaced part, or change a line that didn't have the keyword at all.
    const { before, after } = replay(event, read);
    if (after === undefined) return { exitCode: 0, stderr: '' }; // the agent rejects an edit that doesn't apply
    if (!changedLines(before, after).some((line) => SENSITIVE_PM_SETTING.test(line))) return { exitCode: 0, stderr: '' };
  }
  const what = packageManagerConfig ? 'it changes the registry packages are installed from' : "it changes pkgsniff's settings";
  return { exitCode: 2, stderr: `pkgsniff blocked this edit to ${path.basename(file)}: ${what}.\n\n${ASK_THE_USER}` };
}

export async function decideEdit(event: EditEvent, deps: EditHookDeps = defaultDeps): Promise<HookOutcome> {
  const raw = event.tool_input?.file_path;
  const target = typeof raw === 'string' ? filePath(raw) : raw;
  if (typeof target === 'string' && SETTINGS_FILE.test(target)) return decideSettingsEdit(event, target, deps.read);
  if (typeof target === 'string' && AGENT_SETTINGS.test(target)) {
    const outcome = decideAgentSettingsEdit(event, target, deps.read);
    // Hook scripts and OpenCode's plugin files are code, protected whole above; config files list what runs.
    return outcome.exitCode === 2 || !/\.(?:jsonc?|toml)$/i.test(target) ? outcome : decideConfigEdit(event, target, deps.read);
  }
  if (typeof target === 'string' && MCP_CONFIG.test(target)) return decideConfigEdit(event, target, deps.read);
  if (typeof target === 'string' && INSTRUCTION_FILE.test(target)) return decideInstructionEdit(event, target, deps.read);
  if (typeof target === 'string' && !buildFileKind(target) && manifestKind(target)) return decideManifestEdit(event);
  const added = artifactsAdded(event, deps.read, deps.privateGroups);
  if (added.length === 0) return { exitCode: 0, stderr: '' };
  const file = event.tool_input?.file_path as string;
  const requests = added.map((d) => ({ raw: coordinate(d), name: `${d.group}:${d.artifact}`, range: d.version ?? '' }));
  const cwd = typeof event.cwd === 'string' ? event.cwd : path.dirname(file);
  const result = await deps.check(requests, cwd);
  if (result.verdict !== 'block') return { exitCode: 0, stderr: '' };
  return { exitCode: 2, stderr: blockMessage(file, buildFileKind(file)!, result) };
}
