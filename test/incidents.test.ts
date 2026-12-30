// The roadmap's headline incidents, replayed from frozen registry data as it was about an hour after
// each malicious release (agent mode, no OSV). The fixture is written by `npm run bench:collect`.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { replay, type Dataset, type RunSpec } from '../bench/replay.js';
import { classify } from '../bench/score.js';

const data = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/incidents.json.gz', import.meta.url))).toString('utf8')) as Dataset;

/** What pkgsniff does today, per incident: exact-version verdict, the checks that warn or block, bare-name outcome. */
// Most are caught by the cooldown alone: no other signal fires one hour in.
const EXPECTED: Record<string, { pinned: string; signals: string[]; latest: string }> = {
  'nx "s1ngularity" (Aug 2025)': { pinned: 'block', signals: ['cooldown', 'new-install-script', 'provenance', 'takeover'], latest: 'steered' },
  'Shai-Hulud 1 (Sep 2025)': { pinned: 'block', signals: ['cooldown', 'new-install-script', 'takeover'], latest: 'steered' },
  'chalk/debug (Sep 2025)': { pinned: 'block', signals: ['cooldown'], latest: 'steered' },
  'Shai-Hulud 2.0 (Nov 2025)': { pinned: 'block', signals: ['cooldown', 'new-install-script', 'takeover'], latest: 'steered' },
  'axios (Mar 2026)': { pinned: 'block', signals: ['cooldown', 'new-dependencies', 'provenance'], latest: 'steered' },
  'Bitwarden CLI (Apr 2026)': { pinned: 'block', signals: ['cooldown'], latest: 'steered' },
  'SAP Mini Shai-Hulud (Apr 2026)': { pinned: 'block', signals: ['cooldown'], latest: 'steered' },
  'TanStack (May 2026)': { pinned: 'block', signals: ['cooldown', 'new-dependencies'], latest: 'steered' },
  '@antv (May 2026)': { pinned: 'block', signals: ['cooldown', 'new-install-script', 'takeover'], latest: 'steered' },
  'Red Hat "Miasma" (Jun 2026)': { pinned: 'block', signals: ['cooldown', 'install-scripts', 'new-install-script', 'popularity'], latest: 'blocked' },
  'AsyncAPI (Jul 2026)': { pinned: 'block', signals: ['cooldown'], latest: 'steered' },
  'keyv "ChainDrop" (Aug 2026)': { pinned: 'block', signals: ['cooldown'], latest: 'steered' },
  'LiteLLM, PyPI (Mar 2026)': { pinned: 'block', signals: ['cooldown'], latest: 'steered' },
  'crates.io arrayref (Aug 2026)': { pinned: 'block', signals: ['cooldown', 'new-dependencies'], latest: 'steered' },
};

describe('incident replays', () => {
  it('covers all 14 incidents', () => expect(data.cases.map((c) => c.incident).sort()).toEqual(Object.keys(EXPECTED).sort()));
  for (const c of data.cases) {
    it(`${c.incident}: ${c.ecosystem} ${c.name}@${c.version}`, async () => {
      // The first judging time: one hour, or sooner for a release pulled within two.
      const run = (score: RunSpec['score'], form: RunSpec['form']): RunSpec => ({ hours: c.hours[0]!, agent: true, score, form });
      const [pinned, latest, base] = await Promise.all([run('zero-day', 'pinned'), run('zero-day', 'latest'), run('no-cooldown', 'latest')].map((r) => replay(data, c, r)));
      expect(pinned!.misses).toEqual([]);
      expect(pinned!.invalid).toBeUndefined();
      const signals = [...new Set(pinned!.findings.filter((f) => f.severity !== 'info').map((f) => f.check))].sort();
      const [bare] = classify([
        { c, run: run('zero-day', 'latest'), out: latest! },
        { c, run: run('no-cooldown', 'latest'), out: base! },
      ]);
      expect({ pinned: pinned!.verdict, signals, latest: bare!.verdict }).toEqual(EXPECTED[c.incident!]);
    });
  }
});
