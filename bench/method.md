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
