# pkgsniff benchmark

pkgsniff 0.4.0, replayed on registry metadata frozen 2026-12-25. Every release is judged as pkgsniff would have judged it shortly after it was published, with the registry data of that moment, not of today. Method, sources and limits are below the tables; the dataset and the code that builds and scores it are in [bench/](../bench).

Rates are per release, with 95% Wilson intervals that treat releases as independent; up to 3 releases of one compromised package and 2 of one popular package are included, so the intervals are somewhat too narrow (the first table gives the package count). "n" counts releases the dataset could show as they were; the others are listed under "No data". A release pulled from the registry within two hours is judged halfway through the time it was up, not at one hour.

## Agent installs, about one hour after publishing

An AI agent asking for an exact version (`name@version`). In agent mode warnings block. "Zero-day" leaves out OSV.dev (known-malware reports); "with OSV" uses only the reports OSV.dev had listed by then; "no cooldown" is zero-day without the 72-hour version cooldown, to show what the other checks catch on their own.

| Set | Ecosystem | n (packages) | Blocked, zero-day | Blocked, with OSV | Blocked, no cooldown | No data |
|---|---|---:|---:|---:|---:|---:|
| attacker-created | npm | 311 (311) | 100.0% (98.8%–100.0%) | 100.0% (98.8%–100.0%) | 100.0% (98.8%–100.0%) | 0 |
| attacker-created | pypi | 572 (572) | 100.0% (99.3%–100.0%) | 100.0% (99.3%–100.0%) | 100.0% (99.3%–100.0%) | 0 |
| attacker-created | crates | 21 (21) | 100.0% (84.5%–100.0%) | 100.0% (84.5%–100.0%) | 100.0% (84.5%–100.0%) | 0 |
| compromised | npm | 288 (197) | 100.0% (98.7%–100.0%) | 100.0% (98.7%–100.0%) | 56.3% (50.5%–61.9%) | 0 |
| compromised | pypi | 4 (2) | 100.0% (51.0%–100.0%) | 100.0% (51.0%–100.0%) | 0.0% (0.0%–49.0%) | 0 |
| compromised | crates | 3 (3) | 100.0% (43.8%–100.0%) | 100.0% (43.8%–100.0%) | 100.0% (43.8%–100.0%) | 0 |
| legit-popular | npm | 300 (198) | 100.0% (98.7%–100.0%) | 100.0% (98.7%–100.0%) | 1.3% (0.5%–3.4%) | 0 |
| legit-popular | pypi | 300 (214) | 100.0% (98.7%–100.0%) | 100.0% (98.7%–100.0%) | 0.3% (0.1%–1.9%) | 0 |
| legit-popular | crates | 200 (191) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 3.0% (1.4%–6.4%) | 0 |
| legit-new | npm | 200 (200) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0 |
| legit-new | pypi | 200 (200) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0 |
| legit-new | crates | 200 (200) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0 |

For the legitimate sets "blocked" is the false-alarm rate. The cooldown holds back every release under 72 hours old by design, so a pinned install of any fresh release blocks in agent mode; the bare-name table below is the everyday case.

## Agent installs by bare name, about one hour after publishing

An agent typing `npm install chalk`. Counted only when, without the cooldown, the install would have picked the release being tested. "Protected" is blocked, or steered to an earlier version by the cooldown.

| Set | Ecosystem | n | Protected / blocked (zero-day) | Steered or held back | Blocked |
|---|---|---:|---:|---:|---:|
| attacker-created | npm | 308 | 100.0% (98.8%–100.0%) | 0.0% (0.0%–1.2%) | 100.0% (98.8%–100.0%) |
| attacker-created | pypi | 569 | 100.0% (99.3%–100.0%) | 0.0% (0.0%–0.7%) | 100.0% (99.3%–100.0%) |
| attacker-created | crates | 14 | 100.0% (78.5%–100.0%) | 0.0% (0.0%–21.5%) | 100.0% (78.5%–100.0%) |
| compromised | npm | 277 | 100.0% (98.6%–100.0%) | 69.0% (63.3%–74.1%) | 31.0% (25.9%–36.7%) |
| compromised | pypi | 4 | 100.0% (51.0%–100.0%) | 100.0% (51.0%–100.0%) | 0.0% (0.0%–49.0%) |
| compromised | crates | 3 | 100.0% (43.8%–100.0%) | 100.0% (43.8%–100.0%) | 0.0% (0.0%–56.2%) |
| legit-popular | npm | 270 | 0.4% (0.1%–2.1%) | 99.6% (97.9%–99.9%) | 0.4% (0.1%–2.1%) |
| legit-popular | pypi | 278 | 0.0% (0.0%–1.4%) | 100.0% (98.6%–100.0%) | 0.0% (0.0%–1.4%) |
| legit-popular | crates | 175 | 1.7% (0.6%–4.9%) | 98.3% (95.1%–99.4%) | 1.7% (0.6%–4.9%) |
| legit-new | npm | 155 | 100.0% (97.6%–100.0%) | 0.0% (0.0%–2.4%) | 100.0% (97.6%–100.0%) |
| legit-new | pypi | 165 | 100.0% (97.7%–100.0%) | 0.0% (0.0%–2.3%) | 100.0% (97.7%–100.0%) |
| legit-new | crates | 176 | 100.0% (97.9%–100.0%) | 0.0% (0.0%–2.1%) | 100.0% (97.9%–100.0%) |

## Over time and for people at a terminal

Zero-day, exact version. Default mode is what a person sees: warnings ask, only blocks stop.

| Set | Ecosystem | After publishing | Agent: blocked | Default: blocked | Default: warned | n |
|---|---|---|---:|---:|---:|---:|
| attacker-created | npm | 1 hour (or sooner) | 100.0% (98.8%–100.0%) | 100.0% (98.8%–100.0%) | 0.0% (0.0%–1.2%) | 311 |
| attacker-created | npm | 1 day | 100.0% (98.2%–100.0%) | 100.0% (98.2%–100.0%) | 0.0% (0.0%–1.8%) | 209 |
| attacker-created | pypi | 1 hour (or sooner) | 100.0% (99.3%–100.0%) | 100.0% (99.3%–100.0%) | 0.0% (0.0%–0.7%) | 572 |
| attacker-created | pypi | 1 day | 100.0% (96.8%–100.0%) | 100.0% (96.8%–100.0%) | 0.0% (0.0%–3.2%) | 116 |
| attacker-created | crates | 1 hour (or sooner) | 100.0% (84.5%–100.0%) | 100.0% (84.5%–100.0%) | 0.0% (0.0%–15.5%) | 21 |
| attacker-created | crates | 1 day | 100.0% (70.1%–100.0%) | 100.0% (70.1%–100.0%) | 0.0% (0.0%–29.9%) | 9 |
| compromised | npm | 1 hour (or sooner) | 100.0% (98.7%–100.0%) | 36.5% (31.1%–42.2%) | 63.5% (57.8%–68.9%) | 288 |
| compromised | npm | 1 day | 100.0% (20.7%–100.0%) | 100.0% (20.7%–100.0%) | 0.0% (0.0%–79.3%) | 1 |
| compromised | pypi | 1 hour (or sooner) | 100.0% (51.0%–100.0%) | 0.0% (0.0%–49.0%) | 100.0% (51.0%–100.0%) | 4 |
| compromised | pypi | 1 day | 100.0% (20.7%–100.0%) | 0.0% (0.0%–79.3%) | 100.0% (20.7%–100.0%) | 1 |
| compromised | crates | 1 hour (or sooner) | 100.0% (43.8%–100.0%) | 100.0% (43.8%–100.0%) | 0.0% (0.0%–56.2%) | 3 |
| legit-popular | npm | 1 hour (or sooner) | 100.0% (98.7%–100.0%) | 0.0% (0.0%–1.3%) | 100.0% (98.7%–100.0%) | 300 |
| legit-popular | npm | 1 day | 100.0% (98.7%–100.0%) | 0.0% (0.0%–1.3%) | 100.0% (98.7%–100.0%) | 300 |
| legit-popular | pypi | 1 hour (or sooner) | 100.0% (98.7%–100.0%) | 0.0% (0.0%–1.3%) | 100.0% (98.7%–100.0%) | 300 |
| legit-popular | pypi | 1 day | 100.0% (98.7%–100.0%) | 0.0% (0.0%–1.3%) | 100.0% (98.7%–100.0%) | 300 |
| legit-popular | crates | 1 hour (or sooner) | 100.0% (98.1%–100.0%) | 3.0% (1.4%–6.4%) | 97.0% (93.6%–98.6%) | 200 |
| legit-popular | crates | 1 day | 100.0% (98.1%–100.0%) | 3.0% (1.4%–6.4%) | 97.0% (93.6%–98.6%) | 200 |
| legit-new | npm | 1 hour (or sooner) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0.0% (0.0%–1.9%) | 200 |
| legit-new | npm | 1 day | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0.0% (0.0%–1.9%) | 200 |
| legit-new | npm | 31 days | 96.0% (92.3%–98.0%) | 4.5% (2.4%–8.3%) | 91.5% (86.8%–94.6%) | 200 |
| legit-new | pypi | 1 hour (or sooner) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0.0% (0.0%–1.9%) | 200 |
| legit-new | pypi | 1 day | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0.0% (0.0%–1.9%) | 200 |
| legit-new | pypi | 31 days | 98.5% (95.7%–99.5%) | 2.0% (0.8%–5.0%) | 96.5% (93.0%–98.3%) | 200 |
| legit-new | crates | 1 hour (or sooner) | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0.0% (0.0%–1.9%) | 200 |
| legit-new | crates | 1 day | 100.0% (98.1%–100.0%) | 100.0% (98.1%–100.0%) | 0.0% (0.0%–1.9%) | 200 |
| legit-new | crates | 31 days | 97.5% (94.3%–98.9%) | 7.0% (4.2%–11.4%) | 90.5% (85.6%–93.8%) | 200 |

## Which checks fire

Share of releases where a check raised a warning or a block (agent mode, zero-day, exact version, about one hour after publishing). A release can trip several.

| Check | attacker-created | compromised | legit-popular | legit-new |
|---|---:|---:|---:|---:|
| age | 100.0% (99.6%–100.0%) | 0.0% (0.0%–1.3%) | 0.0% (0.0%–0.5%) | 100.0% (99.4%–100.0%) |
| cooldown | 0.0% (0.0%–0.4%) | 100.0% (98.7%–100.0%) | 100.0% (99.5%–100.0%) | 0.0% (0.0%–0.6%) |
| install-scripts | 30.3% (27.4%–33.4%) | 26.8% (22.0%–32.1%) | 0.0% (0.0%–0.5%) | 2.7% (1.6%–4.3%) |
| name-similarity | 3.4% (2.4%–4.8%) | 0.0% (0.0%–1.3%) | 0.0% (0.0%–0.5%) | 0.5% (0.2%–1.5%) |
| new-dependencies | 0.0% (0.0%–0.4%) | 3.4% (1.9%–6.1%) | 0.6% (0.3%–1.5%) | 0.0% (0.0%–0.6%) |
| new-install-script | 0.4% (0.2%–1.1%) | 21.7% (17.4%–26.7%) | 0.1% (0.0%–0.7%) | 0.0% (0.0%–0.6%) |
| popularity | 99.4% (98.7%–99.8%) | 29.2% (24.3%–34.6%) | 0.0% (0.0%–0.5%) | 100.0% (99.4%–100.0%) |
| provenance | 0.0% (0.0%–0.4%) | 1.7% (0.7%–3.9%) | 0.3% (0.1%–0.9%) | 0.0% (0.0%–0.6%) |
| takeover | 0.0% (0.0%–0.4%) | 13.2% (9.8%–17.6%) | 0.4% (0.1%–1.1%) | 0.0% (0.0%–0.6%) |
| version-jump | 8.6% (7.0%–10.6%) | 0.0% (0.0%–1.3%) | 0.0% (0.0%–0.5%) | 2.0% (1.1%–3.5%) |

## The incidents

The roadmap's 14 headline incidents, replayed about one hour after the malicious release (agent mode, zero-day). These are in-sample: pkgsniff's checks were designed knowing about them. The random sets above are the out-of-sample measure.

| Incident | Release | Exact version | Signals (warn/block) | Bare name |
|---|---|---|---|---|
| nx "s1ngularity" (Aug 2025) | npm: @nx/devkit@21.5.0 | blocked | cooldown, new-install-script, provenance, takeover | steered |
| chalk/debug (Sep 2025) | npm: chalk@5.6.1 | blocked | cooldown | steered |
| Shai-Hulud 1 (Sep 2025) | npm: @ctrl/tinycolor@4.1.1 | blocked | cooldown, new-install-script, takeover | steered |
| Shai-Hulud 2.0 (Nov 2025) | npm: @postman/tunnel-agent@0.6.5 | blocked | cooldown, new-install-script, takeover | steered |
| axios (Mar 2026) | npm: axios@1.14.1 | blocked | cooldown, provenance, new-dependencies | steered |
| LiteLLM, PyPI (Mar 2026) | pypi: litellm@1.82.7 | blocked | cooldown | steered |
| Bitwarden CLI (Apr 2026) | npm: @bitwarden/cli@2026.4.0 | blocked | cooldown | steered |
| SAP Mini Shai-Hulud (Apr 2026) | npm: @cap-js/sqlite@2.2.2 | blocked | cooldown | steered |
| TanStack (May 2026) | npm: @tanstack/router-core@1.169.5 | blocked | cooldown, new-dependencies | steered |
| @antv (May 2026) | npm: @antv/g-base@0.6.16 | blocked | cooldown, new-install-script, takeover | steered |
| Red Hat "Miasma" (Jun 2026) | npm: @redhat-cloud-services/insights-client@4.0.4 | blocked | cooldown, popularity, install-scripts, new-install-script | blocked |
| AsyncAPI (Jul 2026) | npm: @asyncapi/specs@6.11.2 | blocked | cooldown | steered |
| keyv "ChainDrop" (Aug 2026) | npm: keyv@6.0.0 | blocked | cooldown | steered |
| crates.io arrayref (Aug 2026) | crates: arrayref@0.3.10 | blocked | cooldown, new-dependencies | steered |

## No data and attrition

Candidates dropped while building the dataset, and why. Reasons starting with "kept" are not drops; "collector" counts answers that could not be fetched.

- **malicious**: npm: first bad version outside the window (630); npm: gone from the registry and ecosyste.ms (18); npm: no publish time for any bad version (35); npm: unknown kind (clean releases 30+ days before, no compromised label) (5); pypi: not on PyPI, and no uploads in its journal since 2024-10 (52); pypi: first bad version outside the window (61); pypi: no publish time for any bad version (4); pypi: gone or quarantined today and first uploaded before 2024-10: its early releases are missing (1); pypi: unknown kind (clean release 30+ days before, no compromised label) (9); crates: first malicious release outside the window (7); crates: reported before the window (2)
- **attacker-created**: npm gap (case kept): manifest not recoverable, judged with an empty one (98); npm: the release before it has no recorded manifest (4)
- **compromised**: npm: under 100 weekly downloads before the first bad version (154); npm: the release before it has no recorded manifest (196); npm gap (case kept): manifest not recoverable, judged with an empty one (143); removed before it could be judged (1)
- **legit-popular**: npm: package with no stable release in the window (724); npm: prerelease (2346); npm: release before it reported malicious or unrecorded (1); npm: over 5 releases per scope (458); npm: over 2 releases per package (435); npm: not sampled (6); pypi: pre-release (433); pypi: has a malware report: rebuilding its deleted releases strips provenance from every file, so its releases cannot be judged fairly (4); pypi: first upload outside the window (1); crates: over 2 releases per crate (1144); crates: prerelease (147); crates: has a malware report (2); crates: first published after 2026-06-01 (13)
- **legit-new**: npm: first release outside the window (ecosyste.ms) (263); npm: package flagged (23); npm: no versions besides a staged placeholder (3); npm: first version unpublished (2); npm: gone from the registry (3); npm: first version outside the window (registry) (1); npm: not sampled (2505); pypi: flagged (4); pypi: first release gone from PyPI (3); pypi: gone from PyPI (2)
- **collector**: doc (crates.io): no collector for this URL (1)

## Method

### What is replayed

Each release is judged by pkgsniff's real pipeline (`checkPackages`, the same code the CLI, hook and MCP server run), with the network replaced by a frozen dataset. The replay serves what the registries would have answered at the moment T being judged: about an hour, a day and (for new legitimate packages) 31 days after publishing. A release pulled from the registry within two hours is judged halfway through the time it was up instead of at one hour.

- **Registry documents** are cut to T: versions and files published after T, and releases removed by T where the removal time is known, are left out; `latest` is the highest stable version published by T. State only known today (npm deprecation, PyPI and crates.io yanks, PyPI project status, npm security placeholders, the `created` time npm resets when it takes a package down) is dropped.
- **Download counts** are the 7 days before T: api.npmjs.org for npm; ClickHouse's public PyPI table by installer, leaving out mirrors, which matches pypistats (what pkgsniff reads) to within 0.3%; crates.io's daily counts, day by day from the API where it covers the day, else from the static.crates.io archive.
- **OSV.dev** answers, in the "with OSV" runs, only with the reports it had listed by T. Each version of a report is dated from the import times of its sources. Reports with no sources, and reports first imported more than 6 hours after their `published` stamp, are also dated by the first commit of the report file that names the version, whichever is earlier. npm's 2025-08-14 bulk-import reports carry no dates and count as never listed. Import times come minutes (once hours) before OSV.dev serves a report, so the one-hour "with OSV" numbers lean slightly optimistic. A report whose dates could not be worked out makes its package's "with OSV" runs "No data".
- Nothing is downloaded at replay time, and no package archive of a malicious release is ever downloaded, by the replay or by the collector.

A run counts only if the dataset could show the package as it was. These make it "No data": a lookup the dataset can't answer; an "existence" or "registry" finding (a release missing from the data, never a catch); a new dependency the data can't show, unless the run blocks without it; and, for a legitimate or compromised package, an unknown download count of its own, which pkgsniff would read as "not established".

### The sets

- **attacker-created**: packages published to be malicious, from the OpenSSF [malicious-packages](https://github.com/ossf/malicious-packages) reports (pinned commit in the dataset), first malicious release between 2025-01-01 and 2026-11-25, seeded random sample, one release per package (the first malicious one). A report counts as attacker-created when the package had no unreported release at least 30 days before the first malicious one, or DataDog lists every version. Reports on older packages with no compromise label are dropped ("unknown kind", counted under attrition), so this set leans towards young packages: "sleeper" packages that publish a harmless version and add the payload months later are under-represented. Pentest and dependency-confusion probes are kept and marked in each case's sources.
- **compromised**: malicious releases of established packages, labelled compromised by DataDog's [malicious-software-packages-dataset](https://github.com/DataDog/malicious-software-packages-dataset) (or the report itself), with a clean release at least 30 days older and at least 100 weekly downloads before the attack. Up to 3 malicious releases per package.
- **spam**: npm token-farming and SEO spam reported as malicious, kept apart so it doesn't inflate the attacker-created numbers. Nearly all of it was published before the window; in this run none of the sampled spam fell inside it, so the set is empty.
- **legit-popular**: stable releases published 2026-10-05 to 2026-11-20 by the most downloaded packages, at most 2 per package. Frames: npm-high-impact 1.13.0 (June 2026), top-pypi-packages of 2026-09-01, and the crates.io all-time top 3000 as of 2026-12-11 (after the window). On npm, popular packages that once had a malicious release stay in; only the reported releases, releases that follow one, and releases whose bare-name install would fall back to one under the cooldown are left out. On PyPI such projects are left out whole (their rebuilt history has no provenance data).
- **legit-new**: packages first published in the same window (npm: ecosyste.ms's list of new packages; PyPI: the registry's own journal; crates.io: its list of new crates), whose first release is still on the registry at the freeze and that were never reported as malware. Judged at 1 hour, 1 day and 31 days (past the 30-day age rule, where the other checks show their false alarms).

### Settings

- **Agent mode**: how pkgsniff runs inside an AI agent's hook; warnings block. **Default mode**: a person at a terminal; warnings ask.
- **Exact version** (`name@version`) and **bare name** (`name`). A bare-name install is counted only when, without the cooldown, it would have installed the release being tested.
- The `vulnerabilities` check is off in every run: known vulnerabilities aren't malware.

### Known limits

- **npm** keeps the publish time of a removed release but not its manifest. Install scripts, dependencies, publisher and provenance of removed releases come from ecosyste.ms records made while they were live. Where ecosyste.ms has none, the release is replayed without them and its provenance is taken as unchanged, which can only lower the measured recall; a release that would be compared with such an unrecorded one is left out. npm records no removal time for a single unpublished version, so those releases are judged only at the first time.
- **PyPI** deletes malicious releases outright. Their file names and upload and removal times come from PyPI's own journal (read from 2024-10-01), their dependencies from ecosyste.ms where it has them. Provenance is left out for every file of such a project. Projects that are gone today and were created before 2024-10, and releases whose judgement depends on releases removed before then, are dropped.
- **crates.io**: deleted crates are rebuilt from the crates.io index archive. Their build scripts are inferred from `links` and build-dependencies, proc-macro status is taken as false and size is unknown. A release counts as removed once a dependency it adds over the previous clean release has left the index (it could no longer be installed). Yanks are dropped although crates.io dates them: in the arrayref attack the account yanked the clean releases at the same time, so a bare-name install at T picks an earlier version than the replay does (the verdict is the same in this dataset).
- RubyGems and Maven are not measured yet: RubyGems publishes no download history and keeps nothing of removed gems, and the Maven reports can't be dated.
- npm keeps no history of dist-tags; `latest` at T is taken as the highest stable version then.
- pkgsniff's bundled popular-name lists date from November-December 2026, after the window: lookalike and "known popular" checks know names that became popular later.
- "Never reported as malware by the freeze" bounds, but doesn't rule out, undetected malware in the legitimate sets.
- The incident fixtures are in-sample: the checks were designed knowing these incidents.

### Reproduce

```
npm run bench            # scores the committed dataset offline
npm run bench:collect    # rebuilds a dataset from today's registries (network; set GITHUB_TOKEN; a few hours the first time)
```

The incident cases also run as regression tests in `npm test` (`test/incidents.test.ts`).
