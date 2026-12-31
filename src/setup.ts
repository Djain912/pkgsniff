// What every command that checks packages needs: the adapter for the package manager, and the
// policy and lookup context built from the defaults, config files and flags. Shared by the CLI
// and the Claude Code hook.

import type { Options } from './args.js';
import { defaultCacheDir, FileCache } from './cache.js';
import { DEFAULT_POLICY } from './checks.js';
import { loadConfig, type ConfigInputs, type LoadedConfig } from './config.js';
import { httpGet } from './http.js';
import { goPrivatePatterns, privateScopesFor } from './private-names.js';
import { ecosystemOf, type Client, type Ecosystem, type EcosystemAdapter, type LookupContext, type Policy } from './types.js';

export const REQUEST_TIMEOUT_MS = 10_000;
export const REGISTRY_ENV: Partial<Record<Ecosystem, string>> = { npm: 'PKGSNIFF_NPM_REGISTRY', pypi: 'PKGSNIFF_PYPI_INDEX' };

/** Loads only the adapter the command needs: each pulls in its own parsers and libraries. */
export async function adapterFor(client: Client, cwd: string, passthrough: string[] = []): Promise<EcosystemAdapter> {
  const ecosystem = ecosystemOf(client);
  if (ecosystem === 'npm') return (await import('./adapters/npm.js')).npmAdapter;
  if (ecosystem === 'maven') return (await import('./adapters/maven.js')).createMavenAdapter(cwd);
  if (ecosystem === 'go') return (await import('./adapters/go.js')).goAdapter;
  if (ecosystem === 'rubygems') {
    const [{ createRubygemsAdapter }, { installedRuby }] = await Promise.all([import('./adapters/rubygems.js'), import('./ruby.js')]);
    let ruby: Promise<string | undefined> | undefined;
    return createRubygemsAdapter({ rubyVersion: (ctx) => (ruby ??= installedRuby(ctx.cache, ctx.now)) });
  }
  if (ecosystem === 'crates') {
    const { installedRust, projectRustVersion } = await import('./rust.js');
    const { createCratesAdapter } = await import('./adapters/crates.js');
    const mode = client === 'cargo-install' ? 'install' : 'add';
    // Like Cargo: versions are picked for the project's rust-version (cargo add), else the installed rustc.
    const ignore = passthrough.includes('--ignore-rust-version');
    const declared = mode === 'add' && !ignore ? projectRustVersion(cwd) : undefined;
    let rust: Promise<string | undefined> | undefined;
    const rustVersion = (ctx: LookupContext) =>
      (rust ??= ignore ? Promise.resolve(undefined) : declared ? Promise.resolve(declared) : installedRust(ctx.cache, ctx.now));
    return createCratesAdapter({ mode, rustVersion });
  }
  // Python starts while the adapter loads.
  const { findPython, pythonVersion } = await import('./python.js');
  const python = findPython(cwd);
  const version = pythonVersion(python);
  const { createPypiAdapter } = await import('./adapters/pypi.js');
  return createPypiAdapter({ python, pythonVersion: version, platform: process.platform, arch: process.arch, ...linuxLibc() });
}

/** Linux libc and glibc version, so musllinux and manylinux wheel tags match this machine; unknown leaves every wheel in. */
function linuxLibc(): { libc?: 'glibc' | 'musl'; glibcVersion?: string } {
  if (process.platform !== 'linux') return {};
  try {
    const header = (process.report?.getReport() as unknown as { header?: { glibcVersionRuntime?: unknown } } | undefined)?.header;
    if (header === undefined) return {};
    // Node reports glibcVersionRuntime on glibc builds only.
    return typeof header.glibcVersionRuntime === 'string' ? { libc: 'glibc', glibcVersion: header.glibcVersionRuntime } : { libc: 'musl' };
  } catch {
    return {};
  }
}

/** The policy: defaults, then config files and environment, then this run's flags. */
export function policyFor(options: Pick<Options, 'strict' | 'relaxed'> & { agent?: string }, config: LoadedConfig): Policy {
  // An agent installs the versions it remembers; unless the user chose otherwise, it gets told about their fixed holes.
  // The organization's policy turning it off is a starting point, as the defaults are.
  const from = config.sources.get('vulnerabilities');
  const stale = options.agent !== undefined && !config.checks.has('vulnerabilities') && (from === 'default' || from === config.managed);
  return {
    ...DEFAULT_POLICY,
    ...config.thresholds,
    strict: options.strict,
    relaxed: options.relaxed,
    agent: options.agent,
    ...(stale ? { staleVersions: true } : {}),
    checks: stale ? new Set([...config.checks, 'vulnerabilities']) : config.checks,
    privateNames: config.privateNames,
    allow: config.allow,
  };
}

/** Variables AI coding agents set in the shells they run commands in, and the agent each one means. */
const AGENT_ENV: ReadonlyArray<[string, string]> = [
  ['CLAUDECODE', 'Claude Code'],
  ['CODEX_SANDBOX', 'Codex'],
  ['CODEX_THREAD_ID', 'Codex'],
  ['GEMINI_CLI', 'Gemini CLI'],
  ['COPILOT_CLI', 'GitHub Copilot'],
  ['CURSOR_AGENT', 'Cursor'],
  ['CLINE_ACTIVE', 'Cline'],
  ['WINDSURF_CASCADE_TERMINAL', 'Windsurf'],
];
const isSet = (value: string | undefined): value is string => value !== undefined && value !== '' && !/^(?:0|false)$/i.test(value);

/**
 * The AI agent running pkgsniff, if one is ("agent mode": warnings block). PKGSNIFF_AGENT=1 turns
 * agent mode on and PKGSNIFF_AGENT=0 off; otherwise the agents' own variables and AI_AGENT decide.
 */
export function agentOf(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const forced = env.PKGSNIFF_AGENT;
  if (forced !== undefined && forced !== '') return isSet(forced) ? 'an AI agent (PKGSNIFF_AGENT)' : undefined;
  for (const [name, agent] of AGENT_ENV) if (isSet(env[name])) return agent;
  const named = env.AI_AGENT;
  if (!isSet(named)) return undefined;
  return /^(?:1|true|yes|on)$/i.test(named) ? 'an AI agent' : named;
}

export function configFor(cwd: string, options: Pick<Options, 'enable' | 'disable' | 'deep'>, project?: ConfigInputs['project']): LoadedConfig {
  return loadConfig({ cwd, enable: options.enable, disable: options.disable, deep: options.deep, project });
}

export function lookupContext(
  ecosystem: Ecosystem,
  policy: Policy,
  opts: { cwd: string; registry?: string; noCache?: boolean; now?: Date },
): LookupContext {
  const ctx: LookupContext = {
    now: opts.now ?? new Date(),
    policy,
    fetch: httpGet,
    registry: opts.registry ?? (REGISTRY_ENV[ecosystem] ? process.env[REGISTRY_ENV[ecosystem]!] : undefined),
    timeoutMs: REQUEST_TIMEOUT_MS,
    cache: opts.noCache ? undefined : new FileCache(defaultCacheDir()),
  };
  if (ecosystem === 'npm' && policy.checks.has('private-names')) ctx.privateScopes = privateScopesFor(opts.cwd);
  if (ecosystem === 'go' && policy.checks.has('private-names')) ctx.privateScopes = goPrivatePatterns();
  return ctx;
}
