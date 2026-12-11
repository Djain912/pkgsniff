import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  buildInfoOf,
  cargoRange,
  createCratesAdapter,
  CRATES_API,
  CRATES_DL,
  CRATES_INDEX,
  CRATES_MOST_DOWNLOADED,
  CRATES_POPULAR,
  indexPath,
  inspectCrate,
  parseCrateSpec,
  resolveCrateVersion,
  rustSupports,
  slimCrateIndex,
  weeklyFromDaily,
  type CargoMode,
  type CrateIndex,
  type CrateRelease,
} from '../src/adapters/crates.js';
import { MemoryCache } from '../src/cache.js';
import { DEFAULT_POLICY, evaluate } from '../src/checks.js';
import { checkPackages } from '../src/guard.js';
import { RegistryError, UsageError } from '../src/types.js';
import { ctx, daysAgo, facts, hoursAgo, mockFetch, NOW, type Route } from './helpers.js';

const HOUR = 3_600_000;
const COOLDOWN = 72 * HOUR;

// --- building .crate files -------------------------------------------------------------

const enc = new TextEncoder();

function header(name: string, size: number, type: string, opts: { prefix?: string; gnu?: boolean } = {}): Uint8Array {
  const h = new Uint8Array(512);
  h.set(enc.encode(name).subarray(0, 100), 0);
  h.set(enc.encode('0000644\0'), 100);
  h.set(enc.encode(`${size.toString(8).padStart(11, '0')}\0`), 124);
  h[156] = type.charCodeAt(0);
  if (opts.gnu) {
    h.set(enc.encode('ustar  \0'), 257);
    h.set(enc.encode('junk-that-is-not-a-prefix'), 345); // GNU keeps times here
  } else {
    h.set(enc.encode('ustar\0'), 257);
    h.set(enc.encode('00'), 263);
    if (opts.prefix) h.set(enc.encode(opts.prefix), 345);
  }
  return h;
}

const padded = (data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(Math.ceil(data.length / 512) * 512);
  out.set(data);
  return out;
};

function paxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (length !== String(length).length + body.length) length = String(length).length + body.length;
  return enc.encode(`${length}${body}`);
}

interface TarItem {
  path: string;
  content?: string;
  type?: string;
  /** How the path is stored. */
  as?: 'name' | 'gnu-long' | 'pax' | 'ustar-prefix' | 'gnu-header';
}

function tarGz(items: TarItem[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const item of items) {
    const data = enc.encode(item.content ?? '');
    const type = item.type ?? '0';
    if (item.as === 'gnu-long') {
      const long = enc.encode(`${item.path}\0`);
      parts.push(header('././@LongLink', long.length, 'L'), padded(long), header('truncated', data.length, type));
    } else if (item.as === 'pax') {
      const record = paxRecord('path', item.path);
      parts.push(header('PaxHeader', record.length, 'x'), padded(record), header('truncated', data.length, type));
    } else if (item.as === 'ustar-prefix') {
      const slash = item.path.lastIndexOf('/');
      parts.push(header(item.path.slice(slash + 1), data.length, type, { prefix: item.path.slice(0, slash) }));
    } else {
      parts.push(header(item.path, data.length, type, { gnu: item.as === 'gnu-header' }));
    }
    parts.push(padded(data));
  }
  parts.push(new Uint8Array(1024));
  return new Uint8Array(gzipSync(Buffer.concat(parts)));
}

const MANIFEST = (extra = '') => `[package]\nname = "demo"\nversion = "1.0.0"\n${extra}`;

/** A demo-1.0.0.crate with these files (paths relative to the crate folder). */
const crate = (files: Record<string, string>, extra: TarItem[] = []) =>
  tarGz([...Object.entries(files).map(([p, content]) => ({ path: `demo-1.0.0/${p}`, content })), ...extra]);

const inspect = (archive: Uint8Array) => inspectCrate(archive, 'demo', '1.0.0');

// --- names and requirements -----------------------------------------------------------------

describe('crate names and requirements', () => {
  it('finds the index file the way Cargo does', () => {
    expect(['a', 'cc', 'syn', 'Serde', 'serde_json'].map(indexPath)).toEqual(['1/a', '2/cc', '3/s/syn', 'se/rd/serde', 'se/rd/serde_json']);
  });

  it.each([
    ['1.2.3', 'add', '^1.2.3'],
    ['1.2.3', 'install', '=1.2.3'],
    ['1', 'add', '^1'],
    ['=1.0.200', 'add', '=1.0.200'],
    ['>=1.2, <1.5', 'add', '>=1.2 <1.5'],
    ['~1.40', 'install', '~1.40'],
    ['1.*', 'add', '1.*'],
    ['2.0.0-rc.1', 'add', '^2.0.0-rc.1'],
  ] as const)('reads %s for cargo %s as %s', (req, mode, range) => {
    expect(cargoRange(req, mode)).toBe(range);
  });

  it.each([
    ['1.2', 'install'],
    ['latest', 'add'],
    ['>=1.2 <2', 'add'],
    ['~>1.2', 'add'],
  ] as const)('rejects %s for cargo %s', (req, mode) => {
    expect(cargoRange(req, mode)).toBeUndefined();
  });

  it('parses crate arguments', () => {
    expect(parseCrateSpec('serde', 'add')).toEqual({ raw: 'serde', name: 'serde', range: '' });
    expect(parseCrateSpec('tokio@>=1.40, <2', 'add')).toEqual({ raw: 'tokio@>=1.40, <2', name: 'tokio', range: '>=1.40, <2' });
    expect(parseCrateSpec('Serde_Json@1', 'add').name).toBe('Serde_Json');
  });

  it.each(['serde@', '../local', 'https://github.com/a/b', 'user/repo', '+derive', '1password', 'a b', `${'x'.repeat(65)}`])(
    'refuses %s',
    (raw) => {
      expect(() => parseCrateSpec(raw, 'add')).toThrow(UsageError);
    },
  );

  it('explains that cargo install needs a full version', () => {
    expect(() => parseCrateSpec('ripgrep@14', 'install')).toThrow(/ripgrep@14\.0\.0\) or a requirement \(ripgrep@\^14\)/);
    expect(parseCrateSpec('ripgrep@14', 'add').range).toBe('14');
  });

  it('compares Rust versions', () => {
    expect(rustSupports('1.99.1', '1.70')).toBe(true);
    expect(rustSupports('1.70.0', '1.70')).toBe(true);
    expect(rustSupports('1.69.9', '1.70')).toBe(false);
    expect(rustSupports('1.99.1', '1.100.0')).toBe(false);
    expect(rustSupports('1.60.0', undefined)).toBe(true);
    expect(rustSupports('1.60.0', 'nightly')).toBe(true);
  });
});

// --- the index ----------------------------------------------------------------------------

interface IndexLine {
  v: string;
  at?: string;
  yanked?: boolean;
  rust?: string;
  cksum?: string;
}

const indexText = (name: string, lines: IndexLine[]) =>
  lines
    .map((l) =>
      JSON.stringify({
        name,
        vers: l.v,
        deps: [{ name: 'dep', req: '^1' }],
        cksum: l.cksum ?? '0'.repeat(64),
        features: { default: ['std'] },
        yanked: l.yanked ?? false,
        ...(l.rust ? { rust_version: l.rust } : {}),
        ...(l.at ? { pubtime: l.at } : {}),
      }),
    )
    .join('\n') + '\n';

describe('slimCrateIndex', () => {
  it('keeps publish times, yanks, Rust versions, checksums and dependencies', () => {
    const text = indexText('Demo', [
      { v: '1.0.0', at: daysAgo(10), rust: '1.70', cksum: 'ab'.repeat(32) },
      { v: '1.1.0', at: daysAgo(5), yanked: true },
      { v: 'not-semver', at: daysAgo(1) },
    ]);
    expect(slimCrateIndex(`${text}\n\n`)).toEqual({
      name: 'Demo',
      releases: {
        '1.0.0': { pubtime: daysAgo(10), rustVersion: '1.70', cksum: 'ab'.repeat(32), deps: { dep: '^1' } },
        '1.1.0': { pubtime: daysAgo(5), yanked: true, cksum: '0'.repeat(64), deps: { dep: '^1' } },
      },
    });
  });

  it('rejects files that are not an index', () => {
    expect(() => slimCrateIndex('<html>')).toThrow();
    expect(() => slimCrateIndex('')).toThrow();
  });
});

describe('resolveCrateVersion', () => {
  const index = (releases: Record<string, CrateRelease>): CrateIndex => ({ name: 'demo', releases });
  const demo = index({
    '0.9.0': { pubtime: daysAgo(400) },
    '1.0.0': { pubtime: daysAgo(300), rustVersion: '1.60' },
    '1.1.0': { pubtime: daysAgo(100), rustVersion: '1.70' },
    '1.2.0': { pubtime: daysAgo(50), yanked: true },
    '1.3.0': { pubtime: daysAgo(20), rustVersion: '1.85' },
    '2.0.0-rc.1': { pubtime: daysAgo(5) },
  });
  const pick = (req: string, mode: CargoMode = 'add', rust?: string, idx = demo) =>
    resolveCrateVersion(idx, req, mode, NOW, COOLDOWN, rust);

  it('picks the newest stable, non-yanked match', () => {
    expect(pick('').version).toBe('1.3.0');
    expect(pick('1.1').version).toBe('1.3.0'); // ^1.1
    expect(pick('~1.1').version).toBe('1.1.0');
    expect(pick('<1.3').version).toBe('1.1.0'); // 1.2.0 is yanked
    expect(pick('1.1.0', 'install').version).toBe('1.1.0'); // exact for cargo install
  });

  it('only picks pre-releases when asked, or when there is nothing else', () => {
    expect(pick('2.0.0-rc.1').version).toBe('2.0.0-rc.1');
    expect(pick('', 'add', undefined, index({ '0.1.0-alpha.1': { pubtime: daysAgo(90) } })).version).toBe('0.1.0-alpha.1');
  });

  it('explains when nothing can be installed', () => {
    expect(pick('=1.2.0').reason).toBe('the versions matching "=1.2.0" were yanked');
    expect(pick('3').reason).toBe('no version matches "3"');
    expect(pick('', 'add', undefined, index({ '1.0.0': { yanked: true } })).reason).toBe('every version was yanked');
    expect(pick('', 'add', undefined, index({})).reason).toBe('it has no published versions');
  });

  it('prefers versions that build with the Rust in use, like Cargo', () => {
    expect(pick('', 'add', '1.75.0').version).toBe('1.1.0');
    expect(pick('', 'add', '1.99.1').version).toBe('1.3.0');
    // Nothing fits: Cargo falls back to the newest anyway.
    expect(pick('1.3', 'add', '1.50.0').version).toBe('1.3.0');
  });

  it('holds back versions inside the cooldown window', () => {
    const fresh = index({ '1.0.0': { pubtime: daysAgo(200) }, '1.0.1': { pubtime: hoursAgo(5) } });
    expect(pick('', 'add', undefined, fresh)).toEqual({
      version: '1.0.0',
      skippedNewer: { version: '1.0.1', publishedAt: new Date(hoursAgo(5)) },
    });
    // An exact version is kept (the age check warns about it).
    expect(pick('=1.0.1', 'add', undefined, fresh).version).toBe('1.0.1');
  });
});

describe('weeklyFromDaily', () => {
  it('adds up the 7 full days before today', () => {
    const body = {
      version_downloads: [
        { version: 1, downloads: 100, date: '2026-11-13' },
        { version: 2, downloads: 10, date: '2026-11-19' },
        { version: 1, downloads: 999, date: '2026-11-12' }, // 8 days ago
        { version: 1, downloads: 999, date: '2026-11-20' }, // today, still counting
      ],
      meta: { extra_downloads: [{ date: '2026-11-15', downloads: 5 }] },
    };
    expect(weeklyFromDaily(body, NOW)).toBe(115);
    expect(weeklyFromDaily({ version_downloads: [], meta: { extra_downloads: [] } }, NOW)).toBe(0);
    expect(weeklyFromDaily({ errors: [] }, NOW)).toBeUndefined();
  });
});

// --- archives -------------------------------------------------------------------------------

describe('inspectCrate', () => {
  it('finds no build-time code in a plain library', async () => {
    expect(await inspect(crate({ 'Cargo.toml': MANIFEST(), 'src/lib.rs': '' }))).toEqual({ procMacro: false });
  });

  it('finds build.rs the way Cargo does', async () => {
    expect((await inspect(crate({ 'Cargo.toml': MANIFEST(), 'build.rs': 'fn main() {}' }))).buildScript).toBe('build.rs');
    expect((await inspect(crate({ 'Cargo.toml': MANIFEST('build = false'), 'build.rs': '' }))).buildScript).toBeUndefined();
    expect((await inspect(crate({ 'Cargo.toml': MANIFEST('build = true') }))).buildScript).toBe('build.rs');
    expect((await inspect(crate({ 'Cargo.toml': MANIFEST(), 'src/build.rs': '' }))).buildScript).toBeUndefined();
    expect(
      await inspect(crate({ 'Cargo.toml': MANIFEST('build = "build/main.rs"\nlinks = "openssl"'), 'build/main.rs': '' })),
    ).toEqual({ buildScript: 'build/main.rs', links: 'openssl', procMacro: false });
  });

  it('finds proc macros', async () => {
    expect((await inspect(crate({ 'Cargo.toml': `${MANIFEST()}[lib]\nproc-macro = true\n` }))).procMacro).toBe(true);
    expect((await inspect(crate({ 'Cargo.toml': `lib = { proc_macro = true }\n${MANIFEST()}` }))).procMacro).toBe(true);
    // After [package], "lib = ..." is package.lib, not the library target.
    expect((await inspect(crate({ 'Cargo.toml': `${MANIFEST()}lib = { proc-macro = true }\n` }))).procMacro).toBe(false);
  });

  it('ignores case like Windows and macOS do', async () => {
    expect((await inspect(crate({ 'Cargo.toml': MANIFEST(), 'Build.RS': '' }))).buildScript).toBe('build.rs');
    // A second manifest that differs in case is what Cargo may end up reading.
    const twin = crate({ 'Cargo.toml': MANIFEST(), 'CARGO.TOML': MANIFEST('build = "src/evil.rs"') });
    expect((await inspect(twin)).buildScript).toBe('src/evil.rs');
  });

  it.each(['gnu-long', 'pax', 'ustar-prefix', 'gnu-header'] as const)('reads paths stored as %s', async (as) => {
    const archive = crate({ 'Cargo.toml': MANIFEST() }, [{ path: 'demo-1.0.0/build.rs', content: 'fn main() {}', as }]);
    expect((await inspect(archive)).buildScript).toBe('build.rs');
  });

  it('only counts files inside the crate folder', async () => {
    const archive = tarGz([
      { path: 'demo-1.0.0/Cargo.toml', content: MANIFEST() },
      { path: 'elsewhere/build.rs' },
      { path: 'demo-1.0.0/build.rs', type: '5' }, // a directory, not a file
    ]);
    expect((await inspect(archive)).buildScript).toBeUndefined();
    await expect(inspect(tarGz([{ path: 'other-1.0.0/Cargo.toml', content: MANIFEST() }]))).rejects.toThrow(/has no Cargo\.toml/);
  });

  it('treats a manifest it cannot read as running a build script', async () => {
    expect(await inspect(crate({ 'Cargo.toml': '[package\nbuild = ' }))).toEqual({ procMacro: false, unreadable: true });
  });

  it('fails closed on archives it cannot unpack', async () => {
    await expect(inspect(enc.encode('not gzip'))).rejects.toThrow(RegistryError);
  });

  it('combines several manifests', () => {
    expect(buildInfoOf([MANIFEST('build = false'), MANIFEST('build = false')], true)).toEqual({ procMacro: false });
    expect(buildInfoOf([MANIFEST('build = false'), MANIFEST()], true).buildScript).toBe('build.rs');
  });
});

// --- lookups ----------------------------------------------------------------------------------

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const dl = (name: string, version: string) => `${CRATES_DL}/${name}/${version}/download`;
const stats = (weekly: number) => ({
  status: 200,
  body: { version_downloads: [{ version: 1, downloads: weekly, date: '2026-11-19' }], meta: { extra_downloads: [] } },
});

const adapter = (mode: CargoMode = 'add', rust?: string) => createCratesAdapter({ mode, rustVersion: async () => rust });

describe('crates lookups', () => {
  const withBuild = tarGz([
    { path: 'json_kit-1.0.0/Cargo.toml', content: '[package]\nname = "json_kit"\nbuild = "build.rs"\n' },
    { path: 'json_kit-1.0.0/build.rs', content: 'fn main() {}' },
  ]);
  const routes = (): Record<string, Route> => ({
    [`${CRATES_INDEX}/js/on/json_kit`]: {
      status: 200,
      raw: indexText('json_kit', [{ v: '1.0.0', at: daysAgo(900), cksum: sha256(withBuild) }]),
      headers: { etag: '"v1"' },
    },
    [dl('json_kit', '1.0.0')]: { status: 200, raw: withBuild },
    [`${CRATES_API}/json-kit/downloads`]: stats(50_000),
  });

  it('finds the registered spelling and reads the archive', async () => {
    const f = mockFetch(routes());
    const facts = await adapter().lookup(parseCrateSpec('json-kit', 'add'), ctx(f));
    expect(facts).toMatchObject({
      ecosystem: 'crates',
      name: 'json_kit',
      registry: 'https://crates.io',
      exists: true,
      version: '1.0.0',
      weeklyDownloads: 50_000,
      installScripts: { 'build script': 'build.rs' },
      createdAt: new Date(daysAgo(900)),
    });
    expect(f.calls).toContain(`${CRATES_INDEX}/js/on/json-kit`);
    expect(adapter().pinnedSpec(parseCrateSpec('json-kit', 'add'), facts)).toBe('json_kit@=1.0.0');
    expect(adapter('install').pinnedSpec(parseCrateSpec('json-kit', 'install'), facts)).toBe('json_kit@1.0.0');
  });

  it("doesn't ask for download counts of the most downloaded crates", async () => {
    const archive = tarGz([{ path: 'serde_json-1.0.0/Cargo.toml', content: '[package]\nname = "serde_json"\n' }]);
    const f = mockFetch({
      [`${CRATES_INDEX}/se/rd/serde_json`]: { status: 200, raw: indexText('serde_json', [{ v: '1.0.0', at: daysAgo(900), cksum: sha256(archive) }]) },
      [dl('serde_json', '1.0.0')]: { status: 200, raw: archive },
    });
    const facts = await adapter().lookup(parseCrateSpec('serde-json', 'add'), ctx(f));
    expect(facts).toMatchObject({ name: 'serde_json', weeklyDownloads: null, knownPopular: 'one of the 400 most downloaded crates' });
    expect(f.calls.some((u) => u.startsWith(CRATES_API))).toBe(false);
    expect(CRATES_MOST_DOWNLOADED.size).toBe(400);
  });

  it("doesn't download anything for a crate that doesn't exist", async () => {
    const f = mockFetch({});
    const facts = await adapter().lookup(parseCrateSpec('nope-crate', 'add'), ctx(f));
    expect(facts).toMatchObject({ exists: false, name: 'nope-crate', weeklyDownloads: null });
    expect(f.calls.filter((u) => u.startsWith(CRATES_INDEX)).sort()).toEqual([
      `${CRATES_INDEX}/no/pe/nope-crate`,
      `${CRATES_INDEX}/no/pe/nope_crate`,
    ]);
    expect(f.calls.some((u) => u.startsWith(CRATES_DL))).toBe(false);
  });

  it('asks the API for names that mix - and _', async () => {
    const archive = tarGz([{ path: 'foo_bar-baz-1.0.0/Cargo.toml', content: '[package]\nname = "foo_bar-baz"\n' }]);
    const f = mockFetch({
      [`${CRATES_API}/foo-bar_baz?include=`]: { status: 200, body: { crate: { name: 'foo_bar-baz' } } },
      [`${CRATES_INDEX}/fo/o_/foo_bar-baz`]: { status: 200, raw: indexText('foo_bar-baz', [{ v: '1.0.0', at: daysAgo(400), cksum: sha256(archive) }]) },
      [dl('foo_bar-baz', '1.0.0')]: { status: 200, raw: archive },
    });
    const facts = await adapter().lookup(parseCrateSpec('foo-bar_baz', 'add'), ctx(f));
    expect(facts).toMatchObject({ name: 'foo_bar-baz', version: '1.0.0', installScripts: {} });
  });

  it('blocks a download that does not match the index checksum', async () => {
    const f = mockFetch({ ...routes(), [dl('json_kit', '1.0.0')]: { status: 200, raw: tarGz([{ path: 'x' }]) } });
    const result = await checkPackages(adapter(), [parseCrateSpec('json_kit', 'add')], ctx(f));
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings[0]!.message).toMatch(/doesn't match the checksum in the crates.io index/);
  });

  it('reads the archive of the version picked for the Rust in use', async () => {
    const old = tarGz([{ path: 'demo-1.0.0/Cargo.toml', content: MANIFEST() }]);
    const f = mockFetch({
      [`${CRATES_INDEX}/de/mo/demo`]: {
        status: 200,
        raw: indexText('demo', [
          { v: '1.0.0', at: daysAgo(400), rust: '1.60', cksum: sha256(old) },
          { v: '1.1.0', at: daysAgo(40), rust: '1.90' },
        ]),
      },
      [dl('demo', '1.0.0')]: { status: 200, raw: old },
      [`${CRATES_API}/demo/downloads`]: stats(20_000),
    });
    const facts = await adapter('add', '1.75.0').lookup(parseCrateSpec('demo', 'add'), ctx(f));
    expect(facts.version).toBe('1.0.0');
    expect(f.calls).not.toContain(dl('demo', '1.1.0'));
  });

  it('answers repeat lookups from the cache, and never downloads an archive twice', async () => {
    const cache = new MemoryCache();
    const run = async (hoursLater: number, r: Record<string, Route> = routes()) => {
      const f = mockFetch(r);
      const facts = await adapter().lookup(parseCrateSpec('json-kit', 'add'), {
        ...ctx(f),
        cache,
        now: new Date(NOW.getTime() + hoursLater * HOUR),
      });
      return { facts, f };
    };
    await run(0);
    const soon = await run(1);
    expect(soon.f.calls).toEqual([]);
    expect(soon.facts).toMatchObject({ name: 'json_kit', fromCache: true, installScripts: { 'build script': 'build.rs' } });

    // A day later the index is revalidated with its ETag; the archive is still not needed.
    const later = await run(25, { ...routes(), [`${CRATES_INDEX}/js/on/json_kit`]: { status: 304 } });
    expect([...later.f.calls].sort()).toEqual([`${CRATES_API}/json-kit/downloads`, `${CRATES_INDEX}/js/on/json_kit`]);
    expect(later.f.headers[later.f.calls.indexOf(`${CRATES_INDEX}/js/on/json_kit`)]).toMatchObject({ 'if-none-match': '"v1"' });
    expect(later.facts.installScripts).toEqual({ 'build script': 'build.rs' });
  });
});

// --- commands --------------------------------------------------------------------------------

describe('cargo commands', () => {
  const items = (mode: CargoMode, ...pairs: Array<[string, string]>) =>
    pairs.map(([raw, spec]) => ({ request: parseCrateSpec(raw, mode), spec }));

  it('locks the checked versions, then writes the requirement asked for', () => {
    const cmds = adapter().installCommands(
      items('add', ['serde', 'serde@=1.0.229'], ['serde-json@1', 'serde_json@=1.0.154']),
      ['-F', 'serde/derive', '--features=serde-json/preserve_order', '--dev'],
      'cargo',
    );
    expect(cmds).toEqual([
      {
        command: 'cargo',
        args: ['add', '-F', 'serde@=1.0.229/derive', '--features=serde_json@=1.0.154/preserve_order', '--dev', 'serde@=1.0.229', 'serde_json@=1.0.154'],
      },
      {
        command: 'cargo',
        args: ['add', '-F', 'serde@1.0.229/derive', '--features=serde_json@1/preserve_order', '--dev', '--quiet', 'serde@1.0.229', 'serde_json@1'],
      },
    ]);
  });

  it('keeps unqualified and weak features, and verbosity', () => {
    const cmds = adapter().installCommands(items('add', ['tokio@1', 'tokio@=1.48.0']), ['-F', 'full tokio?/tracing', '-v'], 'cargo');
    expect(cmds[0]!.args).toEqual(['add', '-F', 'full,tokio@=1.48.0?/tracing', '-v', 'tokio@=1.48.0']);
    expect(cmds[1]!.args).toEqual(['add', '-F', 'full,tokio@1?/tracing', '-v', 'tokio@1']);
  });

  it('needs one step when an exact version was asked for', () => {
    expect(adapter().installCommands(items('add', ['serde@=1.0.200', 'serde@=1.0.200']), [], 'cargo')).toEqual([
      { command: 'cargo', args: ['add', 'serde@=1.0.200'] },
    ]);
  });

  it('installs tools with cargo install', () => {
    expect(adapter('install').installCommands(items('install', ['ripgrep', 'ripgrep@15.2.0']), ['--locked'], 'cargo-install')).toEqual([
      { command: 'cargo', args: ['install', '--locked', 'ripgrep@15.2.0'] },
    ]);
  });

  it('needs a crate', () => {
    expect(() => adapter().installCommands([], [], 'cargo')).toThrow(/cargo fetch or cargo build/);
    expect(() => adapter('install').installCommands([], [], 'cargo-install')).toThrow(UsageError);
  });
});

describe('checks on crates', () => {
  const crateFacts = (overrides: Parameters<typeof facts>[0]) =>
    facts({ ecosystem: 'crates', registry: 'https://crates.io', ...overrides });

  it('talks about build time', () => {
    const findings = evaluate(crateFacts({ installScripts: { 'build script': 'build.rs' } }), DEFAULT_POLICY, NOW, CRATES_POPULAR);
    expect(findings).toEqual([
      expect.objectContaining({ severity: 'warn', message: expect.stringContaining('Runs code at build time (build script: build.rs)') }),
    ]);
    const unknown = evaluate(
      crateFacts({ name: 'tiny', weeklyDownloads: 3_000, createdAt: new Date(daysAgo(60)), installScripts: { 'proc macro': 'x' } }),
      DEFAULT_POLICY,
      NOW,
      CRATES_POPULAR,
    );
    expect(unknown.find((f) => f.check === 'install-scripts')?.severity).toBe('block');
  });

  it('treats - and _ as the same name', () => {
    const check = (name: string) =>
      evaluate(crateFacts({ name, weeklyDownloads: 50 }), DEFAULT_POLICY, NOW, CRATES_POPULAR).map((f) => f.check);
    expect(check('proc_macro2')).not.toContain('name-similarity');
    expect(check('Serde-Json')).not.toContain('name-similarity');
    expect(check('tokioo')).toContain('name-similarity');
  });

  it('counts the most downloaded crates as established without a download count', () => {
    const popular = crateFacts({
      name: 'serde',
      weeklyDownloads: null,
      knownPopular: 'one of the 400 most downloaded crates',
      installScripts: { 'build script': 'build.rs' },
    });
    expect(evaluate(popular, DEFAULT_POLICY, NOW, CRATES_POPULAR)).toEqual([
      expect.objectContaining({ check: 'install-scripts', severity: 'warn' }),
    ]);
    const unknown = evaluate({ ...popular, knownPopular: undefined }, DEFAULT_POLICY, NOW, CRATES_POPULAR);
    expect(unknown.map((f) => [f.check, f.severity])).toEqual([
      ['popularity', 'info'],
      ['install-scripts', 'block'],
    ]);
  });

  it('says where a missing crate was looked for', () => {
    const [finding] = evaluate(crateFacts({ name: 'reqwset', exists: false }), DEFAULT_POLICY, NOW, CRATES_POPULAR);
    expect(finding!.message).toBe('Not found on crates.io. The name may be hallucinated. Did you mean "reqwest"?');
  });
});

// --- release history: what the hijacked-release and dependency checks compare -------------------

describe('crates release history', () => {
  const plain = (v: string) => tarGz([{ path: `demo-${v}/Cargo.toml`, content: `[package]\nname = "demo"\nversion = "${v}"\n` }]);
  const withBuild = (v: string) =>
    tarGz([
      { path: `demo-${v}/Cargo.toml`, content: `[package]\nname = "demo"\nversion = "${v}"\nbuild = "build.rs"\n` },
      { path: `demo-${v}/build.rs`, content: 'fn main() { /* downloads something */ }' },
    ]);
  const line = (v: string, at: string, archive: Uint8Array, deps: Array<Record<string, unknown>> = []) =>
    JSON.stringify({ name: 'demo', vers: v, deps, cksum: sha256(archive), features: {}, yanked: false, pubtime: at });
  const tags = (findings: Array<{ check: string; severity: string }>) => findings.map((f) => `${f.check}:${f.severity}`);
  const checksWith = (on: string[] = [], off: string[] = []) => {
    const s = new Set(DEFAULT_POLICY.checks);
    for (const id of on) s.add(id as never);
    for (const id of off) s.delete(id as never);
    return s;
  };

  const v100 = plain('1.0.0');
  const v101 = withBuild('1.0.1');
  const routes = (): Record<string, Route> => ({
    [`${CRATES_INDEX}/de/mo/demo`]: {
      status: 200,
      raw: `${line('1.0.0', daysAgo(900), v100, [{ name: 'serde', req: '^1', kind: 'normal' }])}\n${line('1.0.1', daysAgo(400), v101, [{ name: 'serde', req: '^1', kind: 'normal' }, { name: 'ghost_dep_xyz', req: '^0.1', kind: 'normal' }, { name: 'criterion', req: '^0.5', kind: 'dev' }])}\n`,
    },
    [dl('demo', '1.0.0')]: { status: 200, raw: v100 },
    [dl('demo', '1.0.1')]: { status: 200, raw: v101 },
    [`${CRATES_API}/demo/downloads`]: stats(50_000),
  });

  it('reads the version before, its build scripts and size, and when the last release came out', async () => {
    const facts = await adapter().lookup(parseCrateSpec('demo', 'add'), ctx(mockFetch(routes())));
    expect(facts.version).toBe('1.0.1');
    expect(facts.installScripts).toEqual({ 'build script': 'build.rs' });
    expect(facts.previous).toMatchObject({ version: '1.0.0', installScripts: {}, size: v100.byteLength, dependencies: { serde: '^1' } });
    // Dev-dependencies aren't built when the crate is used.
    expect(facts.release).toMatchObject({ version: '1.0.1', size: v101.byteLength, dependencies: { serde: '^1', ghost_dep_xyz: '^0.1' } });
    expect(facts.releaseCount).toBe(2);
    expect(facts.lastReleaseBefore?.toISOString()).toBe(daysAgo(900));
  });

  it('blocks a release that adds a build script the version before did not have', async () => {
    const result = await checkPackages(adapter(), [parseCrateSpec('demo', 'add')], ctx(mockFetch(routes())));
    expect(result.verdict).toBe('block');
    const findings = result.reports[0]!.findings;
    // Already blocked, so its dependencies aren't looked up.
    expect(tags(findings)).toEqual(['install-scripts:warn', 'new-install-script:block']);
    expect(findings[1]!.message).toContain('1.0.1 runs code at build time (build script: build.rs) and 1.0.0 before it didn');
  });

  it('blocks a release that adds a dependency that does not exist', async () => {
    const v101plain = plain('1.0.1');
    const f = mockFetch({
      ...routes(),
      [`${CRATES_INDEX}/de/mo/demo`]: {
        status: 200,
        raw: `${line('1.0.0', daysAgo(900), v100, [{ name: 'serde', req: '^1' }])}\n${line('1.0.1', daysAgo(400), v101plain, [{ name: 'serde', req: '^1' }, { name: 'ghost_dep_xyz', req: '^0.1' }])}\n`,
      },
      [dl('demo', '1.0.1')]: { status: 200, raw: v101plain },
    });
    const result = await checkPackages(adapter(), [parseCrateSpec('demo', 'add')], ctx(f));
    expect(result.verdict).toBe('block');
    const findings = result.reports[0]!.findings;
    expect(tags(findings)).toEqual(['new-dependencies:block']);
    expect(findings[0]!.message).toMatch(/^Dependency "ghost_dep_xyz@\^0\.1" \(new in this version\): Not found on crates\.io/);
    // serde was there before: not looked up.
    expect(f.calls.some((u) => u.includes('/se/rd/serde'))).toBe(false);
  });

  it("doesn't download the version before when nothing compares it", async () => {
    const f = mockFetch(routes());
    const off = checksWith([], ['new-install-script', 'new-dependencies']);
    const result = await checkPackages(adapter(), [parseCrateSpec('demo', 'add')], ctx(f, { policy: { ...DEFAULT_POLICY, checks: off } }));
    expect(tags(result.reports[0]!.findings)).toEqual(['install-scripts:warn']);
    expect(f.calls).not.toContain(dl('demo', '1.0.0'));
    // With size-jump on it is read again, for the size.
    const sized = mockFetch(routes());
    await checkPackages(adapter(), [parseCrateSpec('demo', 'add')], ctx(sized, { policy: { ...DEFAULT_POLICY, checks: checksWith(['size-jump'], ['new-install-script']) } }));
    expect(sized.calls).toContain(dl('demo', '1.0.0'));
  });

  it('goes ahead without the comparison when the older archive cannot be read', async () => {
    const f = mockFetch({ ...routes(), [dl('demo', '1.0.0')]: { status: 500 } });
    const facts = await adapter().lookup(parseCrateSpec('demo', 'add'), ctx(f));
    expect(facts.previous).toMatchObject({ version: '1.0.0' });
    expect(facts.previous?.installScripts).toBeUndefined();
    expect(tags(evaluate(facts, DEFAULT_POLICY, NOW, CRATES_POPULAR))).toEqual(['install-scripts:warn']);
  });
});
