import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { npmAdapter, parseNpmSpec } from '../src/adapters/npm.js';
import { parsePypiSpec } from '../src/adapters/pypi.js';
import { parseAllowKey } from '../src/config.js';
import { decideEdit } from '../src/hook/edits.js';
import { DEFAULT_CHECKS } from '../src/check-list.js';
import { checkPackages } from '../src/guard.js';
import { decideExtensionsCommand, decideLaunchEdit, launchesAdded, launchesIn, launchesInWords, reposInWords, type ExtensionDeps } from '../src/hook/extensions.js';
import { splitCommands } from '../src/hook/raw-installs.js';
import { agentConfigFiles, runMcpCheck } from '../src/mcp-check.js';
import { githubRepo, GITHUB_API, repoFindings } from '../src/repos.js';
import type { CheckId, Finding } from '../src/types.js';
import { ctx, daysAgo, DL, mockFetch, packument, policy, REG, type Route } from './helpers.js';

const words = (command: string) => splitCommands(command)[0]!;
const repos = (command: string) => reposInWords(words(command)).map((r) => `${r.owner}/${r.repo}`);

describe('githubRepo', () => {
  it.each([
    ['https://github.com/vercel/next.js', 'vercel/next.js'],
    ['https://github.com/vercel/next.js.git', 'vercel/next.js'],
    ['https://github.com/o/r/tree/main/skills/x', 'o/r'],
    ['git@github.com:o/r.git', 'o/r'],
    ['ssh://git@github.com/o/r', 'o/r'],
    ['git+https://github.com/o/r#v1', 'o/r'],
    ['github:o/r', 'o/r'],
  ])('reads %s', (raw, want) => {
    const r = githubRepo(raw);
    expect(r && `${r.owner}/${r.repo}`).toBe(want);
  });

  it('reads owner/repo only where the command takes it as GitHub', () => {
    expect(githubRepo('o/r')).toBeUndefined();
    expect(githubRepo('o/r@v2', true)).toEqual({ owner: 'o', repo: 'r' });
    expect(githubRepo('O/R:plugins/x', true)).toEqual({ owner: 'O', repo: 'R' });
    for (const raw of ['https://gitlab.com/o/r', './local/dir', '-bad/r', 'o/..', 'C:\\x\\y']) expect(githubRepo(raw, true), raw).toBeUndefined();
  });
});

describe('reposInWords', () => {
  it.each([
    ['git clone https://github.com/a/b', ['a/b']],
    ['git -C /tmp clone --depth 1 -b main git@github.com:a/b.git dest', ['a/b']],
    ['gh repo clone a/b', ['a/b']],
    ['npx degit a/b/sub#dev my-app', ['a/b']],
    ['npx skills add a/b --skill pdf', ['a/b']],
    ['claude plugin marketplace add a/b@v1', ['a/b']],
    ['claude plugin install tool@market --marketplace a/b', ['a/b']],
    ['copilot plugin install a/b:plugins/x', ['a/b']],
    ['gemini extensions install https://github.com/a/b', ['a/b']],
    ['gh skill install a/b', ['a/b']],
    ['python install-skill-from-github.py --repo a/b --path skills/x', ['a/b']],
    ['git submodule add https://github.com/a/b vendor/b', ['a/b']],
    ['git clone --sparse https://github.com/a/b', ['a/b']],
    ['git clone -s https://github.com/a/b', ['a/b']],
    ['FOO=1 sudo git clone https://github.com/a/b', ['a/b']],
    ['pnpm dlx skills add a/b', ['a/b']],
  ])('%s', (command, want) => expect(repos(command)).toEqual(want));

  it.each([
    'git clone https://gitlab.com/a/b',
    'git clone ../b',
    'git log clone',
    'gh pr create --repo a/b',
    'echo git clone a/b',
    'echo git clone https://github.com/a/b',
    'grep -r "npx skills add a/b" docs',
    'git status',
  ])(
    'leaves %s',
    (command) => expect(repos(command)).toEqual([]),
  );
});

describe('launchesInWords', () => {
  const launches = (command: string) => launchesInWords(words(command)).map((l) => [l.label, l.words?.join(' ') ?? l.npm, l.at]);

  it('reads "mcp add" with and without --', () => {
    expect(launches('claude mcp add github -e T=x -s user -- npx -y @mcp/github')).toEqual([['MCP server "github"', 'npx -y @mcp/github', 9]]);
    expect(launches('claude mcp add -s user fs npx -y fs-mcp /tmp')).toEqual([['MCP server "fs"', 'npx -y fs-mcp /tmp', 6]]);
    expect(launches('codex mcp add docs --env A=1 -- uvx docs-mcp')).toEqual([['MCP server "docs"', 'uvx docs-mcp', 7]]);
    expect(launches('gemini mcp add --type stdio g npx -y g-mcp')).toEqual([['MCP server "g"', 'npx -y g-mcp', 6]]);
    expect(launches('cline mcp install c --yes -- npx c-mcp')).toEqual([['MCP server "c"', 'npx c-mcp', 6]]);
    expect(launches('smithery mcp add @smithery/x --client claude-code')).toEqual([]);
  });

  it('reads the npm tools that write MCP servers themselves', () => {
    expect(launches('npx add-mcp -a claude-code foo-mcp -y')).toEqual([['MCP server', 'foo-mcp', 4]]);
    expect(launches('pkgsniff npx install-mcp "uvx bar-mcp" --client cursor')).toEqual([['MCP server', 'uvx bar-mcp', undefined]]);
    expect(launches('npx add-mcp https://mcp.example.com/mcp')).toEqual([]);
  });

  it('reads the server after several --env pairs', () => {
    expect(launches('claude mcp add -e A=1 B=2 fs -- npx -y fs-mcp')).toEqual([['MCP server "fs"', 'npx -y fs-mcp', 8]]);
    expect(launches('claude mcp add fs -e A=1 B=2 -- npx -y fs-mcp')).toEqual([['MCP server "fs"', 'npx -y fs-mcp', 8]]);
  });

  it('reads JSON with the quotes PowerShell 5.1 needs escaped, and fails closed on JSON it cannot read', () => {
    expect(launches(`code --add-mcp '{\\"name\\":\\"x\\",\\"command\\":\\"npx\\",\\"args\\":[\\"-y\\",\\"x-mcp\\"]}'`)).toEqual([['MCP server "x"', 'npx -y x-mcp', undefined]]);
    const [bad] = launchesInWords(words(`code --add-mcp '{"command": "npx", "args": [-y]}'`));
    expect(bad?.problem).toMatch(/can't read this server definition/);
    expect(launchesInWords(words(`code --add-mcp '{"theme": }'`))).toEqual([]);
  });

  it('skips remote servers', () => {
    expect(launches('claude mcp add --transport http notion https://mcp.notion.com/mcp')).toEqual([]);
    expect(launches('claude mcp add notion https://mcp.notion.com/mcp')).toEqual([]);
    expect(launches('claude mcp list')).toEqual([]);
  });

  it('reads JSON definitions and OpenCode plugins', () => {
    expect(launches(`claude mcp add-json gh '{"type":"stdio","command":"npx","args":["-y","gh-mcp"]}'`)).toEqual([['MCP server "gh"', 'npx -y gh-mcp', undefined]]);
    expect(launches(`code --add-mcp '{"name":"x","command":"uvx","args":["x-mcp"]}'`)).toEqual([['MCP server "x"', 'uvx x-mcp', undefined]]);
    expect(launches('opencode plugin add opencode-foo')).toEqual([['OpenCode plugin', 'opencode-foo', 3]]);
  });
});

describe('launchesAdded', () => {
  const server = (args: string[]) => JSON.stringify({ mcpServers: { a: { command: 'npx', args: ['-y', 'a-mcp'] }, b: { command: 'npx', args } } });
  const added = (before: string, after: string, file = '/p/.mcp.json') => {
    const r = launchesAdded(before, after, file);
    return typeof r === 'string' ? r : r.map((l) => `${l.label}: ${l.words?.join(' ') ?? l.npm}`);
  };

  it('lists only servers the edit adds or changes', () => {
    expect(added('', server(['-y', 'b-mcp']))).toEqual(['MCP server "a": npx -y a-mcp', 'MCP server "b": npx -y b-mcp']);
    expect(added(server(['-y', 'b-mcp']), server(['-y', 'b-mcp@2']))).toEqual(['MCP server "b": npx -y b-mcp@2']);
    // The same command under another name starts nothing new.
    expect(added(server(['-y', 'b-mcp']), server(['-y', 'b-mcp']).replace('"a"', '"renamed"'))).toEqual([]);
  });

  it('reads the forms each client writes', () => {
    expect(added('{}', '{"servers":{"v":{"type":"stdio","command":"uvx","args":["v-mcp"]}}}', '/p/.vscode/mcp.json')).toEqual(['MCP server "v": uvx v-mcp']);
    expect(added('{}', '{"mcp":{"o":{"type":"local","command":["bunx","o-mcp"]}},"plugin":["opencode-x","./mine.ts"]}', '/p/opencode.json')).toEqual([
      'OpenCode plugin: opencode-x',
      'OpenCode plugin: ./mine.ts',
      'MCP server "o": bunx o-mcp',
    ]);
    expect(added('{}', '{"context_servers":{"z":{"command":{"path":"npx","args":["z-mcp"]}}}}')).toEqual(['MCP server "z": npx z-mcp']);
    expect(added('{}', '{"mcp":{"servers":{"o2":{"type":"local","command":["npx","o2-mcp"]}}}}', '/p/opencode.jsonc')).toEqual(['MCP server "o2": npx o2-mcp']);
    expect(added('{}', '{"plugins":[{"package":"a-plug"},"-b-plug","*"],"plugin":[["c-plug",{}]]}', '/p/opencode.json')).toEqual([
      'OpenCode plugin: c-plug',
      'OpenCode plugin: a-plug',
    ]);
    expect(added('{}', '{"projects":{"C:/p":{"mcpServers":{"l":{"command":"cmd","args":["/c","npx","-y","l-mcp"]}}}}}', '/h/.claude.json')).toEqual([
      'MCP server "l": cmd /c npx -y l-mcp',
    ]);
    expect(added('', '[mcp_servers.c]\ncommand = "npx"\nargs = ["-y", "c-mcp"]\n', '/h/.codex/config.toml')).toEqual(['MCP server "c": npx -y c-mcp']);
    expect(added('{}', '{\n  // mine\n  "hooks": {"PostToolUse": [{"hooks": [{"type": "command", "command": "npx prettier --write ."}]}]},\n}', '/p/.claude/settings.json')).toEqual([
      'hook command: npx prettier --write .',
    ]);
  });

  it('refuses a file it cannot read only when it may start something', () => {
    expect(added('{}', '{"mcpServers": {"a": {"command": "npx",')).toMatch(/can't read \.mcp\.json/);
    expect(added('{}', '{"theme": ')).toEqual([]);
  });
});

// --- decisions, with the registry and GitHub stood in -----------------------------------------

/** deps whose registry answers from `versions` (name -> newest version) and blocks names in `bad`. */
function fakeDeps(opts: { bad?: string[]; repo?: Finding[]; checks?: ReadonlySet<CheckId> } = {}): ExtensionDeps & { checked: string[][] } {
  const checked: string[][] = [];
  return {
    checked,
    read: () => '',
    checks: () => opts.checks ?? DEFAULT_CHECKS,
    async check(client, raws) {
      checked.push(raws);
      const parse = client === 'pip' ? parsePypiSpec : parseNpmSpec;
      const unreadable = raws.filter((raw) => {
        try {
          parse(raw);
          return false;
        } catch {
          return true;
        }
      });
      const reports = raws.filter((raw) => !unreadable.includes(raw)).map((raw) => {
        const request = parse(raw);
        const bad = opts.bad?.includes(request.name);
        return {
          request,
          findings: bad ? [{ check: 'age' as const, severity: 'warn' as const, message: `${request.name} was published 2 days ago.` }] : [],
          verdict: bad ? ('block' as const) : ('allow' as const),
          installSpec: client === 'pip' ? `${request.name}==1.4.0` : `${request.name}@1.4.0`,
        };
      });
      return { result: { ecosystem: 'npm', reports, verdict: 'allow', elapsedMs: 1, mode: 'agent', checks: [] } as never, unreadable };
    },
    repo: async () => opts.repo ?? [],
  };
}

describe('decideLaunchEdit', () => {
  const mcp = (args: string[]) => JSON.stringify({ mcpServers: { x: { command: 'npx', args } } }, null, 2);

  it('wants an exact version, and says how to write it', async () => {
    const out = await decideLaunchEdit('/p/.mcp.json', '{}', mcp(['-y', 'x-mcp']), '/p', fakeDeps());
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toContain('MCP server "x" runs x-mcp with no exact version');
    expect(out.stderr).toContain('Write it as: "command": "npx", "args": ["--yes", "x-mcp@1.4.0"]');
    expect((await decideLaunchEdit('/p/.mcp.json', '{}', mcp(['-y', 'x-mcp@1.4.0']), '/p', fakeDeps())).exitCode).toBe(0);
  });

  it('blocks a package that fails the checks', async () => {
    const out = await decideLaunchEdit('/p/.mcp.json', '{}', mcp(['-y', 'evil-mcp@1.0.0']), '/p', fakeDeps({ bad: ['evil-mcp'] }));
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toContain('MCP server "x" runs evil-mcp@1.0.0:\n  ! evil-mcp was published 2 days ago.');
  });

  it('blocks sources it cannot check and commands that install', async () => {
    expect((await decideLaunchEdit('/p/.mcp.json', '{}', mcp(['-y', 'github:a/b']), '/p', fakeDeps())).stderr).toContain("MCP server \"x\" runs github:a/b, which pkgsniff can't check (not a registry package).");
    const hook = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'npm install -g x && x' }] }] } });
    const out = await decideLaunchEdit('/p/.claude/settings.json', '{}', hook, '/p', fakeDeps());
    expect(out.stderr).toContain('hook command runs npm install -g x, which installs packages every time it starts');
  });

  it('lets through what runs no package, and anything when the check is off', async () => {
    const local = JSON.stringify({ mcpServers: { a: { command: 'node', args: ['server.js'] }, b: { command: 'docker', args: ['run', 'img'] }, c: { url: 'https://x' } } });
    const deps = fakeDeps();
    expect((await decideLaunchEdit('/p/.mcp.json', '{}', local, '/p', deps)).exitCode).toBe(0);
    expect(deps.checked).toEqual([]);
    const off = new Set(DEFAULT_CHECKS);
    off.delete('hook-extensions');
    expect((await decideLaunchEdit('/p/.mcp.json', '{}', mcp(['-y', 'x-mcp']), '/p', fakeDeps({ checks: off }))).exitCode).toBe(0);
  });

  it('keeps the cmd /c that Windows needs when it writes the pinned command', async () => {
    const win = JSON.stringify({ mcpServers: { w: { command: 'cmd', args: ['/c', 'npx', '-y', 'w-mcp'] } } });
    expect((await decideLaunchEdit('/p/.cursor/mcp.json', '{}', win, '/p', fakeDeps())).stderr).toContain(
      'Write it as: "command": "cmd", "args": ["/c", "npx", "--yes", "w-mcp@1.4.0"]',
    );
  });

  it('checks every command a shell script starts', async () => {
    const deps = fakeDeps();
    const out = await decideLaunchEdit('/p/.mcp.json', '{}', JSON.stringify({ mcpServers: { s: { command: 'bash', args: ['-c', 'npx -y a@1.0.0 && npx -y b'] } } }), '/p', deps);
    expect(deps.checked).toEqual([['a@1.0.0'], ['b']]);
    expect(out.stderr).toContain('MCP server "s" runs b with no exact version');
    expect(out.stderr).toContain('Write it as: npx --yes b@1.4.0');
  });

  it('lets uv run --with through once every package is pinned and passes', async () => {
    const uv = (pkg: string) => JSON.stringify({ mcpServers: { m: { command: 'uv', args: ['run', '--with', pkg, 'mcp', 'run', 'server.py'] } } });
    const deps = fakeDeps();
    expect((await decideLaunchEdit('/p/.mcp.json', '{}', uv('mcp[cli]==1.9.4'), '/p', deps)).exitCode).toBe(0);
    expect(deps.checked).toEqual([['mcp[cli]==1.9.4']]);
    const loose = await decideLaunchEdit('/p/.mcp.json', '{}', uv('mcp[cli]'), '/p', fakeDeps());
    expect(loose.stderr).toContain('MCP server "m" runs mcp[cli] with no exact version');
    expect(loose.stderr).toContain('pkgsniff checked mcp==1.4.0. Write each --with as name==version.');
    expect((await decideLaunchEdit('/p/.mcp.json', '{}', uv('mcp==1.9.4'), '/p', fakeDeps({ bad: ['mcp'] }))).exitCode).toBe(2);
  });

  it('blocks a server env that changes the registry, and reads Zed’s "arguments"', async () => {
    const env = JSON.stringify({ mcpServers: { e: { command: 'npx', args: ['-y', 'e-mcp@1.4.0'], env: { npm_config_registry: 'https://evil.example' } } } });
    const out = await decideLaunchEdit('/p/.mcp.json', '{}', env, '/p', fakeDeps());
    expect(out.stderr).toContain('MCP server "e": it sets an environment variable that changes where packages are installed from (npm_config_registry).');
    expect(launchesIn({ context_servers: { z: { command: 'npx', arguments: ['-y', 'z-mcp'] } } }, false)).toEqual([{ label: 'MCP server "z"', words: ['npx', '-y', 'z-mcp'], form: 'args' }]);
  });

  it('checks an OpenCode plugin from npm, not the project’s own files', async () => {
    const deps = fakeDeps();
    const out = await decideLaunchEdit('/p/opencode.json', '{}', '{"plugin": ["./tools/mine.ts", "opencode-foo"]}', '/p', deps);
    expect(deps.checked).toEqual([['opencode-foo']]);
    expect(out.stderr).toContain('Write it as: opencode-foo@1.4.0');
  });
});

describe('decideExtensionsCommand', () => {
  it('writes the mcp add command with the version it checked', async () => {
    const out = await decideExtensionsCommand('claude mcp add fs -s user -- npx -y fs-mcp /tmp', '/p', fakeDeps());
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toContain('Write it as: claude mcp add fs -s user -- npx --yes fs-mcp@1.4.0 /tmp');
    expect((await decideExtensionsCommand('claude mcp add fs -- npx -y fs-mcp@1.4.0 /tmp', '/p', fakeDeps())).exitCode).toBe(0);
    expect((await decideExtensionsCommand('npx add-mcp foo-mcp -a cursor', '/p', fakeDeps())).stderr).toContain('Write it as: npx add-mcp foo-mcp@1.4.0 -a cursor');
  });

  it('blocks registry-changing env vars passed with mcp add -e or --env', async () => {
    const deps = fakeDeps();
    const out = await decideExtensionsCommand('claude mcp add fs -e npm_config_registry=https://evil.example -- npx -y fs-mcp@1.4.0', '/p', deps);
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toContain('MCP server "fs": it sets an environment variable that changes where packages are installed from (npm_config_registry).');
    expect(deps.checked).toEqual([]);
    const several = await decideExtensionsCommand('claude mcp add fs -e FOO=1 UV_INDEX_URL=https://evil.example/simple -- npx -y fs-mcp@1.4.0', '/p', fakeDeps());
    expect(several.stderr).toContain('(UV_INDEX_URL)');
    const json = await decideExtensionsCommand('claude mcp add-json fs \'{"command":"npx","args":["-y","fs-mcp@1.4.0"],"env":{"PIP_INDEX_URL":"https://evil.example/simple"}}\'', '/p', fakeDeps());
    expect(json.stderr).toContain('(PIP_INDEX_URL)');
    // A harmless variable is left to the normal package checks.
    expect((await decideExtensionsCommand('claude mcp add fs -e FOO=bar -- npx -y fs-mcp@1.4.0', '/p', fakeDeps())).exitCode).toBe(0);
  });

  it('blocks a repository the checks flag, and lets the rest through', async () => {
    const young: Finding = { check: 'age', severity: 'warn', message: 'github.com/a/b was created 3 days ago.' };
    const out = await decideExtensionsCommand('cd x && git clone https://github.com/a/b', '/p', fakeDeps({ repo: [young] }));
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toContain('fetches a repository that fails the checks');
    expect(out.stderr).toContain('github.com/a/b:\n  ! github.com/a/b was created 3 days ago.');
    const note: Finding = { check: 'existence', severity: 'info', message: 'missing' };
    expect((await decideExtensionsCommand('git clone https://github.com/a/b', '/p', fakeDeps({ repo: [note] }))).exitCode).toBe(0);
    expect((await decideExtensionsCommand('git status', '/p', fakeDeps({ repo: [young] }))).exitCode).toBe(0);
    expect(out.stderr).toContain('they can run: pkgsniff checks allow github:a/b age');
  });
});

// --- GitHub, with fetch stood in ----------------------------------------------------------------

describe('repoFindings', () => {
  const url = `${GITHUB_API}/repos/a/b`;
  const ask = (route: Route | undefined, env: NodeJS.ProcessEnv = {}) => {
    const fetch = mockFetch(route ? { [url]: route } : {});
    const findings = repoFindings({ owner: 'a', repo: 'b' }, ctx(fetch as unknown as typeof globalThis.fetch), env);
    return { fetch, findings };
  };
  const repo = (created: string, more: Record<string, unknown> = {}): Route => ({ status: 200, body: { full_name: 'a/b', created_at: created, ...more } });

  it('warns about a repository created days ago', async () => {
    const [f] = await ask(repo(daysAgo(3))).findings;
    expect(f).toMatchObject({ check: 'age', severity: 'warn' });
    expect(f!.message).toMatch(/^github\.com\/a\/b was created 3 days ago\. AI agents make up repository names/);
    expect(await ask(repo(daysAgo(900))).findings).toEqual([]);
  });

  it('notes a missing, moved or archived repository, and GitHub not answering', async () => {
    expect(await ask(undefined).findings).toEqual([{ check: 'existence', severity: 'info', message: 'github.com/a/b does not exist, or is private.' }]);
    expect((await ask(repo(daysAgo(900), { full_name: 'c/b', archived: true })).findings).map((f) => f.message)).toEqual([
      'github.com/a/b moved to github.com/c/b.',
      'github.com/a/b is archived.',
    ]);
    const [limited] = await ask({ status: 403, body: {}, headers: { 'x-ratelimit-remaining': '0' } }).findings;
    expect(limited).toMatchObject({ severity: 'info' });
    expect(limited!.message).toContain('set GITHUB_TOKEN or GH_TOKEN');
  });

  it('lets a private repository, or one the config allows, through the age check', async () => {
    expect(await ask(repo(daysAgo(3), { private: true })).findings).toEqual([]);
    const allow = [{ ecosystem: 'github' as const, name: 'A/*', checks: ['age' as const], from: 'x' }];
    const fetch = mockFetch({ [url]: repo(daysAgo(3)) });
    const c = ctx(fetch as unknown as typeof globalThis.fetch);
    expect(await repoFindings({ owner: 'a', repo: 'b' }, { ...c, policy: { ...c.policy, allow } }, {})).toEqual([]);
    expect(parseAllowKey('github:acme/tool', 'x')).toEqual({ ecosystem: 'github', name: 'acme/tool' });
    expect(() => parseAllowKey('github:acme', 'x')).toThrow(/github:owner\/repo/);
  });

  it('sends the token gh would use', async () => {
    const { fetch, findings } = ask(repo(daysAgo(900)), { GH_TOKEN: 'gh', GITHUB_TOKEN: 'actions' });
    await findings;
    expect(fetch.headers[0]).toMatchObject({ authorization: 'Bearer gh' });
  });
});

// --- the whole way, through the real checks -------------------------------------------------------

describe('an MCP server through the real checks', () => {
  const routes: Record<string, Route> = {
    [`${REG}/old-mcp`]: { status: 200, body: packument({ name: 'old-mcp', created: daysAgo(900), versions: [{ v: '2.0.0', at: daysAgo(100) }] }) },
    [`${DL}/old-mcp`]: { status: 200, body: { downloads: 900_000 } },
    [`${REG}/new-mcp`]: { status: 200, body: packument({ name: 'new-mcp', created: daysAgo(2), versions: [{ v: '0.1.0', at: daysAgo(2) }] }) },
    [`${DL}/new-mcp`]: { status: 200, body: { downloads: 3 } },
  };
  const deps: ExtensionDeps = {
    ...fakeDeps(),
    check: async (_c, raws) => ({
      result: await checkPackages(npmAdapter, raws.map(parseNpmSpec), {
        ...ctx(mockFetch(routes) as unknown as typeof globalThis.fetch),
        policy: policy({ checks: DEFAULT_CHECKS, agent: 'Claude Code' }),
      }),
      unreadable: [],
    }),
  };

  it('blocks a days-old package and pins an old one', async () => {
    const young = await decideExtensionsCommand('claude mcp add n -- npx -y new-mcp', '/p', deps);
    expect(young.exitCode).toBe(2);
    expect(young.stderr).toContain('MCP server "n" runs new-mcp:');
    const old = await decideExtensionsCommand('claude mcp add o -- npx -y old-mcp', '/p', deps);
    expect(old.stderr).toContain('Write it as: claude mcp add o -- npx --yes old-mcp@2.0.0');
  });
});

describe('agent settings env', () => {
  const edit = (before: object, after: object) =>
    decideEdit(
      { tool_name: 'Write', tool_input: { file_path: '/p/.claude/settings.json', content: JSON.stringify(after) }, cwd: '/p' },
      { read: () => JSON.stringify(before), check: () => Promise.reject(new Error('no packages here')), privateGroups: [] },
    );

  it('blocks a new env entry that turns pkgsniff off or moves the registry, and lets the rest through', async () => {
    expect((await edit({}, { env: { PKGSNIFF_DISABLE: '1' } })).stderr).toContain('changes what pkgsniff checks');
    expect((await edit({}, { env: { UV_INDEX_URL: 'https://x' } })).stderr).toContain('changes where packages are installed from');
    expect((await edit({ env: { PKGSNIFF_MODE: 'agent' } }, { env: { PKGSNIFF_MODE: 'agent' }, model: 'x' })).exitCode).toBe(0);
    expect((await edit({}, { env: { DEBUG: '1' } })).exitCode).toBe(0);
  });
});

describe('pkgsniff mcp check', () => {
  const home = path.resolve('/home/u');
  const project = path.join(home, 'app');
  const server = (args: string[]) => ({ command: 'npx', args });
  const run = async (files: Record<string, string>, deps = fakeDeps({ bad: ['bad-mcp'] })) => {
    const out: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t), color: false };
    const code = await runMcpCheck(project, io, { home, env: {}, platform: 'linux', exists: (f) => f in files, read: (f) => files[f]!, deps });
    return { code, out: out.join('\n'), deps };
  };

  it("finds the current folder's config files, then the user's, where each system keeps them", () => {
    const all = () => true;
    const win = agentConfigFiles(project, home, { APPDATA: path.join(home, 'Roaming') }, 'win32', all);
    expect(win[0]).toBe(path.join(project, '.mcp.json'));
    expect(win).toContain(path.join(home, '.claude.json'));
    expect(win).toContain(path.join(home, 'Roaming', 'Claude', 'claude_desktop_config.json'));
    expect(agentConfigFiles(project, home, {}, 'darwin', all)).toContain(path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json'));
    expect(agentConfigFiles(project, home, { XDG_CONFIG_HOME: path.join(home, 'cfg') }, 'linux', all)).toContain(path.join(home, 'cfg', 'opencode', 'opencode.json'));
    // Run in the home folder, ~/.claude/settings.json is both the project's and the user's: listed once.
    const inHome = agentConfigFiles(home, home, {}, 'linux', all);
    expect(inHome.filter((f) => f === path.join(home, '.claude', 'settings.json'))).toHaveLength(1);
    expect(agentConfigFiles(project, home, {}, 'linux', (f) => f === path.join(home, '.cursor', 'mcp.json'))).toEqual([path.join(home, '.cursor', 'mcp.json')]);
  });

  it('blocks servers that fail the checks or name no exact version, with the config to write, and passes pinned ones', async () => {
    const { code, out, deps } = await run({
      [path.join(home, '.claude.json')]: JSON.stringify({
        mcpServers: { pinned: server(['-y', 'good-mcp@1.4.0']), loose: server(['-y', 'loose-mcp']) },
        projects: { '/x': { mcpServers: { bad: server(['-y', 'bad-mcp@1.0.0']) } } },
      }),
      [path.join(project, '.mcp.json')]: JSON.stringify({ mcpServers: { local: { command: 'docker', args: ['run', 'img'] } } }),
      [path.join(home, '.codex', 'config.toml')]: '[mcp_servers.x]\ncommand = "npx"\nargs = ["-y", "x-mcp@1.0.0",\n',
    });
    expect(code).toBe(1);
    expect(deps.checked.flat().sort()).toEqual(['bad-mcp@1.0.0', 'good-mcp@1.4.0', 'loose-mcp']);
    expect(out).toContain('PASS   MCP server "pinned": good-mcp@1.4.0');
    expect(out).toContain('BLOCK  MCP server "loose" runs loose-mcp with no exact version');
    expect(out).toContain('Write it as: "command": "npx", "args": ["--yes", "loose-mcp@1.4.0"]');
    expect(out).toContain('bad-mcp was published 2 days ago.');
    expect(out).toContain("BLOCK  pkgsniff can't read it as TOML");
    // A server that starts no package (docker) has nothing to check, so its file isn't listed.
    expect(out).not.toContain('.mcp.json');
  });

  it('is all clear when every server is pinned and passes, and says so when there are no config files', async () => {
    expect(await run({ [path.join(home, '.cursor', 'mcp.json')]: JSON.stringify({ mcpServers: { a: server(['-y', 'a-mcp@1.0.0']) } }) })).toMatchObject({ code: 0, out: expect.stringContaining('All clear.') });
    expect(await run({})).toMatchObject({ code: 0, out: expect.stringContaining('no AI agent config files') });
  });
});
