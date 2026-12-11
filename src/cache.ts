import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface CacheHit<T> {
  value: T;
  storedAt: Date;
}

/** Best-effort key/value store for registry answers. Failures never break a check. */
export interface MetadataCache {
  get<T>(key: string): CacheHit<T> | undefined;
  set<T>(key: string, value: T, storedAt: Date): void;
}

/** Bump when the stored shape changes: old entries are then simply never read. */
const FORMAT = 'v2';
const ENTRY_FILE = /^[0-9a-f]{40}\.json(?:\.\d+\.tmp)?$/;

/** Platform cache folder: %LOCALAPPDATA%, ~/Library/Caches or $XDG_CACHE_HOME. PKGSNIFF_CACHE_DIR overrides. */
export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.PKGSNIFF_CACHE_DIR) return path.resolve(env.PKGSNIFF_CACHE_DIR);
  const home = homedir();
  const base =
    platform === 'win32'
      ? (env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'))
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Caches')
        : (env.XDG_CACHE_HOME ?? path.join(home, '.cache'));
  return path.join(base, 'pkgsniff');
}

interface StoredEntry {
  key: string;
  storedAt: string;
  value: unknown;
}

/** One JSON file per entry, named by a hash of the key, written atomically. */
export class FileCache implements MetadataCache {
  readonly dir: string;

  constructor(root: string) {
    this.dir = path.join(root, FORMAT);
  }

  private fileFor(key: string): string {
    return path.join(this.dir, `${createHash('sha256').update(key).digest('hex').slice(0, 40)}.json`);
  }

  get<T>(key: string): CacheHit<T> | undefined {
    try {
      const entry = JSON.parse(readFileSync(this.fileFor(key), 'utf8')) as StoredEntry;
      const storedAt = new Date(entry.storedAt);
      if (entry.key !== key || Number.isNaN(storedAt.getTime())) return undefined;
      return { value: entry.value as T, storedAt };
    } catch {
      return undefined; // missing or unreadable: a miss
    }
  }

  set<T>(key: string, value: T, storedAt: Date): void {
    const file = this.fileFor(key);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(this.dir, { recursive: true });
      const entry: StoredEntry = { key, storedAt: storedAt.toISOString(), value };
      writeFileSync(tmp, JSON.stringify(entry));
      renameSync(tmp, file); // readers never see a half-written file
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        // nothing to clean up
      }
    }
  }

  /** Deletes the entries this cache wrote (and nothing else in the folder). Returns how many. */
  clear(): number {
    let removed = 0;
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return 0;
    }
    for (const name of names) {
      if (!ENTRY_FILE.test(name)) continue;
      try {
        unlinkSync(path.join(this.dir, name));
        removed++;
      } catch {
        // in use or already gone
      }
    }
    return removed;
  }
}

/** In-memory cache, for tests. */
export class MemoryCache implements MetadataCache {
  readonly entries = new Map<string, { value: unknown; storedAt: Date }>();

  get<T>(key: string): CacheHit<T> | undefined {
    const hit = this.entries.get(key);
    return hit ? { value: structuredClone(hit.value) as T, storedAt: hit.storedAt } : undefined;
  }

  set<T>(key: string, value: T, storedAt: Date): void {
    this.entries.set(key, { value: structuredClone(value), storedAt });
  }
}
