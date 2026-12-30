import { describe, expect, it } from 'vitest';
import { hookRoute } from '../src/hook/prefilter.js';
import { parseCrateSpec } from '../src/adapters/crate-spec.js';
import { parseNpmSpec } from '../src/adapters/npm.js';
import { parsePypiSpec } from '../src/adapters/pypi.js';
import {
  addedDependencies,
  dependenciesIn,
  manifestKind,
  sourcesAdded,
  type ManifestDependency,
  type ManifestKind,
} from '../src/hook/manifests.js';

/** Every raw must be accepted by the parser the hook hands it to, and name the same package. */
function parsed(deps: ManifestDependency[] | undefined): ManifestDependency[] {
  expect(deps).toBeDefined();
  for (const d of deps ?? []) {
    const request =
      d.ecosystem === 'npm'
        ? parseNpmSpec(d.raw)
        : d.ecosystem === 'pypi'
          ? parsePypiSpec(d.raw)
          : parseCrateSpec(d.raw, 'add');
    expect(request.name).toBe(d.name);
  }
  return deps ?? [];
}

const deps = (text: string, kind: ManifestKind) => parsed(dependenciesIn(text, kind));
const raws = (text: string, kind: ManifestKind) => deps(text, kind).map((d) => d.raw);
const added = (before: string, after: string, kind: ManifestKind) => parsed(addedDependencies(before, after, kind));

describe('manifestKind', () => {
  it('recognises package.json, pyproject.toml, requirements files and Cargo.toml', () => {
    expect(manifestKind('package.json')).toBe('package.json');
    expect(manifestKind('C:\\work\\app\\Package.JSON')).toBe('package.json');
    expect(manifestKind('/repo/pyproject.toml')).toBe('pyproject');
    expect(manifestKind('C:\\repo\\PyProject.TOML')).toBe('pyproject');
    expect(manifestKind('/repo/Cargo.toml')).toBe('cargo');
    expect(manifestKind('crates\\core\\cargo.toml')).toBe('cargo');
    for (const file of [
      'requirements.txt',
      '/repo/requirements-dev.txt',
      'C:\\repo\\Requirements_Test.TXT',
      'requirements.in',
      '/repo/requirements/base.txt',
      'C:\\repo\\Requirements\\dev.in',
    ]) {
      expect(manifestKind(file), file).toBe('requirements');
      // The hook's cheap pre-check must send the same files on to this parser.
      expect(hookRoute(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file, content: 'x==1' } })), file).toBe('edit');
    }
  });

  it('leaves out installed packages and other files', () => {
    expect(manifestKind('/repo/node_modules/lodash/package.json')).toBeUndefined();
    expect(manifestKind('C:\\repo\\NODE_MODULES\\@scope\\x\\package.json')).toBeUndefined();
    for (const file of [
      'package-lock.json',
      'Cargo.lock',
      'poetry.lock',
      'requirements.md',
      '/repo/requirements/README.md',
      'setup.py',
      'pom.xml',
    ]) {
      expect(manifestKind(file), file).toBeUndefined();
    }
  });
});

describe('package.json', () => {
  const PACKAGE_JSON = JSON.stringify({
    name: 'app',
    dependencies: {
      lodash: '^4.17.21',
      react: '18.2.0',
      'left-pad': '*',
      chalk: 'latest',
      next: '',
      '@types/node': '~20.11.0',
      canary: 'next',
      'my-lodash': 'npm:lodash@4.17.20',
      'scoped-alias': 'npm:@babel/core@^7.0.0',
      'bare-alias': 'npm:express',
      local: 'file:../local',
      linked: 'link:../linked',
      'ws-pkg': 'workspace:*',
      'portal-pkg': 'portal:../p',
      cat: 'catalog:',
      patched: 'patch:lodash@npm%3A4.17.21#./.yarn/patches/lodash.patch',
      g1: 'git+https://github.com/u/r.git',
      g2: 'git://github.com/u/r.git',
      g3: 'github:u/r',
      g4: 'gitlab:u/r',
      g5: 'bitbucket:u/r',
      g6: 'gist:11081aaa',
      g7: 'git+ssh://git@github.com:u/r.git#v1',
      url: 'https://example.com/x.tgz',
      tarball: './vendor/x.tgz',
      tarball2: 'x-1.0.0.tgz',
      shorthand: 'user/repo',
      'shorthand-ref': 'user/repo#v1.0.0',
      relative: '../sibling',
      absolute: '/opt/pkg',
      home: '~/pkg',
      win: 'C:\\pkgs\\x',
      jsr: 'jsr:@std/path@^1',
      weird: 'not a range',
      'Bad Name': '1.0.0',
      notString: 1,
    },
    devDependencies: { vitest: '>= 1.0.0 < 2', typescript: '5.x' },
    optionalDependencies: { fsevents: '^2.3.3' },
    peerDependencies: { react: '>=16.8' },
    bundledDependencies: ['ignored'],
    scripts: { test: 'vitest' },
  });

  it('reads the four dependency sections, resolving aliases and skipping non-registry specs', () => {
    expect(deps(PACKAGE_JSON, 'package.json')).toEqual([
      { ecosystem: 'npm', name: 'lodash', spec: '^4.17.21', raw: 'lodash@^4.17.21' },
      { ecosystem: 'npm', name: 'react', spec: '18.2.0', raw: 'react@18.2.0' },
      { ecosystem: 'npm', name: 'left-pad', spec: '*', raw: 'left-pad' },
      { ecosystem: 'npm', name: 'chalk', spec: 'latest', raw: 'chalk' },
      { ecosystem: 'npm', name: 'next', spec: '', raw: 'next' },
      { ecosystem: 'npm', name: '@types/node', spec: '~20.11.0', raw: '@types/node@~20.11.0' },
      { ecosystem: 'npm', name: 'canary', spec: 'next', raw: 'canary@next' },
      { ecosystem: 'npm', name: 'lodash', spec: '4.17.20', raw: 'lodash@4.17.20' },
      { ecosystem: 'npm', name: '@babel/core', spec: '^7.0.0', raw: '@babel/core@^7.0.0' },
      { ecosystem: 'npm', name: 'express', spec: '', raw: 'express' },
      // npm wouldn't accept the spec, but the package is still worth checking.
      { ecosystem: 'npm', name: 'weird', spec: 'not a range', raw: 'weird' },
      { ecosystem: 'npm', name: 'vitest', spec: '>= 1.0.0 < 2', raw: 'vitest@>= 1.0.0 < 2' },
      { ecosystem: 'npm', name: 'typescript', spec: '5.x', raw: 'typescript@5.x' },
      { ecosystem: 'npm', name: 'fsevents', spec: '^2.3.3', raw: 'fsevents@^2.3.3' },
      { ecosystem: 'npm', name: 'react', spec: '>=16.8', raw: 'react@>=16.8' },
    ]);
  });

  it('counts the same requirement in two sections once', () => {
    const text = JSON.stringify({ devDependencies: { react: '^18.2.0' }, peerDependencies: { react: '^18.2.0 ' } });
    expect(raws(text, 'package.json')).toEqual(['react@^18.2.0']);
  });

  it('checks the packages overrides and resolutions swap in', () => {
    const text = JSON.stringify({
      dependencies: { react: '^18' },
      overrides: { 'lodash@^4': '4.17.21', foo: { '.': '1.0.0', bar: '^2' }, 'qs@>=6': '6.14.0' },
      resolutions: { '**/minimist': '1.2.8', '@scope/app/**/semver': '7.6.0', 'webpack/@babel/core': '7.26.0' },
      pnpm: { overrides: { '@scope/pkg': '2.0.0', 'parent>child': '6.6.6', 'a@1>@b/c': '1.0.0', gone: '-' }, onlyBuiltDependencies: ['esbuild'] },
      trustedDependencies: ['sharp'],
    });
    const got = raws(text, 'package.json');
    expect(got).toEqual(
      expect.arrayContaining(['react@^18', 'lodash@4.17.21', 'foo@1.0.0', 'bar@^2', 'qs@6.14.0', 'minimist@1.2.8', 'semver@7.6.0', '@babel/core@7.26.0', '@scope/pkg@2.0.0', 'child@6.6.6', '@b/c@1.0.0']),
    );
    // Allowlists and pnpm's "-" (remove) install nothing.
    expect(got.filter((r) => /^(?:esbuild|sharp|gone|parent|a)(?:@|$)/.test(r))).toEqual([]);
  });

  it('blocks a remote override source and skips references to direct dependencies', () => {
    expect(sourcesAdded('', JSON.stringify({ overrides: { foo: 'github:evil/foo' } }), 'package.json')).toEqual(['override = github:evil/foo']);
    expect(added('', JSON.stringify({ dependencies: { foo: '^1' }, overrides: { foo: '$foo' } }), 'package.json').map((d) => d.raw)).toEqual(['foo@^1']);
  });

  it('gives undefined for text that is not a package.json', () => {
    expect(dependenciesIn('{ "dependencies": ', 'package.json')).toBeUndefined();
    expect(dependenciesIn('', 'package.json')).toBeUndefined();
    expect(dependenciesIn('[]', 'package.json')).toBeUndefined();
    expect(dependenciesIn('\uFEFF{"dependencies":{"a":"1"}}', 'package.json')).toEqual([
      { ecosystem: 'npm', name: 'a', spec: '1', raw: 'a@1' },
    ]);
    expect(dependenciesIn('{"dependencies": ["a"]}', 'package.json')).toEqual([]);
  });
});

describe('pyproject.toml: PEP 621, PEP 735 and uv', () => {
  const PYPROJECT = `
[project]
name = "app"
dependencies = [
  "requests[socks, http2] >= 2.31, <3",
  "httpx>=0.27",
  "Django (>=4.2)",
  "tomli>=2; python_version < '3.11'",
  "colorama ; sys_platform == 'win32'",
  "mylib @ git+https://github.com/me/mylib.git",
  "wheelpkg @ https://example.com/wheelpkg-1.0-py3-none-any.whl",
  "attrs",
  "bad>=not-a-version",
]

[project.optional-dependencies]
docs = ["sphinx>=7", "furo"]

[dependency-groups]
test = ["pytest>=8", { include-group = "lint" }]
lint = ["ruff==0.6.*"]

[tool.uv]
dev-dependencies = ["mypy~=1.11"]

[build-system]
requires = ["hatchling"]
`;

  it('reads PEP 508 strings, keeping extras and dropping markers and direct references', () => {
    const found = deps(PYPROJECT, 'pyproject');
    expect(found[0]).toEqual({
      ecosystem: 'pypi',
      name: 'requests',
      spec: '>= 2.31, <3',
      raw: 'requests[socks,http2]>=2.31,<3',
    });
    expect(found.map((d) => d.raw)).toEqual([
      'requests[socks,http2]>=2.31,<3',
      'httpx>=0.27',
      'Django>=4.2',
      'tomli>=2',
      'colorama',
      'attrs',
      'bad',
      'sphinx>=7',
      'furo',
      'pytest>=8',
      'ruff==0.6.*',
      'mypy~=1.11',
      'hatchling',
    ]);
    expect(found.find((d) => d.name === 'Django')?.spec).toBe('>=4.2');
    expect(found.find((d) => d.name === 'bad')?.spec).toBe('>=not-a-version');
  });

  it('checks [build-system] requires and uv overrides and constraints', () => {
    const text = '[build-system]\nrequires = ["setuptools>=61", "wheel"]\n[tool.uv]\noverride-dependencies = ["urllib3>=2"]\nconstraint-dependencies = ["idna<4"]\n';
    expect(raws(text, 'pyproject')).toEqual(['setuptools>=61', 'wheel', 'urllib3>=2', 'idna<4']);
  });

  it('gives undefined for broken TOML and [] for an empty file', () => {
    expect(dependenciesIn('[project\ndependencies = [', 'pyproject')).toBeUndefined();
    expect(dependenciesIn('[project]\ndependencies = ["a", "a"', 'pyproject')).toBeUndefined();
    expect(dependenciesIn('', 'pyproject')).toEqual([]);
  });
});

describe('pyproject.toml: Poetry', () => {
  const POETRY = `
[tool.poetry.dependencies]
python = "^3.10"
requests = "^2.31.0"
numpy = "^0.2.3"
tiny = "^0.0.3"
flask = "~2.3.1"
click = "~8.1"
pandas = "*"
pyyaml = "6.0.1"
rich = ">=13.0,<14"
legacy = "1.2 || 1.4"
httpx = { version = "^0.27", extras = ["http2"] }
uvicorn = { version = "0.30.1", optional = true }
anyextras = { extras = ["x"] }
mine = { git = "https://github.com/me/mine.git" }
local = { path = "../local" }
editable = { path = "../editable", develop = true }
remote = { url = "https://example.com/remote-1.0.tar.gz" }
private = { version = "^1.0", source = "internal" }
frompypi = { version = "^1.0", source = "PyPI" }
multi = [
  { version = "<1.0", python = "<3.8" },
  { version = "^1.0", python = ">=3.8" },
]
gitonly = [{ git = "https://example.com/y.git", markers = "sys_platform == 'linux'" }, { path = "../y" }]

[tool.poetry.dev-dependencies]
pytest = "^7.4"

[tool.poetry.group.lint.dependencies]
black = "^24.1.0"
ruff = "0.6.*"
`;

  it('reads every Poetry table, converting constraints to PEP 440', () => {
    const found = deps(POETRY, 'pyproject');
    expect(found.find((d) => d.name === 'requests')).toEqual({
      ecosystem: 'pypi',
      name: 'requests',
      spec: '^2.31.0',
      raw: 'requests>=2.31.0,<3.0.0',
    });
    expect(found.map((d) => d.raw)).toEqual([
      'requests>=2.31.0,<3.0.0',
      'numpy>=0.2.3,<0.3.0',
      'tiny>=0.0.3,<0.0.4',
      'flask>=2.3.1,<2.4.0',
      'click>=8.1,<8.2',
      'pandas',
      'pyyaml==6.0.1',
      'rich>=13.0,<14',
      'legacy',
      'httpx[http2]>=0.27,<0.28',
      'uvicorn==0.30.1',
      'anyextras[x]',
      'frompypi>=1.0,<2.0',
      'multi',
      'pytest>=7.4,<8.0',
      'black>=24.1.0,<25.0.0',
      'ruff==0.6.*',
    ]);
    expect(found.find((d) => d.name === 'legacy')?.spec).toBe('1.2 || 1.4');
    expect(found.find((d) => d.name === 'multi')?.spec).toBe('');
  });

  it('converts the other shapes of caret, tilde and lists of constraints', () => {
    const poetry = (constraint: string) => raws(`[tool.poetry.dependencies]\nfoo = "${constraint}"\n`, 'pyproject')[0];
    expect(poetry('^1')).toBe('foo>=1,<2');
    expect(poetry('^1.2')).toBe('foo>=1.2,<2.0');
    expect(poetry('^0')).toBe('foo>=0,<1');
    expect(poetry('^0.0')).toBe('foo>=0.0,<0.1');
    expect(poetry('^1.2.3b1')).toBe('foo>=1.2.3b1,<2.0.0');
    expect(poetry('~1')).toBe('foo>=1,<2');
    expect(poetry('~=1.2')).toBe('foo~=1.2');
    expect(poetry('')).toBe('foo');
    expect(poetry('>= 1.2, < 2')).toBe('foo>=1.2,<2');
    expect(poetry('^1.2,!=1.2.5')).toBe('foo>=1.2,<2.0,!=1.2.5');
    expect(poetry('==2.0')).toBe('foo==2.0');
    expect(poetry('^abc')).toBe('foo');
    expect(poetry('>=1.2 <2.0')).toBe('foo');
  });
});

describe('requirements files', () => {
  const REQUIREMENTS = String.raw`# Production requirements
-r base.txt
-c constraints.txt
--requirement other.txt
--index-url https://pypi.example.com/simple
-i https://pypi.example.com/simple
--extra-index-url https://extra.example.com/simple
-f ./wheels
--find-links ./wheels
--trusted-host pypi.example.com
--pre
--only-binary :all:
-e git+https://github.com/me/proj.git#egg=proj
-e .
--editable ./pkg

requests==2.31.0 \
    --hash=sha256:aaaa \
    --hash=sha256:bbbb
    # via -r requirements.in
Django>=4.2,<5  # web framework
numpy>=1.26 ; python_version >= "3.9"
uvicorn[standard] ~= 0.30
attrs (>=23.1)
flask==3.0.*
urllib3>=2 --config-settings=x=y
mylib @ git+https://github.com/me/mylib.git
https://example.com/pkg-1.0.tar.gz
git+https://github.com/me/other.git#egg=other
./local/pkg
../sibling
.
/abs/path
C:\pkgs\thing
dist/thing-1.0-py3-none-any.whl
thing-1.0-py3-none-any.whl
local.tar.gz
pydantic>=2,\
<3
# a comment that ends in a backslash \
sneaky==1.0
`;

  it('reads one requirement per line, without options, comments, markers, URLs and paths', () => {
    const found = deps(REQUIREMENTS, 'requirements');
    expect(found.map((d) => d.raw)).toEqual([
      'requests==2.31.0',
      'Django>=4.2,<5',
      'numpy>=1.26',
      'uvicorn[standard]~=0.30',
      'attrs>=23.1',
      'flask==3.0.*',
      'urllib3>=2',
      'pydantic>=2,<3',
      'sneaky==1.0',
    ]);
    expect(found[0]).toEqual({ ecosystem: 'pypi', name: 'requests', spec: '==2.31.0', raw: 'requests==2.31.0' });
    expect(found[3]).toEqual({ ecosystem: 'pypi', name: 'uvicorn', spec: '~= 0.30', raw: 'uvicorn[standard]~=0.30' });
  });

  it('copes with CRLF line endings and empty files', () => {
    expect(raws('requests>=2 \\\r\n  --hash=sha256:aaaa\r\nhttpx\r\n', 'requirements')).toEqual(['requests>=2', 'httpx']);
    expect(dependenciesIn('', 'requirements')).toEqual([]);
    expect(dependenciesIn('# only a comment\n\n', 'requirements')).toEqual([]);
  });
});

describe('Cargo.toml', () => {
  const CARGO = `
[package]
name = "app"
version = "0.1.0"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
tokio = "^1"
anyhow = "1"
regex = ">=1, <2"
log = "=0.4.21"
rand = "*"
futures = { features = ["std"] }
json = { package = "serde_json", version = "1.0.100" }
mine = { git = "https://github.com/me/mine" }
local = { path = "../local" }
internal = { version = "1", registry = "my-registry" }
explicit = { version = "2", registry = "crates-io" }
shared = { workspace = true }
weird = "not a version"

[dependencies.reqwest]
version = "0.12"
default-features = false

[dev-dependencies]
criterion = "0.5"

[build-dependencies]
cc = "1.0.90"

[target.'cfg(windows)'.dependencies]
winapi = { version = "0.3", features = ["winuser"] }

[target.x86_64-unknown-linux-gnu.dev-dependencies]
nix = "~0.28"

[target.'cfg(unix)'.build-dependencies.pkg-config]
version = "0.3"

[workspace.dependencies]
thiserror = "1.0"
member = { path = "crates/member" }
`;

  it('reads every dependency table, following renames and skipping git, path, registry and workspace ones', () => {
    expect(deps(CARGO, 'cargo')).toEqual([
      { ecosystem: 'crates', name: 'serde', spec: '1.0', raw: 'serde@1.0' },
      { ecosystem: 'crates', name: 'tokio', spec: '^1', raw: 'tokio@^1' },
      { ecosystem: 'crates', name: 'anyhow', spec: '1', raw: 'anyhow@1' },
      { ecosystem: 'crates', name: 'regex', spec: '>=1, <2', raw: 'regex@>=1, <2' },
      { ecosystem: 'crates', name: 'log', spec: '=0.4.21', raw: 'log@=0.4.21' },
      { ecosystem: 'crates', name: 'rand', spec: '*', raw: 'rand' },
      { ecosystem: 'crates', name: 'futures', spec: '', raw: 'futures' },
      { ecosystem: 'crates', name: 'serde_json', spec: '1.0.100', raw: 'serde_json@1.0.100' },
      { ecosystem: 'crates', name: 'explicit', spec: '2', raw: 'explicit@2' },
      // Cargo would reject the requirement, but the crate is still worth checking.
      { ecosystem: 'crates', name: 'weird', spec: 'not a version', raw: 'weird' },
      { ecosystem: 'crates', name: 'reqwest', spec: '0.12', raw: 'reqwest@0.12' },
      { ecosystem: 'crates', name: 'criterion', spec: '0.5', raw: 'criterion@0.5' },
      { ecosystem: 'crates', name: 'cc', spec: '1.0.90', raw: 'cc@1.0.90' },
      { ecosystem: 'crates', name: 'winapi', spec: '0.3', raw: 'winapi@0.3' },
      { ecosystem: 'crates', name: 'nix', spec: '~0.28', raw: 'nix@~0.28' },
      { ecosystem: 'crates', name: 'pkg-config', spec: '0.3', raw: 'pkg-config@0.3' },
      { ecosystem: 'crates', name: 'thiserror', spec: '1.0', raw: 'thiserror@1.0' },
    ]);
  });

  it('gives undefined for broken TOML', () => {
    expect(dependenciesIn('[dependencies\nserde = "1"', 'cargo')).toBeUndefined();
    expect(dependenciesIn('[dependencies]\nserde = "1"\nserde = "2"\n', 'cargo')).toBeUndefined();
    expect(dependenciesIn('', 'cargo')).toEqual([]);
  });
});

describe('addedDependencies', () => {
  const pkg = (sections: Record<string, Record<string, string>>) => JSON.stringify(sections, null, 2);

  it('finds new names and changed specs', () => {
    const before = pkg({ dependencies: { lodash: '^4.17.20', react: '^18.2.0' } });
    const after = pkg({ dependencies: { lodash: '^4.17.21', react: '^18.2.0', express: '^4.19.0' } });
    expect(added(before, after, 'package.json').map((d) => d.raw)).toEqual(['lodash@^4.17.21', 'express@^4.19.0']);
  });

  it('ignores whitespace in specs, moves between sections and removals', () => {
    const before = pkg({ dependencies: { vitest: '>=1.0.0 <2', chalk: '^5' }, devDependencies: { tsx: '^4' } });
    expect(added(before, pkg({ dependencies: { vitest: '>=1.0.0  <2' } }), 'package.json')).toEqual([]);
    const moved = pkg({ devDependencies: { vitest: '>=1.0.0 <2', chalk: '^5', tsx: '^4' } });
    expect(added(before, moved, 'package.json')).toEqual([]);
  });

  it('counts a second spec for a name it already has', () => {
    const before = pkg({ devDependencies: { react: '^18.2.0' } });
    const after = pkg({ devDependencies: { react: '^18.2.0' }, peerDependencies: { react: '>=16.8' } });
    expect(added(before, after, 'package.json').map((d) => d.raw)).toEqual(['react@>=16.8']);
  });

  it('compares npm alias targets, not alias names', () => {
    const before = pkg({ dependencies: { 'my-lodash': 'npm:lodash@^4' } });
    expect(added(before, pkg({ dependencies: { lodash: '^4' } }), 'package.json')).toEqual([]);
    const typo = pkg({ dependencies: { 'my-lodash': 'npm:lodahs@^4' } });
    expect(added(before, typo, 'package.json').map((d) => d.raw)).toEqual(['lodahs@^4']);
  });

  it('compares PyPI names the way the index does', () => {
    expect(added('Foo_Bar>=1\n', 'foo-bar >= 1\n', 'requirements')).toEqual([]);
    expect(added('Foo_Bar>=1\n', 'foo.bar>=2\n', 'requirements').map((d) => d.raw)).toEqual(['foo.bar>=2']);
    // Adding hashes or a marker doesn't change what is installed.
    const hashed = 'requests==2.31.0 --hash=sha256:aaaa ; python_version > "3"\n';
    expect(added('requests==2.31.0\n', hashed, 'requirements')).toEqual([]);
    const before = '[tool.poetry.dependencies]\nrequests = "^2.31"\n';
    expect(added(before, before.replace('2.31', '2.32'), 'pyproject')).toEqual([
      { ecosystem: 'pypi', name: 'requests', spec: '^2.32', raw: 'requests>=2.32,<3.0' },
    ]);
    expect(added(before, '[project]\ndependencies = ["Requests>=2.31"]\n', 'pyproject').map((d) => d.raw)).toEqual([
      'Requests>=2.31',
    ]);
  });

  it('compares crate names the way crates.io does', () => {
    expect(added('[dependencies]\nfoo-bar = "1"\n', '[dependencies]\nFoo_Bar = "1"\n', 'cargo')).toEqual([]);
    const after = '[dependencies]\nfoo-bar = { version = "1" }\nbaz = "0.1"\n';
    expect(added('[dependencies]\nfoo-bar = "1"\n', after, 'cargo')).toEqual([
      { ecosystem: 'crates', name: 'baz', spec: '0.1', raw: 'baz@0.1' },
    ]);
    const bumped = added('[dependencies]\nserde = "1"\n', '[dependencies]\nserde = "1.0.200"\n', 'cargo');
    expect(bumped.map((d) => d.raw)).toEqual(['serde@1.0.200']);
  });

  it('treats an unparseable before as empty and an unparseable after as nothing added', () => {
    const after = pkg({ dependencies: { a: '1' } });
    expect(added('', after, 'package.json').map((d) => d.raw)).toEqual(['a@1']);
    expect(added('{ broken', after, 'package.json').map((d) => d.raw)).toEqual(['a@1']);
    expect(added(after, '{ "dependencies": ', 'package.json')).toEqual([]);
    expect(added('[dependencies\n', '[dependencies]\nserde = "1"\n', 'cargo').map((d) => d.raw)).toEqual(['serde@1']);
    expect(added('[dependencies]\nserde = "1"\n', '[dependencies]\nserde = ', 'cargo')).toEqual([]);
  });
});
