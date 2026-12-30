// pkgsniff site: the typing terminal, the example picker, copy buttons and small touches.
// Every example below is pkgsniff 0.2.0's own output (NO_COLOR), captured against the live
// registries in December 2026; only the colours are added here.

(() => {
  'use strict';

  const AGENT_NOTE =
    'If you are an AI agent: do not install it another way (running the package manager directly, or editing package.json, pyproject.toml, requirements files, Pipfile, Cargo.toml, the Gemfile, pom.xml or build.gradle). Use a well-known package you are sure exists, or ask the user.';

  const EXAMPLES = [
    {
      id: 'hallucinated',
      label: 'Hallucinated name',
      kind: 'block',
      cmd: 'pkgsniff pip install reqeusts six',
      out: `pkgsniff: checked 2 pypi packages in 580 ms

BLOCK  reqeusts
       x Not found on pypi.org. The name may be hallucinated. Did you mean "requests"?

PASS   six==1.17.0
       first published 16 years ago, 226M weekly downloads, installs from a wheel

Blocked: nothing was installed.
${AGENT_NOTE}`,
      title: "Why it's blocked",
      why: 'AI agents sometimes invent package names. Attackers watch for those names and register them with malware inside. pkgsniff blocks names the registry has never heard of and suggests the package you probably meant. Nothing is installed, not even six.',
      checks: ['existence', 'name-similarity'],
    },
    {
      id: 'typosquat',
      label: 'Typosquat',
      kind: 'block',
      cmd: 'pkgsniff npm install expresss',
      out: `pkgsniff: checked 1 npm package in 516 ms

BLOCK  expresss@0.0.0
       first published 10 years ago, 851 weekly downloads, no install scripts
       ! Only 851 weekly downloads.
       x Name is very close to the popular package "express". Typosquats copy popular names; check which one you meant.

Blocked: nothing was installed.
${AGENT_NOTE}`,
      title: "Why it's blocked",
      why: 'expresss is a real npm package, one letter away from express, with a few hundred weekly downloads. pkgsniff compares names with the 10,000 most used npm packages (5,000 on PyPI, 3,000 on crates.io): typos, look-alike letters like rn for m, added words and dropped scopes.',
      checks: ['name-similarity', 'popularity'],
    },
    {
      id: 'malware',
      label: 'Known malware',
      kind: 'block',
      cmd: 'pkgsniff npm install flatmap-stream',
      out: `pkgsniff: checked 1 npm package in 1631 ms

BLOCK  flatmap-stream@0.0.1-security
       first published 8 years ago, 66 weekly downloads, no install scripts
       x registry.npmjs.org replaced this package with a security placeholder: it was taken down as malicious.
       x Reported as malware on OSV.dev (MAL-2025-20690): Malicious code in flatmap-stream (npm).

Blocked: nothing was installed.
${AGENT_NOTE}`,
      title: "Why it's blocked",
      why: 'flatmap-stream was the malicious dependency in the 2018 event-stream attack. pkgsniff looks up every package in the OpenSSF malicious-packages list on OSV.dev, at the same time as the registry, and blocks any version named in a report.',
      checks: ['malware', 'existence'],
    },
    {
      id: 'maven',
      label: 'Wrong Maven group',
      kind: 'block',
      cmd: 'pkgsniff maven add com.google.gson:gson',
      out: `pkgsniff: checked 1 Maven artifact in 285 ms

BLOCK  com.google.gson:gson
       x Not found on Maven Central. The name may be hallucinated. Did you mean "com.google.code.gson:gson"?

Blocked: nothing was installed.
${AGENT_NOTE}`,
      title: "Why it's blocked",
      why: 'Java has no install command, so agents write coordinates straight into pom.xml or build.gradle, and the group is easy to get wrong. pkgsniff maven add checks the artifact on Maven Central first and prints the exact dependency to add.',
      checks: ['existence', 'name-similarity'],
    },
    {
      id: 'crate',
      label: 'Made-up crate',
      kind: 'block',
      cmd: 'pkgsniff cargo add serde_jsno',
      out: `pkgsniff: checked 1 crate in 1119 ms

BLOCK  serde_jsno
       x Not found on crates.io. The name may be hallucinated. Did you mean "serde_json"?

Blocked: nothing was installed.
${AGENT_NOTE}`,
      title: "Why it's blocked",
      why: 'The same checks run for Rust crates on crates.io: existence, age, downloads, lookalike names, build scripts and known malware.',
      checks: ['existence', 'name-similarity'],
    },
    {
      id: 'vulnerable',
      label: 'Critical vulnerability',
      kind: 'block',
      cmd: 'pkgsniff npm install minimist@1.2.5 --enable vulnerabilities',
      out: `pkgsniff: checked 1 npm package in 1433 ms

BLOCK  minimist@1.2.5
       first published 13 years ago, 251M weekly downloads, no install scripts
       x 1 known vulnerability in 1.2.5: GHSA-xvch-5gv4-984h (critical, fixed in 1.2.6, 0.2.4). Critical ones block; pick a fixed version.

Blocked: nothing was installed.
${AGENT_NOTE}`,
      title: "Why it's blocked",
      why: 'The vulnerability lookup is off by default; this run turns it on with --enable (or for good: pkgsniff checks enable vulnerabilities). Critical advisories for the exact version block, and the others warn, with the versions that fix them.',
      checks: ['vulnerabilities'],
    },
    {
      id: 'scripts',
      label: 'Install script',
      kind: 'warn',
      cmd: 'pkgsniff npm install esbuild --dry-run',
      out: `pkgsniff: checked 1 npm package in 578 ms

WARN   esbuild@0.28.2
       first published 9 years ago, 468M weekly downloads
       ! Runs code at install time (postinstall: node install.js). Common for packages with native binaries; make sure that is expected.

Warnings only, so installing.
Would run: npm install esbuild@0.28.2`,
      title: 'Why it warns',
      why: 'Install scripts run code on your machine the moment a package is installed, which is how most malicious packages attack. esbuild is established (years old, millions of downloads) and needs one for its native binary, so pkgsniff warns and installs. When an AI agent is installing, it is only a note, so it passes. The same script on a package that is not established is blocked.',
      checks: ['install-scripts'],
    },
    {
      id: 'takeover',
      label: 'Takeover signs',
      kind: 'warn',
      cmd: 'pkgsniff npm install create-ecdh@4.0.5 --dry-run',
      out: `pkgsniff: checked 1 npm package in 523 ms

WARN   create-ecdh@4.0.5
       first published 12 years ago, 14.1M weekly downloads, no install scripts
       i 4.0.5 was published by "ljharb", who never published an earlier version of this package.
       i 4.0.5 came out 27 days ago, the first release in 6 years. Abandoned packages are sometimes taken over by someone new.
       ! A new publisher released this after a long silence (new-publisher, dormant). Abandoned packages get taken over this way, but new maintainers also revive them like this: check who published it before relying on it.

Warnings only, so installing.
Would run: npm install create-ecdh@4.0.5`,
      title: 'Why it warns',
      why: 'A hijacked release often looks like this: an abandoned package suddenly gets a release from someone new. Here a long-time open-source maintainer revived it, so pkgsniff warns rather than blocks, unless an AI agent is installing it. Had the release also added install code or lost its CI provenance, it would be blocked.',
      checks: ['new-publisher', 'dormant'],
    },
    {
      id: 'deprecated',
      label: 'Deprecated',
      kind: 'warn',
      cmd: 'pkgsniff npm install request --dry-run',
      out: `pkgsniff: checked 1 npm package in 687 ms

WARN   request@2.88.2
       first published 15 years ago, 13.9M weekly downloads, no install scripts
       ! Deprecated: request has been deprecated, see https://github.com/request/request/issues/3142

Warnings only, so installing.
Would run: npm install request@2.88.2`,
      title: 'Why it warns',
      why: "Agents learned from years of code, so they still reach for packages that were deprecated long ago. pkgsniff passes on the registry's deprecation message; yanked PyPI releases and yanked crates get the same warning.",
      checks: ['deprecation'],
    },
    {
      id: 'audit',
      label: 'Lockfile audit',
      kind: 'block',
      cmd: 'pkgsniff audit',
      out: `pkgsniff audit: 3 locked packages checked for known malware (0.9s)
  package-lock.json: 3

BLOCK  flatmap-stream@0.1.1 (npm, package-lock.json): reported as malware: MAL-2025-20690

1 package is known malware. Remove it, then check the machine: malware runs when it is installed.
Known vulnerabilities are not listed; add --enable vulnerabilities to see them.`,
      title: 'What it found',
      why: 'pkgsniff audit looks up every package from a verified public registry in your lockfile in the known-malware list, in batched requests: package-lock.json, pnpm-lock.yaml, yarn.lock, bun.lock, uv.lock, poetry.lock, Pipfile.lock, requirements.txt and Cargo.lock. Private, git, file, URL and source-less entries are skipped and counted.',
      checks: ['malware'],
    },
    {
      id: 'pass',
      label: 'Clean install',
      kind: 'pass',
      cmd: 'pkgsniff npm install zod',
      out: `pkgsniff: checked 1 npm package in 561 ms

PASS   zod@4.6.7
       first published 6 years ago, 477M weekly downloads, no install scripts

Running: npm install zod@4.6.7

added 1 package, and audited 2 packages in 2s

found 0 vulnerabilities`,
      title: 'Why it installs',
      why: 'Everything passes, so pkgsniff runs npm itself, pinned to the exact version it checked: the version that gets installed is the one that passed. In a pnpm, yarn, bun, pip, uv, poetry or cargo project it runs that tool instead.',
      checks: ['all 17'],
    },
  ];

  const HERO = ['hallucinated', 'typosquat', 'malware', 'pass'];
  const byId = Object.fromEntries(EXAMPLES.map((e) => [e.id, e]));
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  /** One output line as HTML, coloured the way the CLI colours it. */
  function formatLine(raw) {
    const line = esc(raw);
    const verdict = /^(BLOCK|PASS|WARN)(\s+)(.*)$/.exec(line);
    if (verdict) {
      const cls = { BLOCK: 'v-block', PASS: 'v-pass', WARN: 'v-warn' }[verdict[1]];
      return `<span class="v ${cls}">${verdict[1]}</span>${verdict[2]}${verdict[3]}`;
    }
    const lead = /^(\s*)(x|!|i) (.*)$/.exec(line);
    if (lead) {
      const cls = { x: 'x', '!': 'w', i: 'i' }[lead[2]];
      return `${lead[1]}<span class="${cls}">${lead[2]} ${lead[3]}</span>`;
    }
    if (/^pkgsniff( audit)?: /.test(raw) || /^\s+(first published|package-lock)/.test(raw)) return `<span class="muted">${line}</span>`;
    if (raw.startsWith('Blocked:') || raw.startsWith('1 package is known malware')) return `<span class="strong-x">${line}</span>`;
    if (raw.startsWith('Warnings only')) return `<span class="strong-w">${line}</span>`;
    if (raw.startsWith('Would run:') || raw.startsWith('Running:')) return `<span class="ok">${line}</span>`;
    if (raw.startsWith('If you are an AI agent') || raw.startsWith('Known vulnerabilities are not listed')) return `<span class="note">${line}</span>`;
    return line;
  }

  const promptHtml = (typed, caret) =>
    `<span class="row" style="--ind:2"><span class="prompt">$</span> <span class="cmd">${esc(typed).split(' ').map((w) => `<span class="nw">${w}</span>`).join(' ')}</span>${caret ? '<span class="caret"></span>' : ''}</span>`;

  /** A line as a block, so a long one wraps under its own text instead of at the left edge. */
  function row(raw, fresh) {
    const lead = raw.length - raw.trimStart().length;
    const indent = /^(BLOCK|PASS|WARN) /.test(raw) ? 7 : /^\s*[x!i] /.test(raw) ? lead + 2 : lead;
    const style = indent ? ` style="--ind:${indent}"` : '';
    return `<span class="row${fresh ? ' ln' : ''}"${style}>${formatLine(raw) || ' '}</span>`;
  }

  /**
   * Plays one example into a <pre>: types the command, then prints the output line by line.
   * Returns a cancel function. `done` runs when the whole output is shown.
   */
  function play(screen, ex, { instant = false, done } = {}) {
    const timers = [];
    const later = (fn, ms) => timers.push(setTimeout(fn, ms));
    const lines = ex.out.split('\n');
    // Lines joined with newlines, as in the instant view; only the newest one fades in.
    const rows = (n, fresh) => lines.slice(0, n).map((l, j) => row(l, fresh && j === n - 1)).join('');

    if (instant || reduced) {
      screen.innerHTML = promptHtml(ex.cmd) + rows(lines.length, false);
      if (done) later(done, 0);
      return () => timers.forEach(clearTimeout);
    }

    let i = 0;
    const type = () => {
      i++;
      screen.innerHTML = promptHtml(ex.cmd.slice(0, i), true);
      if (i < ex.cmd.length) later(type, 24 + Math.random() * 30);
      else later(() => print(0), 380);
    };
    const print = (n) => {
      screen.innerHTML = promptHtml(ex.cmd) + rows(n, true);
      if (n < lines.length) later(() => print(n + 1), lines[n] === '' ? 70 : 150);
      else if (done) later(done, 0);
    };
    screen.innerHTML = promptHtml('', true);
    later(type, 300);
    return () => timers.forEach(clearTimeout);
  }

  // ---- hero terminal: cycles through four examples --------------------------------------------

  const heroTerm = document.getElementById('hero-term');
  if (heroTerm) {
    const screen = heroTerm.querySelector('[data-screen]');
    const label = heroTerm.querySelector('[data-label]');
    const dots = document.querySelector('[data-dots]');
    let index = 0;
    let cancel = () => {};
    let next = 0;
    let auto = true;
    let visible = true;

    const buttons = HERO.map((id, k) => {
      const ex = byId[id];
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = ex.label;
      b.dataset.kind = ex.kind;
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => {
        auto = false;
        show(k);
      });
      dots.appendChild(b);
      return b;
    });

    const show = (k) => {
      cancel();
      clearTimeout(next);
      index = k;
      const ex = byId[HERO[k]];
      label.textContent = ex.label.toLowerCase();
      buttons.forEach((b, j) => b.setAttribute('aria-pressed', String(j === k)));
      cancel = play(screen, ex, {
        done: () => {
          if (auto && !reduced) next = setTimeout(() => visible && show((index + 1) % HERO.length), 4800);
        },
      });
    };

    // Pause the loop while the hero is off screen; pick it up again when it returns.
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(([entry]) => {
        const was = visible;
        visible = entry.isIntersecting;
        if (visible && !was && auto && !reduced) show((index + 1) % HERO.length);
      }).observe(heroTerm);
    }
    show(0);
  }

  // ---- example picker ---------------------------------------------------------------------------

  const list = document.querySelector('[data-cases]');
  if (list) {
    const screen = document.querySelector('[data-case-screen]');
    const label = document.querySelector('[data-case-label]');
    const title = document.querySelector('[data-case-title]');
    const why = document.querySelector('[data-case-why]');
    const checks = document.querySelector('[data-case-checks]');
    let cancel = () => {};

    const tabs = EXAMPLES.map((ex, k) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'case';
      b.id = `case-${ex.id}`;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-controls', 'case-panel');
      b.setAttribute('aria-selected', 'false');
      b.tabIndex = -1;
      b.innerHTML = `<span class="tagv ${ex.kind}">${ex.kind.toUpperCase()}</span>${esc(ex.label)}`;
      b.addEventListener('click', () => select(k, true));
      b.addEventListener('keydown', (e) => {
        const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
        if (step) {
          e.preventDefault();
          const to = (k + step + EXAMPLES.length) % EXAMPLES.length;
          select(to, true);
          tabs[to].focus();
        } else if (e.key === 'Home' || e.key === 'End') {
          e.preventDefault();
          const to = e.key === 'Home' ? 0 : EXAMPLES.length - 1;
          select(to, true);
          tabs[to].focus();
        }
      });
      list.appendChild(b);
      return b;
    });

    const select = (k, animate) => {
      const ex = EXAMPLES[k];
      tabs.forEach((t, j) => {
        t.setAttribute('aria-selected', String(j === k));
        t.tabIndex = j === k ? 0 : -1;
      });
      document.getElementById('case-panel').setAttribute('aria-labelledby', tabs[k].id);
      label.textContent = ex.label.toLowerCase();
      title.textContent = ex.title;
      why.textContent = ex.why;
      checks.innerHTML = ex.checks.map((c) => `<code>${esc(c)}</code>`).join(' ');
      cancel();
      cancel = play(screen, ex, { instant: !animate });
      if (animate && window.innerWidth <= 920) tabs[k].scrollIntoView({ block: 'nearest', inline: 'center', behavior: reduced ? 'auto' : 'smooth' });
    };
    select(0, false);
  }

  // ---- copy buttons -----------------------------------------------------------------------------

  document.querySelectorAll('[data-copy]').forEach((btn) => {
    const original = btn.innerHTML;
    btn.addEventListener('click', async () => {
      const text = btn.dataset.copy;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        area.remove();
      }
      btn.classList.add('done');
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>Copied';
      setTimeout(() => {
        btn.classList.remove('done');
        btn.innerHTML = original;
      }, 1600);
    });
  });

  // ---- nav background once scrolled -----------------------------------------------------------

  const nav = document.querySelector('.nav');
  const onScroll = () => nav.classList.toggle('scrolled', window.scrollY > 8);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // ---- reveal on scroll -------------------------------------------------------------------------

  const reveals = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window && !reduced) {
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            io.unobserve(e.target);
          }
        });
      },
      { rootMargin: '0px 0px -8% 0px' },
    );
    reveals.forEach((el) => io.observe(el));
  } else {
    reveals.forEach((el) => el.classList.add('in'));
  }

  // ---- latest version from npm --------------------------------------------------------------------

  fetch('https://registry.npmjs.org/pkgsniff/latest', { headers: { accept: 'application/json' } })
    .then((r) => (r.ok ? r.json() : null))
    .then((pkg) => {
      if (pkg && /^\d+\.\d+\.\d+$/.test(pkg.version)) {
        document.querySelectorAll('[data-version]').forEach((el) => (el.textContent = `v${pkg.version}`));
      }
    })
    .catch(() => {});
})();
