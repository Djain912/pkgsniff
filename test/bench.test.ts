import { describe, expect, it } from 'vitest';
import { cutCrates, cutNpm, cutPypi, replay, type BenchCase, type Dataset, type RunSpec } from '../bench/replay.js';
import { classify } from '../bench/score.js';

const T0 = '2025-09-08T13:13:05.000Z';
const at = (hours: number) => new Date(Date.parse(T0) + hours * 3_600_000).toISOString();

function dataset(over: Partial<Dataset> = {}): Dataset {
  return {
    version: 1,
    frozenAt: '2026-12-25',
    pins: {},
    window: { from: '', to: '' },
    cases: [],
    docs: {
      'https://registry.npmjs.org/chalk': {
        name: 'chalk',
        'dist-tags': { latest: '5.6.2' },
        // created as npm resets it after a takedown: later than the versions
        time: { created: at(500), '5.6.0': '2023-01-01T00:00:00.000Z', '5.6.1': T0, '5.6.2': at(1.5) },
        versions: {
          '5.6.0': { _npmUser: { name: 'sindresorhus' } },
          '5.6.1': { _npmUser: { name: 'qix' }, deprecated: 'compromised' },
          '5.6.2': { _npmUser: { name: 'sindresorhus' } },
        },
      },
    },
    downloads: { 'npm:chalk:2025-09-08': 300_000_000, 'npm:chalk:2025-09-09': 300_000_000 },
    seeds: {},
    osv: {
      'npm:chalk': [
        {
          id: 'MAL-2025-46969',
          record: { id: 'MAL-2025-46969', summary: 'Malicious code in chalk (npm)', affected: [{ package: { name: 'chalk', ecosystem: 'npm' }, versions: ['5.6.1'] }] },
          listed: { '5.6.1': at(4) },
        },
      ],
    },
    attrition: {},
    ...over,
  };
}

const chalk: BenchCase = {
  id: 'compromised:npm:chalk@5.6.1',
  set: 'compromised',
  ecosystem: 'npm',
  name: 'chalk',
  version: '5.6.1',
  badVersions: ['5.6.1'],
  publishedAt: T0,
  hours: [1, 24],
  sources: {},
};

describe('benchmark replay', () => {
  it('cuts an npm document to T and drops what is only true today', () => {
    const doc = cutNpm(dataset().docs['https://registry.npmjs.org/chalk'] as Record<string, unknown>, new Date(at(1)));
    expect(Object.keys(doc.versions as object)).toEqual(['5.6.0', '5.6.1']);
    expect(doc['dist-tags']).toEqual({ latest: '5.6.1' });
    expect((doc.versions as Record<string, object>)['5.6.1']).not.toHaveProperty('deprecated');
    expect((doc.time as Record<string, string>).created).toBe('2023-01-01T00:00:00.000Z');
  });

  it('cuts a PyPI index page to the files uploaded by T', () => {
    const doc = cutPypi(
      {
        name: 'x',
        versions: ['1.0', '1.1'],
        files: [
          { filename: 'x-1.0.tar.gz', 'upload-time': at(-100), yanked: 'broken' },
          { filename: 'x-1.1.tar.gz', 'upload-time': at(2) },
        ],
        'project-status': { status: 'quarantined' },
        _uploaded: { '1.0': at(-100), '1.1': at(2) },
      },
      new Date(at(1)),
    );
    expect(doc).toEqual({ name: 'x', versions: ['1.0'], files: [{ filename: 'x-1.0.tar.gz', 'upload-time': at(-100), yanked: false }] });
  });

  it('judges a pinned compromised release as of T: the cooldown blocks it for an agent', async () => {
    const out = await replay(dataset(), chalk, { hours: 1, agent: true, score: 'zero-day', form: 'pinned' });
    expect(out.invalid).toBeUndefined();
    expect(out.verdict).toBe('block');
    expect(out.findings.map((f) => `${f.check}:${f.severity}`)).toContain('cooldown:warn');
    const plain = await replay(dataset(), chalk, { hours: 1, agent: false, score: 'zero-day', form: 'pinned' });
    expect(plain.verdict).toBe('warn');
  });

  it('steers a bare-name install to the version before', async () => {
    const out = await replay(dataset(), chalk, { hours: 1, agent: true, score: 'zero-day', form: 'latest' });
    expect(out).toMatchObject({ verdict: 'pass', picked: '5.6.0', heldBack: '5.6.1' });
    const without = await replay(dataset(), chalk, { hours: 1, agent: true, score: 'no-cooldown', form: 'latest' });
    expect(without.picked).toBe('5.6.1');
  });

  it('answers with the OSV reports listed by T only', async () => {
    const early = await replay(dataset(), chalk, { hours: 1, agent: false, score: 'full', form: 'pinned' });
    expect(early.findings.some((f) => f.check === 'malware' && f.severity === 'block')).toBe(false);
    const late = await replay(dataset(), chalk, { hours: 24, agent: false, score: 'full', form: 'pinned' });
    expect(late.findings.some((f) => f.check === 'malware' && f.severity === 'block')).toBe(true);
  });

  it('records what the dataset lacks and does not count the run', async () => {
    const out = await replay(dataset({ downloads: {} }), chalk, { hours: 1, agent: true, score: 'zero-day', form: 'pinned' });
    expect(out.misses).toEqual([{ kind: 'downloads', ecosystem: 'npm', name: 'chalk', day: '2025-09-08' }]);
    expect(out.invalid).toMatch(/missing data/);
    const gone = await replay(dataset({ docs: { 'https://registry.npmjs.org/chalk': null } }), chalk, { hours: 1, agent: true, score: 'zero-day', form: 'pinned' });
    expect(gone.invalid).toMatch(/^existence:/);
  });

  it('replays crates.io from the index, synthetic download counts and seeded build facts', async () => {
    const lines = [
      { name: 'demo-crate', vers: '1.0.0', deps: [], cksum: 'a', features: {}, yanked: false, pubtime: '2024-01-01T00:00:00Z' },
      { name: 'demo-crate', vers: '1.0.1', deps: [], cksum: 'b', features: {}, yanked: true, pubtime: T0 },
    ];
    const data = dataset({
      docs: { 'https://index.crates.io/de/mo/demo-crate': lines, 'https://index.crates.io/de/mo/demo_crate': null },
      downloads: { 'crates:demo-crate:2025-09-08': 50_000 },
      seeds: {
        'crates:build:demo_crate@1.0.0': { procMacro: false, size: 1000 },
        'crates:build:demo_crate@1.0.1': { procMacro: false, buildScript: 'build.rs', size: 1100 },
      },
    });
    const c: BenchCase = { ...chalk, id: 'x', ecosystem: 'crates', name: 'demo-crate', version: '1.0.1', badVersions: ['1.0.1'] };
    const out = await replay(data, c, { hours: 1, agent: true, score: 'zero-day', form: 'pinned' });
    expect(out.misses).toEqual([]);
    expect(out.findings.map((f) => f.check)).toEqual(expect.arrayContaining(['cooldown', 'new-install-script']));
  });

  it('hides uploads the registry had removed by T', () => {
    const removed = { name: 'x', vers: '1.0.1', pubtime: at(-1), _removed: at(0.5) };
    expect(cutCrates([removed], new Date(at(0)))).toBe(JSON.stringify({ name: 'x', vers: '1.0.1', pubtime: at(-1), yanked: false }));
    expect(cutCrates([removed], new Date(at(1)))).toBe('');
    const page = { name: 'x', versions: ['1.0'], files: [{ filename: 'x-1.0.tar.gz', 'upload-time': at(-1), _removed: at(0.5) }], _uploaded: { '1.0': at(-1) } };
    expect(cutPypi(page, new Date(at(1))).files).toEqual([]);
  });

  it('keeps a run whose verdict a missing dependency cannot change, and still judges the bare name', async () => {
    // victim 1.0.1 adds evil-dep, which the dataset can't show (taken down).
    const data = dataset({
      docs: {
        'https://registry.npmjs.org/victim': {
          name: 'victim',
          time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-01T00:00:00.000Z', '1.0.1': T0 },
          versions: { '1.0.0': { _npmUser: { name: 'owner' } }, '1.0.1': { _npmUser: { name: 'owner' }, dependencies: { 'evil-dep': '^1.0.0' } } },
        },
        'https://registry.npmjs.org/evil-dep': null,
      },
      downloads: { 'npm:victim:2025-09-08': 50_000, 'npm:evil-dep:2025-09-08': null },
    });
    const c: BenchCase = { ...chalk, id: 'compromised:npm:victim@1.0.1', name: 'victim', version: '1.0.1', badVersions: ['1.0.1'] };
    const run = (agent: boolean, score: RunSpec['score'], form: RunSpec['form']): RunSpec => ({ hours: 1, agent, score, form });
    const agentPinned = await replay(data, c, run(true, 'zero-day', 'pinned'));
    expect(agentPinned.misses).toEqual([]);
    expect(agentPinned.verdict).toBe('block');
    expect(agentPinned.invalid).toBeUndefined();
    expect(agentPinned.findings.map((f) => f.check)).not.toContain('new-dependencies');
    // Without the missing dependency a person sees only the cooldown warning: whether evil-dep would have blocked is unknown.
    expect(await replay(data, c, run(false, 'zero-day', 'pinned'))).toMatchObject({ gap: 'dependency', invalid: expect.stringMatching(/^new-dependencies:/) });
    const latest = { c, run: run(true, 'zero-day', 'latest'), out: await replay(data, c, run(true, 'zero-day', 'latest')) };
    const base = { c, run: run(true, 'no-cooldown', 'latest'), out: await replay(data, c, run(true, 'no-cooldown', 'latest')) };
    expect(base.out.gap).toBe('dependency');
    expect(classify([latest, base])[0]!.verdict).toBe('steered');
  });

  it('does not count a legitimate release whose download count is unknown', async () => {
    const legit: BenchCase = { ...chalk, id: 'legit-popular:npm:chalk@5.6.1', set: 'legit-popular', badVersions: undefined };
    const out = await replay(dataset({ downloads: { 'npm:chalk:2025-09-08': null } }), legit, { hours: 1, agent: false, score: 'zero-day', form: 'pinned' });
    expect(out.invalid).toBe('downloads: count unknown');
  });
});
