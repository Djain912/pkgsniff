// Your own private packages. Two sources:
//   - "privateNames" in a config file: names or patterns ("@acme/*", "acme-*") that must never
//     come from the public registry (dependency confusion: someone publishes your internal
//     name publicly, often with a huge version number, and the installer picks theirs);
//   - npm scopes that .npmrc sends to another registry ("@acme:registry=https://npm.acme.dev"):
//     those packages never come from the public registry, so they aren't checked there.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import type { Ecosystem } from './types.js';

const PUBLIC_NPM_HOSTS = new Set(['registry.npmjs.org', 'registry.npmjs.com', 'registry.yarnpkg.com', 'registry.npmmirror.com']);

const normalize = (ecosystem: Ecosystem, name: string): string =>
  ecosystem === 'pypi'
    ? name.toLowerCase().replace(/[-_.]+/g, '-')
    : ecosystem === 'crates'
      ? name.toLowerCase().replace(/-/g, '_')
      : ecosystem === 'maven' || ecosystem === 'rubygems'
        ? name.toLowerCase()
        : name;

/**
 * Whether `text` matches a glob pattern where `*` stands for any run of characters. Two pointers,
 * no regex: a hostile pattern like "a*a*a*b" from a project file can't make it backtrack for seconds.
 */
function globMatch(text: string, pattern: string): boolean {
  let t = 0;
  let p = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === text[t]) {
      t++;
      p++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/** Whether `name` matches one of the names or patterns ("@acme/*", "acme-*"), spelled the way the ecosystem compares names. */
export function matchesNamePattern(ecosystem: Ecosystem, name: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const n = normalize(ecosystem, name);
  return patterns.some((p) => globMatch(n, normalize(ecosystem, p)));
}

/** The private registry an npm package's scope is sent to, if any. */
export function privateScopeOf(name: string, scopes: ReadonlyMap<string, string> | undefined): string | undefined {
  if (!scopes || !name.startsWith('@')) return undefined;
  const scope = name.slice(0, name.indexOf('/')).toLowerCase();
  return scopes.get(scope);
}

/** "@acme" -> registry host, from the lines "@acme:registry=<url>" of an .npmrc file. Nothing else is read. */
export function parseNpmrcScopes(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(@[a-z0-9][\w.-]*):registry\s*=\s*"?([^"\s]+)"?\s*$/i.exec(line);
    if (!m) continue;
    let host: string;
    try {
      host = new URL(m[2]!).host.toLowerCase();
    } catch {
      continue;
    }
    if (!PUBLIC_NPM_HOSTS.has(host)) out.set(m[1]!.toLowerCase(), host);
  }
  return out;
}

const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

/**
 * Scopes sent to a private registry by your user ~/.npmrc and the project's .npmrc (in the
 * nearest folder with a package.json, which is the one npm reads). The project's settings win.
 */
export function privateScopesFor(cwd: string, home = homedir(), env: NodeJS.ProcessEnv = process.env): Map<string, string> {
  const files: string[] = [env.NPM_CONFIG_USERCONFIG || env.npm_config_userconfig || join(home, '.npmrc')];
  let dir = cwd;
  const { root } = parse(cwd);
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) {
      files.push(join(dir, '.npmrc'));
      break;
    }
    if (dir === root || dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  const scopes = new Map<string, string>();
  for (const file of files) {
    const text = readText(file);
    if (text) for (const [scope, host] of parseNpmrcScopes(text)) scopes.set(scope, host);
  }
  return scopes;
}
