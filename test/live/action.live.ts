// Live test of the GitHub Action's script: it must install pkgsniff from public npm even when
// the pull request's .npmrc and the npm environment point at another registry. Needs bash,
// git and the network; the registry 127.0.0.1:9 refuses every connection.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../..', import.meta.url)).replace(/\\/g, '/');
const noBash = spawnSync('bash', ['-c', 'true']).status !== 0;

it.skipIf(noBash)("installs pkgsniff from public npm, whatever the project's .npmrc says", () => {
  const dir = mkdtempSync(join(tmpdir(), 'pkgsniff-action-'));
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' }).stdout.trim();
  try {
    git('init', '-q');
    writeFileSync(join(dir, 'package.json'), '{"name":"p","version":"1.0.0","dependencies":{}}\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, '.npmrc'), 'registry=https://127.0.0.1:9/\n');
    writeFileSync(join(dir, 'package.json'), '{"name":"p","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n');
    git('add', '.');
    git('commit', '-qm', 'change');

    const { GITHUB_ACTIONS, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, ...env } = process.env;
    const run = spawnSync('bash', [`${repo}scripts/github-action.sh`], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...env,
        GITHUB_ACTION_PATH: repo,
        PKGSNIFF_VERSION: 'latest',
        PKGSNIFF_BASE: base,
        PKGSNIFF_AUDIT: 'false',
        npm_config_registry: 'https://127.0.0.1:9/',
        NPM_CONFIG_REGISTRY: 'https://127.0.0.1:9/',
      },
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('1 dependency added since');
    expect(run.stdout).toContain('left-pad@1.3.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
