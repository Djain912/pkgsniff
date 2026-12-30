// Regenerates the "extended" popular-name lists that the lookalike (typosquat) check uses
// with stricter matching:
//
//   src/data/npm-extended.ts     up to 10,000 names from the npm-high-impact package (MIT, wooorm)
//   src/data/pypi-extended.ts    the 5,000 most downloaded PyPI projects (hugovk/top-pypi-packages)
//   src/data/crates-extended.ts  the 3,000 most downloaded crates (crates.io API)
//   src/data/rubygems-extended.ts the 3,000 most downloaded gems (ecosyste.ms; rubygems.org has no JSON ranking)
//
// Run from anywhere with Node >= 20.3 (uses the global fetch, no dependencies):
//
//   node scripts/update-popular-lists.mjs            (all of them)
//   node scripts/update-popular-lists.mjs rubygems   (only the lists named)
//
// Everything is fetched into memory first; the three files are only written once all
// sources have been read, so a network failure never leaves a half-updated set. The script
// prints the counts and file sizes. Review the diff before committing.

import { gunzipSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const NPM_LIMIT = 10_000;
const PYPI_LIMIT = 5_000;
const CRATES_LIMIT = 3_000;
const RUBYGEMS_LIMIT = 3_000;

// crates.io asks API clients for a descriptive User-Agent and at most one request a second.
const USER_AGENT = 'pkgsniff popular-list generator (https://github.com/Djain912/pkgsniff)';
const CRATES_DELAY_MS = 1_100;

const OUT_DIR = new URL('../src/data/', import.meta.url);
const TODAY = new Date().toISOString().slice(0, 10);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** GET a URL with a few retries on network errors, 429 and 5xx. */
async function get(url) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    } catch (err) {
      if (attempt >= 3) throw new Error(`GET ${url} failed: ${err.message}`);
      await sleep(2_000 * attempt);
      continue;
    }
    if (res.ok) return res;
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await sleep(2_000 * attempt);
      continue;
    }
    throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  }
}

/**
 * Names left out of the lists: download counts can be gamed, and these were seen climbing the
 * npm list without being widely used (one is now an npm security placeholder for malware).
 * The lists are only names to compare against, but a name on them is never flagged as a lookalike.
 */
const EXCLUDED = new Set(['web3-mev-error-decoder', 'amm-strategy-backtester']);

/** Adds names to `out` (a Set kept in insertion order) until it holds `limit` names. */
function addNames(out, names, limit) {
  for (const raw of names) {
    if (out.size >= limit) break;
    const name = String(raw).trim();
    if (name && !EXCLUDED.has(name)) out.add(name);
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// npm: npm-high-impact

/** Reads a (ustar) tar archive into a Map of path -> Buffer, regular files only. */
function readTar(buf) {
  const files = new Map();
  const field = (h, start, len) => h.subarray(start, start + len).toString('utf8').replace(/\0.*$/s, '');
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive marker
    const name = field(header, 0, 100);
    const size = parseInt(field(header, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 0x30); // '\0' is an old-style regular file
    const prefix = field(header, 345, 155); // ustar: long paths are split into prefix/name
    if (!Number.isFinite(size)) throw new Error(`bad tar header at offset ${off}`);
    if (type === '0') {
      const path = prefix ? `${prefix}/${name}` : name;
      files.set(path, buf.subarray(off + 512, off + 512 + size));
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/**
 * Parses a generated list module such as `export const topDownload = ['a', 'b', ...]`.
 * Fails loudly if anything other than plain string literals shows up between the brackets.
 */
function parseListModule(source, file) {
  const start = source.indexOf('[');
  const end = source.lastIndexOf(']');
  if (start < 0 || end < start) throw new Error(`${file}: no array literal found`);
  const body = source.slice(start + 1, end);
  const names = [];
  const literal = /'([^'\\\n]*)'|"([^"\\\n]*)"/g;
  for (const m of body.matchAll(literal)) names.push(m[1] ?? m[2]);
  const leftover = body.replace(literal, '').replace(/[\s,]/g, '');
  if (leftover) throw new Error(`${file}: unexpected content in list: ${leftover.slice(0, 80)}`);
  return names;
}

async function fetchNpm() {
  const meta = await (await get('https://registry.npmjs.org/npm-high-impact/latest')).json();
  const tgz = Buffer.from(await (await get(meta.dist.tarball)).arrayBuffer());
  const files = readTar(gunzipSync(tgz));
  // Paths in npm tarballs start with a folder (normally `package/`); match on the rest.
  const byPath = new Map([...files].map(([path, data]) => [path.replace(/^[^/]+\//, ''), data]));

  // The package exports three lists: lib/top-download.js (1M+ weekly downloads, most
  // downloaded first), lib/top-dependent.js (500+ dependents, most dependents first) and
  // lib/top.js (both merged). Downloads first; dependents only top up a short list.
  const sources = ['lib/top-download.js', 'lib/top-dependent.js'];
  const names = new Set();
  const used = [];
  for (const file of sources) {
    if (names.size >= NPM_LIMIT) break;
    const data = byPath.get(file);
    if (!data) {
      throw new Error(`npm-high-impact@${meta.version} has no ${file}; it ships: ${[...byPath.keys()].join(', ')}`);
    }
    const list = parseListModule(data.toString('utf8'), file);
    const before = names.size;
    addNames(names, list, NPM_LIMIT);
    used.push(`${file} (${names.size - before} of ${list.length})`);
  }
  console.log(`npm:    npm-high-impact@${meta.version}: ${used.join(', ')}`);

  const onlyDownloads = used.length === 1;
  return {
    names: [...names],
    sourceLines: [
      `Names from npm-high-impact@${meta.version} (MIT, by wooorm): ${
        onlyDownloads ? 'lib/top-download.js, packages with 1M+ weekly' : 'lib/top-download.js (1M+ weekly'
      }`,
      onlyDownloads
        ? `downloads, most downloaded first; the first ${names.size} are kept.`
        : `downloads) then lib/top-dependent.js (500+ dependents), in that order; ${names.size} kept.`,
    ],
  };
}

// ---------------------------------------------------------------------------------------
// PyPI: hugovk/top-pypi-packages

/** PEP 503 normalized name. */
const normalizePypi = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');

async function fetchPypi() {
  const url = 'https://hugovk.dev/top-pypi-packages/top-pypi-packages.min.json';
  const data = await (await get(url)).json();
  if (!Array.isArray(data.rows)) throw new Error(`${url}: no rows`);
  const names = addNames(new Set(), data.rows.map((row) => normalizePypi(row.project)), PYPI_LIMIT);
  const updated = String(data.last_update ?? 'unknown date').slice(0, 10);
  console.log(`PyPI:   top-pypi-packages (${data.rows.length} rows, updated ${updated})`);
  return {
    names: [...names],
    sourceLines: [
      `Names from hugovk's top-pypi-packages (https://hugovk.dev/top-pypi-packages/, data of ${updated}):`,
      `the ${names.size} projects with the most downloads over 30 days, names normalized as in PEP 503.`,
    ],
  };
}

// ---------------------------------------------------------------------------------------
// crates.io: API, sorted by all-time downloads

async function fetchCrates() {
  const names = new Set();
  // 30 pages of 100 normally; a few spare pages in case rankings shift mid-crawl and
  // the same crate shows up on two pages.
  let page = 0;
  while (names.size < CRATES_LIMIT && page < 35) {
    if (page > 0) await sleep(CRATES_DELAY_MS);
    page++;
    const url = `https://crates.io/api/v1/crates?sort=downloads&per_page=100&page=${page}`;
    const data = await (await get(url)).json();
    if (!Array.isArray(data.crates) || data.crates.length === 0) break;
    addNames(names, data.crates.map((c) => c.name), CRATES_LIMIT);
  }
  console.log(`crates: crates.io API (${page} pages)`);
  return {
    names: [...names],
    sourceLines: [
      `Names from the crates.io API (/api/v1/crates?sort=downloads): the ${names.size} crates with the`,
      'most all-time downloads, in that order (names as published, not normalized).',
    ],
  };
}

// ---------------------------------------------------------------------------------------
// rubygems.org: ecosyste.ms, sorted by all-time downloads

async function fetchRubygems() {
  const names = new Set();
  let page = 0;
  while (names.size < RUBYGEMS_LIMIT && page < 35) {
    page++;
    const url = `https://packages.ecosyste.ms/api/v1/registries/rubygems.org/packages?sort=downloads&order=desc&per_page=100&page=${page}`;
    const data = await (await get(url)).json();
    if (!Array.isArray(data) || data.length === 0) break;
    addNames(names, data.map((p) => p.name), RUBYGEMS_LIMIT);
  }
  console.log(`rubygems: ecosyste.ms (${page} pages)`);
  return {
    names: [...names],
    sourceLines: [
      `Names from ecosyste.ms (registries/rubygems.org/packages?sort=downloads): the ${names.size} gems with the`,
      'most all-time downloads on rubygems.org, in that order (names as published).',
    ],
  };
}

// ---------------------------------------------------------------------------------------
// Output

/** The names go inside a template literal, so they must not be able to end or escape it. */
function assertSafe(registry, names) {
  for (const name of names) {
    if (/[`\\\s]/.test(name) || name.includes('${')) {
      throw new Error(`${registry}: unsafe name for a template literal: ${JSON.stringify(name)}`);
    }
  }
}

function render({ fn, registry, names, sourceLines }) {
  return `// Generated by scripts/update-popular-lists.mjs on ${TODAY}; do not edit by hand.
${sourceLines.map((line) => `// ${line}`).join('\n')}

/** ${names.length} widely used ${registry} packages, one per line, most used first. */
const NAMES = \`${names.join('\n')}\`;

let set: ReadonlySet<string> | undefined;

/** The names as a set, built on first use (most checks never need it). */
export function ${fn}(): ReadonlySet<string> {
  return (set ??= new Set(NAMES.split('\\n')));
}
`;
}

const SOURCES = [
  { key: 'npm', file: 'npm-extended.ts', fn: 'npmExtended', registry: 'npm', fetch: fetchNpm },
  { key: 'pypi', file: 'pypi-extended.ts', fn: 'pypiExtended', registry: 'PyPI', fetch: fetchPypi },
  { key: 'crates', file: 'crates-extended.ts', fn: 'cratesExtended', registry: 'crates.io', fetch: fetchCrates },
  { key: 'rubygems', file: 'rubygems-extended.ts', fn: 'rubygemsExtended', registry: 'rubygems.org', fetch: fetchRubygems },
];
const wanted = process.argv.slice(2);
const unknown = wanted.filter((w) => !SOURCES.some((s) => s.key === w));
if (unknown.length > 0) throw new Error(`Unknown list ${unknown.join(', ')}; choose from ${SOURCES.map((s) => s.key).join(', ')}.`);
const outputs = [];
for (const { fetch: read, ...out } of SOURCES.filter((s) => wanted.length === 0 || wanted.includes(s.key))) outputs.push({ ...out, ...(await read()) });

for (const out of outputs) {
  if (out.names.length === 0) throw new Error(`${out.registry}: no names fetched`);
  assertSafe(out.registry, out.names);
}

console.log('');
for (const out of outputs) {
  const text = render(out);
  writeFileSync(new URL(out.file, OUT_DIR), text);
  const kb = (Buffer.byteLength(text) / 1024).toFixed(1);
  console.log(`src/data/${out.file.padEnd(19)} ${String(out.names.length).padStart(6)} names  ${kb.padStart(6)} KB`);
}
