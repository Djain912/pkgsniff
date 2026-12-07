import { describe, expect, it } from 'vitest';
import { decideClaudeHook } from '../src/hook/claude.js';
import { mightInstall } from '../src/hook/prefilter.js';
import { findRawInstalls, splitCommands } from '../src/hook/raw-installs.js';

const hookEvent = (command: string, description = '') =>
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description } });

/** The suggestions for a command the hook blocks; also checks the cheap pre-check lets it through. */
const suggestions = (cmd: string) => {
  expect(mightInstall(hookEvent(cmd)), `pre-check skipped: ${cmd}`).toBe(true);
  return findRawInstalls(cmd).map((r) => r.suggestion);
};

describe('splitCommands', () => {
  it('splits on shell operators and respects quotes', () => {
    expect(splitCommands(`cd web && npm i "left pad" 'a;b' || echo fail; ls | wc -l`)).toEqual([
      ['cd', 'web'],
      ['npm', 'i', 'left pad', 'a;b'],
      ['echo', 'fail'],
      ['ls'],
      ['wc', '-l'],
    ]);
  });

  it('drops redirections and their targets', () => {
    expect(splitCommands('npm install axios > log.txt 2>&1')).toEqual([['npm', 'install', 'axios']]);
    expect(splitCommands('npm install axios &>/dev/null')).toEqual([['npm', 'install', 'axios']]);
  });

  it('splits subshells and line continuations', () => {
    expect(splitCommands('(cd a && npm i x)\nnpm \\\n  test')).toEqual([['cd', 'a'], ['npm', 'i', 'x'], ['npm', 'test']]);
  });
});

describe('findRawInstalls', () => {
  it.each([
    ['npm install axios', 'pkgsniff npm install axios'],
    ['npm i -D zod vitest', 'pkgsniff npm install -D zod vitest'],
    ['npm add react@^19', 'pkgsniff npm install react@^19'],
    ['npm --prefix web install axios', 'pkgsniff npm install --prefix web axios'],
    ['npm install -g typescript', 'pkgsniff npm install -g typescript'],
    ['pnpm add zod', 'pkgsniff pnpm add zod'],
    ['pnpm --filter web add -D zod', 'pkgsniff pnpm add --filter web -D zod'],
    ['pnpm i zod', 'pkgsniff pnpm add zod'],
    ['yarn add @types/node', 'pkgsniff yarn add @types/node'],
    ['yarn workspace web add zod', 'pkgsniff yarn add zod'],
    ['yarn global add serve', 'pkgsniff yarn add serve'],
    ['bun add hono', 'pkgsniff bun add hono'],
    ['bun a hono', 'pkgsniff bun add hono'],
    ['sudo npm i -g pm2', 'pkgsniff npm install -g pm2'],
    ['NODE_ENV=dev npm install x', 'pkgsniff npm install x'],
    ['C:\\nodejs\\npm.cmd install axios', 'pkgsniff npm install axios'],
    ['& npm install axios', 'pkgsniff npm install axios'],
    ["npm i 'lodash@>=4 <5'", "pkgsniff npm install 'lodash@>=4 <5'"],
    ['npm it zod', 'pkgsniff npm install zod'],
    ['corepack pnpm add zod', 'pkgsniff pnpm add zod'],
    ['pnpm add -w zod', 'pkgsniff pnpm add -w zod'],
    ['pnpm add -D -w vitest', 'pkgsniff pnpm add -D -w vitest'],
    ['pnpm -w add zod', 'pkgsniff pnpm add -w zod'],
    ['yarn add -C zod', 'pkgsniff yarn add -C zod'],
    ['npm install `\nzod', 'pkgsniff npm install zod'],
    ['npm install `\r\n  -D zod', 'pkgsniff npm install -D zod'],
    // Specs pkgsniff can't read but that still come from the registry are blocked, not let through.
    ['npm install lodash-es@npm:lodash', 'pkgsniff npm install lodash-es@npm:lodash'],
  ])('flags %s', (command, suggestion) => {
    expect(suggestions(command)).toEqual([suggestion]);
  });

  it.each([
    ['pip install requests', 'pkgsniff pip install requests'],
    ['pip3 install -U httpx', 'pkgsniff pip install -U httpx'],
    ['python -m pip install "requests>=2,<3"', "pkgsniff pip install 'requests>=2,<3'"],
    ['python3.12 -m pip install --user rich', 'pkgsniff pip install --user rich'],
    ['py -3.12 -m pip install numpy', 'pkgsniff pip install numpy'],
    ['.venv/bin/python -m pip install flask', 'pkgsniff pip install flask'],
    ['C:\\proj\\.venv\\Scripts\\pip.exe install flask', 'pkgsniff pip install flask'],
    ['pip install -r requirements.txt requests', 'pkgsniff pip install -r requirements.txt requests'],
    ['uv add httpx', 'pkgsniff uv add httpx'],
    ['uv add --dev pytest', 'pkgsniff uv add --dev pytest'],
    ['uv --directory api add httpx', 'pkgsniff uv add --directory api httpx'],
    ['uv pip install httpx', 'pkgsniff uv pip install httpx'],
    ['python -m uv pip install httpx', 'pkgsniff uv pip install httpx'],
    ['poetry add --group dev pytest', 'pkgsniff poetry add --group dev pytest'],
    ['poetry run pip install requests', 'pkgsniff pip install requests'],
    ['poetry -C api run python -m pip install requests', 'pkgsniff pip install requests'],
    ['uv run pip install requests', 'pkgsniff pip install requests'],
    ['uv run --with rich python -m pip install requests', 'pkgsniff pip install requests'],
    ['uv run -m pip install requests', 'pkgsniff pip install requests'],
    ['pipenv run pip install requests', 'pkgsniff pip install requests'],
    ['pdm run python -m pip install requests', 'pkgsniff pip install requests'],
    ['uv add run', 'pkgsniff uv add run'],
    [`pip install "requests; python_version>'3'"`, `pkgsniff pip install 'requests; python_version>''3'''`],
  ])('flags Python install %s', (command, suggestion) => {
    expect(suggestions(command)).toEqual([suggestion]);
  });

  it.each([
    'pip install -r requirements.txt',
    'pip install -e .',
    'pip install .',
    'pip install ./dist/pkg-1.0-py3-none-any.whl',
    'pip install git+https://github.com/psf/requests',
    'pip list',
    'pip check',
    'pip uninstall requests',
    'python -m pytest',
    'python -c "import pip; pip.main([\'install\', \'x\'])"',
    'python script.py install requests',
    'uv sync',
    'uv run pytest',
    'uv pip install -r requirements.txt',
    'poetry install',
    'poetry run pytest',
    'poetry run python script.py install requests',
    'uv run --with pip pytest',
    'uv run python -m pytest',
    'pkgsniff pip install requests',
  ])('leaves Python command %s alone', (command) => {
    expect(findRawInstalls(command)).toEqual([]);
  });

  it.each([
    ['cargo add serde', 'pkgsniff cargo add serde'],
    ['cargo add serde serde_json -F serde/derive', 'pkgsniff cargo add -F serde/derive serde serde_json'],
    ['cargo +nightly add tokio --features full', 'pkgsniff cargo add --features full tokio'],
    ['cargo add --dev insta', 'pkgsniff cargo add --dev insta'],
    ['cargo add -p web axum', 'pkgsniff cargo add -p web axum'],
    ['cargo add --registry crates-io rand', 'pkgsniff cargo add --registry crates-io rand'],
    ['C:\\Users\\me\\.cargo\\bin\\cargo.exe add rand', 'pkgsniff cargo add rand'],
    ['cargo install ripgrep', 'pkgsniff cargo install ripgrep'],
    ['cargo install --locked ripgrep --version 14.1.0', 'pkgsniff cargo install --locked --version 14.1.0 ripgrep'],
    ['cargo install cargo-watch@8.5.3', 'pkgsniff cargo install cargo-watch@8.5.3'],
  ])('flags Rust install %s', (command, suggestion) => {
    expect(suggestions(command)).toEqual([suggestion]);
  });

  it.each([
    'cargo build',
    'cargo test -- --nocapture',
    'cargo check',
    'cargo run --bin add',
    'cargo add',
    'cargo add --path ../shared shared',
    'cargo add --git https://github.com/serde-rs/serde serde',
    'cargo add --registry corp internal-lib',
    'cargo install --path .',
    'cargo install --git https://github.com/x/y tool',
    'cargo install --list',
    'cargo install ripgrep@14',
    'cargo fetch',
    'cargo update -p serde',
    'pkgsniff cargo add serde',
  ])('leaves Rust command %s alone', (command) => {
    expect(findRawInstalls(command)).toEqual([]);
  });

  it('finds installs inside longer commands, each one', () => {
    const found = findRawInstalls('cd web && npm install axios && cd ../api && pnpm add zod && npm test');
    expect(found.map((r) => [r.client, r.packages])).toEqual([
      ['npm', ['axios']],
      ['pnpm', ['zod']],
    ]);
    expect(found[0]!.segment).toBe('npm install axios');
  });

  it.each([
    'npm install',
    'npm ci',
    'npm i --frozen-lockfile',
    'pnpm install',
    'yarn',
    'yarn install',
    'bun install',
    'npm test',
    'npm run build -- --watch',
    'npm install ./packages/local-lib',
    'npm install github:user/repo',
    'npm install user/repo',
    'npm install https://example.com/pkg.tgz',
    'npm install ../shared',
    'pnpm add shared@workspace:*',
    'npm it',
    'npm uninstall axios',
    'pkgsniff npm install axios',
    'npx pkgsniff npm install axios',
    'echo "npm install axios"',
    'git commit -m "npm install axios"',
    'cat package.json | grep npm',
    'yarn workspace web build',
  ])('leaves %s alone', (command) => {
    expect(findRawInstalls(command)).toEqual([]);
  });
});

describe('mightInstall', () => {
  it.each(['cargo test', 'cargo build --release', 'npm run build', 'npm test', 'uv run pytest', 'git status', 'ls'])(
    'skips %s without loading the parser',
    (command) => {
      expect(mightInstall(hookEvent(command, 'Run the tests, then install nothing'))).toBe(false);
    },
  );

  it('passes anything it cannot read to the full hook', () => {
    expect(mightInstall('not json, mentions npm')).toBe(true);
    expect(mightInstall('\uFEFF' + hookEvent('npm i zod'))).toBe(true);
    expect(mightInstall(JSON.stringify({ tool_input: { file_path: 'npm.txt' } }))).toBe(false);
  });
});

describe('decideClaudeHook', () => {
  const event = (command: unknown, tool = 'Bash') =>
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } });

  it('blocks raw installs with exit code 2 and tells Claude what to run', () => {
    const outcome = decideClaudeHook(event('cd web && npm i -D zod'));
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain('Instead of:  npm i -D zod');
    expect(outcome.stderr).toContain('Run:         pkgsniff npm install -D zod');
    expect(outcome.stderr).toContain('do not install it another way');
  });

  it('applies to the PowerShell tool too', () => {
    expect(decideClaudeHook(event('npm install axios; npm test', 'PowerShell')).exitCode).toBe(2);
  });

  it('lets everything else run, silently', () => {
    expect(decideClaudeHook(event('npm test'))).toEqual({ exitCode: 0, stderr: '' });
    expect(decideClaudeHook(event(undefined))).toEqual({ exitCode: 0, stderr: '' });
    expect(decideClaudeHook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'x' } }))).toEqual({
      exitCode: 0,
      stderr: '',
    });
  });

  it('ignores a byte-order mark in front of the event', () => {
    expect(decideClaudeHook(`\uFEFF${event('pip install requests')}`).exitCode).toBe(2);
  });

  it('reports bad input as a hook error without blocking', () => {
    expect(decideClaudeHook('not json').exitCode).toBe(1);
  });
});
