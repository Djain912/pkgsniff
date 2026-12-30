// Scores pkgsniff on a frozen dataset, offline: replays every case and writes the numbers to
// bench/results/<frozen day>.json and docs/benchmark.md.
//   npm run bench -- [--data bench/data/<day>.json.gz]
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { mapLimit } from './collect/http.js';
import { replay, runsOf, type BenchCase, type CaseSet, type Dataset, type Outcome, type RunSpec } from './replay.js';
import { VERSION } from '../src/version.js';

export type Verdict = 'invalid' | 'not exposed' | 'blocked' | 'steered' | 'warned' | 'missed' | 'held back' | 'passed';
export interface Row {
  c: BenchCase;
  run: RunSpec;
  out: Outcome;
  verdict: Verdict;
}

const MALICIOUS: ReadonlySet<CaseSet> = new Set(['attacker-created', 'compromised', 'spam']);
const SETS: CaseSet[] = ['attacker-created', 'compromised', 'spam', 'legit-popular', 'legit-new'];
const ECOSYSTEMS = ['npm', 'pypi', 'crates'] as const;
const runKey = (c: BenchCase, r: Pick<RunSpec, 'hours' | 'agent' | 'score' | 'form'>) => `${c.id}|${r.hours}|${r.agent}|${r.score}|${r.form}`;

/**
 * What a run means. A bare-name install only tests a case when, without the cooldown, it would
 * have installed the case's version (a malicious one, or the legitimate release being tested).
 */
export function classify(rows: Array<Omit<Row, 'verdict'>>): Row[] {
  const baseline = new Map(rows.filter((r) => r.run.form === 'latest' && r.run.score === 'no-cooldown').map((r) => [runKey(r.c, r.run), r.out]));
  return rows.map((r) => {
    const { c, run, out } = r;
    const bad = MALICIOUS.has(c.set) ? (c.badVersions ?? [c.version]) : [c.version];
    let verdict: Verdict;
    if (out.invalid) verdict = 'invalid';
    else if (run.form === 'latest') {
      const base = baseline.get(runKey(c, { ...run, score: 'no-cooldown' }));
      if (!base || (base.invalid && base.gap !== 'dependency')) verdict = 'invalid';
      else if (base.picked === undefined || !bad.includes(base.picked)) verdict = 'not exposed';
      else if (out.verdict === 'block') verdict = 'blocked';
      else if (out.picked === undefined || !bad.includes(out.picked)) verdict = MALICIOUS.has(c.set) ? 'steered' : 'held back';
      else verdict = out.verdict === 'warn' ? 'warned' : MALICIOUS.has(c.set) ? 'missed' : 'passed';
    } else verdict = out.verdict === 'block' ? 'blocked' : out.verdict === 'warn' ? 'warned' : MALICIOUS.has(c.set) ? 'missed' : 'passed';
    return { ...r, verdict };
  });
}

/** Wilson 95% interval for k of n. */
export function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 0];
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const rate = (k: number, n: number) => {
  if (n === 0) return '—';
  const [lo, hi] = wilson(k, n);
  return `${pct(k / n)} (${pct(lo)}–${pct(hi)})`;
};

interface Tally {
  valid: number;
  counts: Record<Verdict, number>;
}
function tally(rows: Row[]): Tally {
  const counts = { invalid: 0, 'not exposed': 0, blocked: 0, steered: 0, warned: 0, missed: 0, 'held back': 0, passed: 0 } as Record<Verdict, number>;
  for (const r of rows) counts[r.verdict]++;
  return { valid: rows.length - counts.invalid - counts['not exposed'], counts };
}

/** Which of its judging times a run is: 0 = one hour (or halfway through a shorter live window), 1 = a day, 2 = 31 days. */
const slotOf = (r: Pick<Row, 'c' | 'run'>) => r.c.hours.indexOf(r.run.hours);
const SLOTS = ['1 hour (or sooner)', '1 day', '31 days'];
type Setting = Partial<Omit<RunSpec, 'hours'>> & { slot?: number };

/** Rows for one setting, one row per case. */
const pick = (rows: Row[], run: Setting, set?: CaseSet, ecosystem?: string) =>
  rows.filter(
    (r) =>
      (set === undefined || r.c.set === set) &&
      (ecosystem === undefined || r.c.ecosystem === ecosystem) &&
      (run.slot === undefined || slotOf(r) === run.slot) &&
      Object.entries(run).every(([k, v]) => k === 'slot' || r.run[k as keyof RunSpec] === v),
  );

function render(data: Dataset, rows: Row[]): string {
  const out: string[] = [];
  const line = (s = '') => out.push(s);
  const caught = (t: Tally) => t.counts.blocked + t.counts.steered;
  const groups = SETS.flatMap((set) => ECOSYSTEMS.map((eco) => ({ set, eco }))).filter((g) => rows.some((r) => r.c.set === g.set && r.c.ecosystem === g.eco));

  line('# pkgsniff benchmark');
  line();
  line(`pkgsniff ${VERSION}, replayed on registry metadata frozen ${data.frozenAt}. Every release is judged as pkgsniff would have judged it shortly after it was published, with the registry data of that moment, not of today. Method, sources and limits are below the tables; the dataset and the code that builds and scores it are in [bench/](../bench).`);
  line();
  line('Rates are per release, with 95% Wilson intervals that treat releases as independent; up to 3 releases of one compromised package and 2 of one popular package are included, so the intervals are somewhat too narrow (the first table gives the package count). "n" counts releases the dataset could show as they were; the others are listed under "No data". A release pulled from the registry within two hours is judged halfway through the time it was up, not at one hour.');
  line();

  line('## Agent installs, about one hour after publishing');
  line();
  line('An AI agent asking for an exact version (`name@version`). In agent mode warnings block. "Zero-day" leaves out OSV.dev (known-malware reports); "with OSV" uses only the reports OSV.dev had listed by then; "no cooldown" is zero-day without the 72-hour version cooldown, to show what the other checks catch on their own.');
  line();
  line('| Set | Ecosystem | n (packages) | Blocked, zero-day | Blocked, with OSV | Blocked, no cooldown | No data |');
  line('|---|---|---:|---:|---:|---:|---:|');
  for (const { set, eco } of groups) {
    const base = { slot: 0, agent: true, form: 'pinned' as const };
    const [z, f, n] = (['zero-day', 'full', 'no-cooldown'] as const).map((score) => tally(pick(rows, { ...base, score }, set, eco)));
    const packages = new Set(pick(rows, { ...base, score: 'zero-day' }, set, eco).filter((r) => r.verdict !== 'invalid').map((r) => r.c.name)).size;
    line(`| ${set} | ${eco} | ${z!.valid} (${packages}) | ${rate(z!.counts.blocked, z!.valid)} | ${rate(f!.counts.blocked, f!.valid)} | ${rate(n!.counts.blocked, n!.valid)} | ${z!.counts.invalid} |`);
  }
  line();
  line('For the legitimate sets "blocked" is the false-alarm rate. The cooldown holds back every release under 72 hours old by design, so a pinned install of any fresh release blocks in agent mode; the bare-name table below is the everyday case.');
  line();

  line('## Agent installs by bare name, about one hour after publishing');
  line();
  line('An agent typing `npm install chalk`. Counted only when, without the cooldown, the install would have picked the release being tested. "Protected" is blocked, or steered to an earlier version by the cooldown.');
  line();
  line('| Set | Ecosystem | n | Protected / blocked (zero-day) | Steered or held back | Blocked |');
  line('|---|---|---:|---:|---:|---:|');
  for (const { set, eco } of groups) {
    const t = tally(pick(rows, { slot: 0, agent: true, form: 'latest', score: 'zero-day' }, set, eco));
    const held = t.counts.steered + t.counts['held back'];
    line(`| ${set} | ${eco} | ${t.valid} | ${MALICIOUS.has(set) ? rate(caught(t), t.valid) : rate(t.counts.blocked, t.valid)} | ${rate(held, t.valid)} | ${rate(t.counts.blocked, t.valid)} |`);
  }
  line();

  line('## Over time and for people at a terminal');
  line();
  line('Zero-day, exact version. Default mode is what a person sees: warnings ask, only blocks stop.');
  line();
  line('| Set | Ecosystem | After publishing | Agent: blocked | Default: blocked | Default: warned | n |');
  line('|---|---|---|---:|---:|---:|---:|');
  for (const { set, eco } of groups) {
    const slots = [...new Set(rows.filter((r) => r.c.set === set && r.c.ecosystem === eco).map(slotOf))].sort((a, b) => a - b);
    for (const slot of slots) {
      const a = tally(pick(rows, { slot, agent: true, form: 'pinned', score: 'zero-day' }, set, eco));
      const d = tally(pick(rows, { slot, agent: false, form: 'pinned', score: 'zero-day' }, set, eco));
      line(`| ${set} | ${eco} | ${SLOTS[slot]} | ${rate(a.counts.blocked, a.valid)} | ${rate(d.counts.blocked, d.valid)} | ${rate(d.counts.warned, d.valid)} | ${a.valid} |`);
    }
  }
  line();

  line('## Which checks fire');
  line();
  line('Share of releases where a check raised a warning or a block (agent mode, zero-day, exact version, about one hour after publishing). A release can trip several.');
  line();
  const base = pick(rows, { slot: 0, agent: true, form: 'pinned', score: 'zero-day' }).filter((r) => r.verdict !== 'invalid');
  const checks = [...new Set(base.flatMap((r) => r.out.findings.filter((f) => f.severity !== 'info').map((f) => f.check)))].sort();
  const columns = SETS.filter((s) => base.some((r) => r.c.set === s));
  line(`| Check | ${columns.join(' | ')} |`);
  line(`|---|${columns.map(() => '---:').join('|')}|`);
  for (const check of checks) {
    const cells = columns.map((s) => {
      const of = base.filter((r) => r.c.set === s);
      return rate(of.filter((r) => r.out.findings.some((f) => f.check === check && f.severity !== 'info')).length, of.length);
    });
    line(`| ${check} | ${cells.join(' | ')} |`);
  }
  line();

  line('## The incidents');
  line();
  line('The roadmap\'s 14 headline incidents, replayed about one hour after the malicious release (agent mode, zero-day). These are in-sample: pkgsniff\'s checks were designed knowing about them. The random sets above are the out-of-sample measure.');
  line();
  line('| Incident | Release | Exact version | Signals (warn/block) | Bare name |');
  line('|---|---|---|---|---|');
  for (const inc of data.incidents ?? []) {
    const c = data.cases.find((x) => x.incident === inc.title);
    if (!c) {
      line(`| ${inc.title} | ${inc.version ? `${inc.name}@${inc.version}` : inc.name || '—'} | not replayable | ${inc.note} | |`);
      continue;
    }
    const at = (form: 'pinned' | 'latest') => rows.find((r) => r.c === c && slotOf(r) === 0 && r.run.agent && r.run.score === 'zero-day' && r.run.form === form);
    const p = at('pinned');
    const l = at('latest');
    const signals = p?.out.findings.filter((f) => f.severity !== 'info').map((f) => f.check) ?? [];
    line(`| ${inc.title} | ${c.ecosystem}: ${c.name}@${c.version} | ${p?.verdict ?? '—'}${p?.out.invalid ? ` (${p.out.invalid})` : ''} | ${[...new Set(signals)].join(', ') || 'none'} | ${l?.verdict ?? '—'} |`);
  }
  line();

  line('## No data and attrition');
  line();
  line('Candidates dropped while building the dataset, and why. Reasons starting with "kept" are not drops; "collector" counts answers that could not be fetched.');
  line();
  for (const [set, reasons] of Object.entries(data.attrition)) {
    line(`- **${set}**: ${Object.entries(reasons).map(([why, n]) => `${why} (${n})`).join('; ')}`);
  }
  line();
  return out.join('\n');
}

async function main(): Promise<void> {
  const i = process.argv.indexOf('--data');
  const file = i === -1 ? `bench/data/${readdirSync('bench/data').filter((f) => f.endsWith('.json.gz')).sort().at(-1)}` : process.argv[i + 1]!;
  const data = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as Dataset;
  const jobs = data.cases.flatMap((c) => runsOf(c).map((run) => ({ c, run })));
  console.log(`${file}: ${data.cases.length} cases, ${jobs.length} runs`);
  const raw = await mapLimit(jobs, 16, async ({ c, run }) => ({ c, run, out: await replay(data, c, run) }));
  const rows = classify(raw);
  const doc = render(data, rows);
  writeFileSync('docs/benchmark.md', `${doc}\n${readFileSync('bench/method.md', 'utf8')}`);
  mkdirSync('bench/results', { recursive: true });
  const headline = pick(rows, { slot: 0, agent: true, form: 'pinned', score: 'zero-day' });
  writeFileSync(
    `bench/results/${data.frozenAt}.json`,
    `${JSON.stringify(
      {
        pkgsniff: VERSION,
        dataset: file,
        frozenAt: data.frozenAt,
        pins: data.pins,
        cases: headline.map((r) => ({ id: r.c.id, verdict: r.verdict, invalid: r.out.invalid, findings: r.out.findings.map((f) => `${f.check}:${f.severity}`) })),
        tallies: Object.fromEntries(
          SETS.flatMap((set) =>
            ECOSYSTEMS.flatMap((eco) =>
              [...new Set(rows.map((r) => `${slotOf(r)}|${r.run.agent}|${r.run.score}|${r.run.form}`))].map((k) => {
                const [slot, agent, score, form] = k.split('|');
                const t = tally(pick(rows, { slot: Number(slot), agent: agent === 'true', score: score as RunSpec['score'], form: form as RunSpec['form'] }, set, eco));
                return [`${set}|${eco}|${k}`, t];
              }),
            ),
          ).filter(([, t]) => (t as Tally).valid + (t as Tally).counts.invalid > 0),
        ),
      },
      null,
      1,
    )}\n`,
  );
  console.log('wrote docs/benchmark.md and bench/results/');
}

if (process.argv[1]?.endsWith('score.js')) await main();
