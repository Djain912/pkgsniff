import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MetadataCache } from './cache.js';
import { projectFolders } from './detect.js';
import { parseToml, tableAt, type TomlTable } from './toml.js';

function readManifest(dir: string): TomlTable | undefined {
  try {
    return parseToml(readFileSync(path.join(dir, 'Cargo.toml'), 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The project's declared minimum Rust ("rust-version" in Cargo.toml), following
 * `rust-version.workspace = true` to the workspace root. Undefined when none is declared.
 */
export function projectRustVersion(cwd: string): string | undefined {
  let inherit = false;
  for (const dir of projectFolders(cwd)) {
    const manifest = readManifest(dir);
    if (!manifest) continue;
    if (!inherit) {
      const own = tableAt(manifest, 'package')?.['rust-version'];
      if (typeof own === 'string') return own;
      const fromWorkspace = typeof own === 'object' && !Array.isArray(own) && own.workspace === true;
      if (!fromWorkspace) return undefined;
      inherit = true;
    }
    const shared = tableAt(tableAt(manifest, 'workspace'), 'package')?.['rust-version'];
    if (typeof shared === 'string') return shared;
  }
  return undefined;
}

const RUSTC_KEY = 'rust:rustc-version';
/** Toolchains change rarely. After an upgrade, an hour-old answer only means older crate versions are preferred. */
const RUSTC_TTL_MS = 3_600_000;

/** The installed rustc's version, remembered for an hour so warm checks don't wait ~80 ms for it. */
export async function installedRust(cache: MetadataCache | undefined, now: Date): Promise<string | undefined> {
  const hit = cache?.get<string>(RUSTC_KEY);
  const age = hit ? now.getTime() - hit.storedAt.getTime() : Number.NaN;
  if (hit && typeof hit.value === 'string' && age >= 0 && age < RUSTC_TTL_MS) return hit.value;
  const version = await rustcVersion();
  if (version) cache?.set(RUSTC_KEY, version, now);
  return version;
}

/**
 * "1.99.1" from the rustc on PATH, or undefined. Asynchronous so it overlaps the registry requests.
 * Started from the home folder, never the project's: rustup follows a rust-toolchain.toml there,
 * which can name a toolchain by absolute path, and on Windows a bare name is looked up in the
 * current folder before PATH. (The answer is cached for every project anyway.)
 */
export function rustcVersion(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('rustc', ['--version'], { cwd: os.homedir(), timeout: 5_000, windowsHide: true }, (error, stdout) => {
      const m = /^rustc (\d+\.\d+\.\d+)/.exec(String(stdout ?? ''));
      resolve(error || !m ? undefined : m[1]);
    });
  });
}
