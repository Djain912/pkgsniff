# Cache and performance

## Cache

Registry answers are saved so repeat checks don't wait on the network:

| Saved | Used without asking the registry for |
|---|---|
| A package's versions, publish times, install scripts or wheels, deprecations | 24 hours |
| Whether a crate version has a build script or proc macro | For good (published versions never change) |
| The installed `rustc` version | 1 hour |
| Which groups Google's Maven repository serves | 24 hours |
| The list of the 15,000 most downloaded PyPI projects | 24 hours |
| Weekly downloads | 24 hours (10 minutes when the count couldn't be fetched) |
| "This name doesn't exist" | 1 hour, so a package you just published shows up soon |
| OSV.dev's list of advisories for a package (the `malware` and `vulnerabilities` checks) | 6 hours, since new malware reports come in all the time |
| An OSV.dev malware report, or a package's vulnerability details | 24 hours (the list above decides whether they are needed) |
| A PyPI release's dependencies (`new-dependencies`, `dependencies`) | For good |

After that, pkgsniff asks the registry whether the package changed, using the saved ETag. npm, PyPI and the crates.io index answer "not modified" in tens of milliseconds instead of resending the data. If you ask for a version the saved copy doesn't have yet (just released), pkgsniff asks the registry straight away instead of reporting it missing. Registry errors are never saved.

**Why a day-old copy is safe.** pkgsniff never installs a version less than 72 hours old unless you pin it exactly, so a version published after the copy was saved would have been held back anyway. And installs always use the exact version that was checked.

Only what the checks need is kept: `typescript`'s 16 MB of registry data becomes a 286 KB entry.

| System | Cache folder |
|---|---|
| Windows | `%LOCALAPPDATA%\pkgsniff` |
| macOS | `~/Library/Caches/pkgsniff` |
| Linux | `~/.cache/pkgsniff` (or `$XDG_CACHE_HOME/pkgsniff`) |
| Any | `PKGSNIFF_CACHE_DIR`, if set |

```sh
pkgsniff cache dir      # where it is
pkgsniff cache clear    # delete the saved entries
```

`--no-cache` skips the saved answers for one run. Entries not written for 30 days are deleted (checked at most once a day), so the folder doesn't keep growing.

## Speed

Time for the whole command (`pkgsniff <pm> check <package>`), measured on Windows against the public registries. Node's own startup is about 65 ms of it. Most of the rest of a first check is waiting for the registry and OSV.dev.

### What the checks cost

Most checks read data the registry lookup already returned, and cost nothing you can measure. Three ask for more:

| Check | Cost |
|---|---|
| `malware` (on) | One request to OSV.dev, sent at the same time as the registry's. OSV.dev takes about 0.5 s to answer, usually longer than the registry, so a first check takes **0.4–0.55 s longer** than without it. The answer is kept for 6 hours; within that, a check costs nothing extra. |
| `new-dependencies` (on) | Nothing, unless this version adds dependencies the one before didn't have. Then one lookup per added dependency, at the same time. |
| `dependencies` / `--deep` (off) | One lookup per direct dependency, 8 at a time: 0.2–0.6 s on a first check, ~0 from the cache. |
| `vulnerabilities` (off) | One more OSV.dev request, only for packages that have advisories. |
| `name-similarity` | CPU only: ~45 ms the first time the long lists are needed in a run, then ~2 ms a name. The long lists are only used for packages with under 10k weekly downloads. |

Measured first checks (median of 7 runs, empty cache):

| Package | Before 0.2.0 | 0.2.0 | 0.2.0 with `malware` off |
|---|---|---|---|
| `is-number` (npm) | 350 ms | 770 ms | 310 ms |
| `requests` (PyPI) | 370 ms | 930 ms | 370 ms |
| `serde` (crates.io) | 470 ms | 860 ms | 420 ms |

From the cache, 0.2.0 takes the same ~0.2–0.25 s as before. For the fastest first checks, turn the malware lookup off and run `pkgsniff audit` now and then instead:

```sh
pkgsniff checks disable malware --global
```

The table below was measured before 0.2.0, without the OSV.dev lookup. With it, add 0.4–0.55 s to a first check, and to a check 6 to 24 hours later (the registry's answer is still saved then, but OSV.dev is asked again).

| Case | First check | Again within 24 hours | Again after 24 hours |
|---|---|---|---|
| Small npm package (`is-number`) | ~0.4 s | ~0.2 s | ~0.35 s |
| Big npm package (`react` 7 MB, `typescript` 16 MB of registry data) | 0.7–1.3 s | ~0.2–0.25 s | ~0.35–0.7 s |
| Popular PyPI package (`requests`, `six`) | ~0.4 s | ~0.25 s | ~0.4 s |
| Other PyPI package (not in the top 15,000) | ~0.9–1.4 s (pypistats.org is the slow part) | ~0.2 s | ~1 s |
| One of the 400 most downloaded crates (`serde`, `tokio`) | 0.45–0.8 s (the crate's archive is read once per version) | ~0.18 s | ~0.35–0.4 s |
| Other crate (`ferroid`) | ~1.1–1.3 s (crates.io's API is the slow part) | ~0.16 s | 0.5–1.2 s |
| Huge crate (`windows`, a 9 MB archive) | ~3.5 s, once per version | ~0.16 s | |
| Maven artifact (`guava`, `androidx.core`) | 0.4–0.8 s | ~0.15 s | ~0.4–0.8 s |
| Name that doesn't exist | ~0.3–0.6 s | ~0.15–0.25 s (for 1 hour) | the same as the first check |

After 24 hours the registry only has to confirm nothing changed. Download counts are asked for again, though, so that column depends on each registry's download statistics. Outside a virtualenv, a PyPI check waits for Python to report its version (~0.1 s), which is why it is a little slower than the others from the cache.

What makes a first check slow is the network: the size of the registry's answer (npm sends every version's metadata) and how quickly each service answers from where you are. pkgsniff keeps its own overhead small:
- It loads only the code the command needs.
- It makes requests with Node's `https` module rather than `fetch`. On Windows, `fetch` adds ~70 ms before the first request and ~200 ms before the process can exit.
- It sends independent requests at the same time, including the one to OSV.dev.
- It loads the long lists of popular names only when a package has few downloads.
- It exits as soon as the report is written.

The Claude Code hook's own costs are in [agents.md](agents.md#the-hook).
