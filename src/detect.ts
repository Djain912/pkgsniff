import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isClient, type Client, type Ecosystem } from './types.js';

export interface Project {
  ecosystem: Ecosystem;
  client: Client;
}

const NPM_MARKERS = ['package.json'];
const PYTHON_MARKERS = ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile', 'uv.lock', 'poetry.lock'];
const RUST_MARKERS = ['Cargo.toml'];
const RUBY_MARKERS = ['Gemfile', 'gems.rb'];
const GO_MARKERS = ['go.mod'];
const MAVEN_MARKERS = ['pom.xml'];
const GRADLE_MARKERS = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'];

const NPM_LOCKFILES: Array<[string, Client]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

/**
 * Folders that belong to the project in `cwd`: cwd itself plus its parents up to the
 * repository root (the folder holding .git). Outside a repository only cwd counts, and
 * the home folder never counts unless it is cwd: a stray ~/package.json would
 * otherwise make every folder look like an npm project.
 */
export function projectFolders(cwd: string): string[] {
  const start = path.resolve(cwd);
  const home = path.resolve(homedir());
  const dirs: string[] = [];
  for (let dir = start; ; ) {
    if (dir === start || dir !== home) dirs.push(dir);
    if (existsSync(path.join(dir, '.git'))) return dirs;
    const parent = path.dirname(dir);
    if (parent === dir) return [start];
    dir = parent;
  }
}

const has = (dir: string, file: string) => existsSync(path.join(dir, file));

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** The "packageManager" field, e.g. "pnpm@9.1.0" -> pnpm. */
function declaredNpmClient(dir: string): Client | undefined {
  try {
    const pkg = JSON.parse(readText(path.join(dir, 'package.json'))) as { packageManager?: unknown };
    const name = typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@')[0] : undefined;
    return name !== undefined && isClient(name) && ['npm', 'pnpm', 'yarn', 'bun'].includes(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

/** Nearest folder wins: in a workspace the lockfile sits at the root. */
function npmClient(dirs: string[]): Client {
  for (const dir of dirs) {
    for (const [file, client] of NPM_LOCKFILES) if (has(dir, file)) return client;
    const declared = declaredNpmClient(dir);
    if (declared) return declared;
  }
  return 'npm';
}

function pythonClient(dirs: string[]): Client {
  for (const dir of dirs) {
    if (has(dir, 'uv.lock')) return 'uv';
    if (has(dir, 'poetry.lock')) return 'poetry';
    if (has(dir, 'Pipfile.lock') || has(dir, 'Pipfile')) return 'pipenv';
    const pyproject = readText(path.join(dir, 'pyproject.toml'));
    if (/^\[tool\.poetry\]/m.test(pyproject)) return 'poetry';
    if (/^\[tool\.uv\]/m.test(pyproject)) return 'uv';
  }
  return 'pip';
}

/**
 * The ecosystems the project in `cwd` uses, with the package manager for each. From the
 * nearest folder that has any project file; both when that folder has both.
 */
export function detectProjects(cwd: string): Project[] {
  const dirs = projectFolders(cwd);
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs[i]!;
    const above = dirs.slice(i);
    const found: Project[] = [];
    if (NPM_MARKERS.some((f) => has(dir, f))) found.push({ ecosystem: 'npm', client: npmClient(above) });
    if (PYTHON_MARKERS.some((f) => has(dir, f))) found.push({ ecosystem: 'pypi', client: pythonClient(above) });
    if (RUST_MARKERS.some((f) => has(dir, f))) found.push({ ecosystem: 'crates', client: 'cargo' });
    if (RUBY_MARKERS.some((f) => has(dir, f))) found.push({ ecosystem: 'rubygems', client: 'bundle' });
    if (GO_MARKERS.some((f) => has(dir, f))) found.push({ ecosystem: 'go', client: 'go' });
    if (GRADLE_MARKERS.some((f) => has(dir, f))) found.push({ ecosystem: 'maven', client: 'gradle' });
    else if (MAVEN_MARKERS.some((f) => has(dir, f))) found.push({ ecosystem: 'maven', client: 'maven' });
    if (found.length > 0) return found;
  }
  return [];
}
