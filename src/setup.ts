// What every command that checks packages needs: the adapter for the package manager, and the
// policy and lookup context built from the defaults, config files and flags. Shared by the CLI
// and the Claude Code hook.

import type { Options } from './args.js';
import { defaultCacheDir, FileCache } from './cache.js';
import { DEFAULT_POLICY } from './checks.js';
import { loadConfig, type ConfigInputs, type LoadedConfig } from './config.js';
import { httpGet } from './http.js';
import { privateScopesFor } from './private-names.js';
import { ecosystemOf, type Client, type Ecosystem, type EcosystemAdapter, type LookupContext, type Policy } from './types.js';

export const REQUEST_TIMEOUT_MS = 10_000;
export const REGISTRY_ENV: Partial<Record<Ecosystem, string>> = { npm: 'PKGSNIFF_NPM_REGISTRY', pypi: 'PKGSNIFF_PYPI_INDEX' };

/** Loads only the adapter the command needs: each pulls in its own parsers and libraries. */
export async function adapterFor(client: Client, cwd: string, passthrough: string[] = []): Promise<EcosystemAdapter> {
  const ecosystem = ecosystemOf(client);
  if (ecosystem === 'npm') return (await import('./adapters/npm.js')).npmAdapter;
  if (ecosystem === 'maven') return (await import('./adapters/maven.js')).createMavenAdapter(cwd);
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
  return createPypiAdapter({ python, pythonVersion: version, platform: process.platform, arch: process.arch });
}

/** The policy: defaults, then config files and environment, then this run's flags. */
export function policyFor(options: Pick<Options, 'strict' | 'relaxed'>, config: LoadedConfig): Policy {
  return { ...DEFAULT_POLICY, strict: options.strict, relaxed: options.relaxed, checks: config.checks, privateNames: config.privateNames };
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
  return ctx;
}
