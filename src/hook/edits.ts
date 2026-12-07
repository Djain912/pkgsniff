// The hook for file edits: Java has no command that adds a dependency, so agents edit
// pom.xml, build.gradle(.kts) or the version catalog. When an edit adds an artifact, it is
// checked against the repository before the edit is made, and the edit is blocked if it fails.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GuardResult } from '../guard.js';
import type { PackageRequest } from '../types.js';
import { addedArtifacts, artifactsIn, buildFileKind, type BuildFileKind, type Declared } from './build-files.js';
import type { HookOutcome } from './claude.js';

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
    const [{ createMavenAdapter }, { defaultCacheDir, FileCache }, { DEFAULT_POLICY }, { checkPackages }, { httpGet }] = await Promise.all([
      import('../adapters/maven.js'),
      import('../cache.js'),
      import('../checks.js'),
      import('../guard.js'),
      import('../http.js'),
    ]);
    return checkPackages(createMavenAdapter(cwd), requests, {
      now: new Date(),
      policy: DEFAULT_POLICY,
      fetch: httpGet,
      timeoutMs: 10_000,
      cache: new FileCache(defaultCacheDir()),
    });
  },
  privateGroups: privateGroups(),
};

export async function decideEdit(event: EditEvent, deps: EditHookDeps = defaultDeps): Promise<HookOutcome> {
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
