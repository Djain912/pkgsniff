// pipenv: "pkgsniff pipenv install", Pipfile projects, and the hook for raw pipenv commands and
// Pipfile edits.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePypiSpec } from '../src/adapters/pypi.js';
import { parseArgs, splitArgs } from '../src/args.js';
import { detectProjects } from '../src/detect.js';
import { dependenciesAdded } from '../src/hook/edits.js';
import { addedDependencies, dependenciesIn, manifestKind } from '../src/hook/manifests.js';
import { hookRoute, mightInstall } from '../src/hook/prefilter.js';
import { findRawInstalls } from '../src/hook/raw-installs.js';
import { CLIENTS } from '../src/types.js';

describe('pkgsniff pipenv install', () => {
  it('is a Python package manager whose add command is install', () => {
    expect(CLIENTS.pipenv).toEqual({ ecosystem: 'pypi', display: 'pipenv', addVerb: 'install', restore: 'pipenv install' });
    expect(parseArgs(['pipenv', 'install', 'requests'])).toMatchObject({ command: 'install', client: 'pipenv', args: ['requests'] });
    expect(parseArgs(['pipenv', 'add', 'requests'])).toMatchObject({ command: 'install', client: 'pipenv', add: true });
    expect(parseArgs(['pipenv', 'check', 'requests'])).toMatchObject({ command: 'check', client: 'pipenv' });
  });

  it("separates packages from pipenv's own flags", () => {
    expect(splitArgs('install', 'pipenv', ['--dev', 'pytest'])).toEqual({ specs: ['pytest'], passthrough: ['--dev'], registry: undefined });
    expect(splitArgs('install', 'pipenv', ['-d', '--python', '3.12', 'pytest', '--categories', 'docs', 'mkdocs'])).toMatchObject({
      specs: ['pytest', 'mkdocs'],
      passthrough: ['-d', '--python', '3.12', '--categories', 'docs'],
    });
    // -e takes a path or URL: not a package to check.
    expect(splitArgs('install', 'pipenv', ['-e', '.', 'requests'])).toMatchObject({ specs: ['requests'] });
    expect(splitArgs('install', 'pipenv', ['-r', 'requirements.txt'])).toMatchObject({ specs: [] });
    expect(splitArgs('install', 'pipenv', ['--extras', 'docs', '--resolver', 'pip', '--config-settings', 'a=b', 'six'])).toMatchObject({ specs: ['six'] });
  });

  it('checks against the mirror pipenv installs from', () => {
    const mirror = 'https://mirror.example/simple';
    expect(splitArgs('install', 'pipenv', ['--pypi-mirror', mirror, 'requests']).registry).toBe(mirror);
    expect(splitArgs('install', 'pipenv', [`--pypi-mirror=${mirror}`, 'requests']).registry).toBe(mirror);
    expect(splitArgs('check', 'pipenv', ['--pypi-mirror', mirror, 'requests']).registry).toBe(mirror);
    // pipenv's argparse takes shortened flags.
    expect(splitArgs('install', 'pipenv', ['--pypi', mirror, 'requests']).registry).toBe(mirror);
  });

  it.each([
    [['--index', 'private', 'six'], /--index is not supported/],
    [['--extra-pip-args', '--extra-index-url https://evil.example/simple', 'six'], /--extra-pip-args is not supported/],
    [['--pre', 'six'], /--pre is not supported/],
    // pipenv's -i is --index, not pip's --index-url.
    [['-i', 'https://evil.example/simple', 'six'], /-i is not supported.*--pypi-mirror/],
    [['-ihttps://evil.example/simple', 'six'], /\(-i\) is not supported/],
    [['--ind', 'private', 'six'], /--ind \(--index\) is not supported/],
    [['--extra-pip', '--index-url=https://evil.example/simple', 'six'], /--extra-pip \(--extra-pip-args\) is not supported/],
  ])('refuses flags that change where packages come from: %j', (args, error) => {
    expect(() => splitArgs('install', 'pipenv', args)).toThrow(error);
  });
});

describe('Pipfile projects', () => {
  const project = (files: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), 'pkgsniff-'));
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(root, name), content);
    return root;
  };

  it.each([
    [{ Pipfile: '[packages]\nrequests = "*"\n' }, 'pipenv'],
    [{ Pipfile: '', 'Pipfile.lock': '{}' }, 'pipenv'],
    [{ 'Pipfile.lock': '{}', 'requirements.txt': 'requests\n' }, 'pipenv'],
    [{ Pipfile: '', 'uv.lock': '', 'pyproject.toml': '' }, 'uv'],
    [{ Pipfile: '', 'poetry.lock': '', 'pyproject.toml': '' }, 'poetry'],
  ])('%j uses %s', (files, client) => {
    expect(detectProjects(project(files))).toEqual([{ ecosystem: 'pypi', client }]);
  });
});

describe('the hook and raw pipenv commands', () => {
  const event = (command: string) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
  const suggestions = (cmd: string, opts = {}) => {
    expect(mightInstall(event(cmd)), `pre-check skipped: ${cmd}`).toBe(true);
    return findRawInstalls(cmd, opts).map((r) => r.suggestion);
  };

  it.each([
    ['pipenv install requests', 'pkgsniff pipenv install requests'],
    ['pipenv install --dev pytest', 'pkgsniff pipenv install --dev pytest'],
    ['pipenv install "requests[socks]>=2"', "pkgsniff pipenv install 'requests[socks]>=2'"],
    ['pipenv --python 3.12 install flask', 'pkgsniff pipenv install --python 3.12 flask'],
    ['python -m pipenv install requests', 'pkgsniff pipenv install requests'],
    ['pipenv run pip install requests', 'pkgsniff pip install requests'],
    ['pipenv --python 3.12 run pip install requests', 'pkgsniff pip install requests'],
    ['cd api && pipenv install httpx', 'pkgsniff pipenv install httpx'],
  ])('blocks %s', (cmd, suggestion) => {
    expect(suggestions(cmd)).toEqual([suggestion]);
  });

  it.each([
    'pipenv install', // what the Pipfile already lists
    'pipenv install --dev',
    'pipenv install -e .',
    'pipenv install -r requirements.txt',
    'pipenv install ./dist/mylib-1.0-py3-none-any.whl',
    'pipenv install git+https://github.com/psf/requests.git',
    'pipenv sync',
    'pipenv lock',
    'pipenv run pytest',
    'pipenv shell',
    'pipenv graph',
  ])('lets %s through', (cmd) => {
    expect(findRawInstalls(cmd)).toEqual([]);
  });

  // Both add a package they name that isn't in the Pipfile yet (checked with pipenv 2026.12.6), so
  // with a package named they are installs; with none, updates (hook-updates).
  it('blocks pipenv update and upgrade of named packages; whole-project updates only with hook-updates on', () => {
    expect(suggestions('pipenv update requests')).toEqual(['pkgsniff pipenv install requests']);
    expect(suggestions('pipenv upgrade six idna')).toEqual(['pkgsniff pipenv install six idna']);
    expect(findRawInstalls('pipenv update')).toEqual([]);
    expect(findRawInstalls('pipenv upgrade')).toEqual([]);
    const on = { updates: true };
    expect(suggestions('pipenv update requests', on)).toEqual(['pkgsniff pipenv install requests']);
    expect(suggestions('pipenv upgrade requests', on)).toEqual(['pkgsniff pipenv install requests']);
    expect(suggestions('pipenv update', on)[0]).toMatch(/^pkgsniff pipenv install <package>/);
  });
});

describe('the hook and Pipfile edits', () => {
  const PIPFILE = `[[source]]
url = "https://pypi.org/simple"
verify_ssl = true
name = "pypi"

[[source]]
url = "https://pkgs.acme.example/simple"
verify_ssl = true
name = "acme"

[packages]
requests = "*"
flask = "==3.0.0"
django = {version = ">=4.2", extras = ["bcrypt"]}
acme-billing = {version = "*", index = "acme"}
numpy = {version = "*", index = "pypi"}
mylib = {path = ".", editable = true}
fork = {git = "https://github.com/acme/fork.git", ref = "main"}

[dev-packages]
pytest = ">= 8"

[docs]
mkdocs = "*"

[requires]
python_version = "3.12"

[scripts]
test = "pytest"
`;

  it('reads [packages], [dev-packages] and other categories, but not sources, scripts or local packages', () => {
    const deps = dependenciesIn(PIPFILE, 'pipfile')!;
    expect(deps.map((d) => d.raw)).toEqual(['requests', 'flask==3.0.0', 'django[bcrypt]>=4.2', 'numpy', 'pytest>=8', 'mkdocs']);
    for (const d of deps) expect(parsePypiSpec(d.raw).name).toBe(d.name);
    expect(dependenciesIn('[packages\nbroken', 'pipfile')).toBeUndefined();
  });

  it('is recognised as a manifest, wherever it is', () => {
    expect(manifestKind('/repo/Pipfile')).toBe('pipfile');
    expect(manifestKind('C:\\repo\\api\\Pipfile')).toBe('pipfile');
    expect(manifestKind('/repo/Pipfile.lock')).toBeUndefined();
  });

  it('finds what an edit adds', () => {
    const before = '[packages]\nrequests = "*"\n';
    expect(addedDependencies(before, '[packages]\nrequests = "*"\nreqeusts = "*"\n', 'pipfile').map((d) => d.raw)).toEqual(['reqeusts']);
    expect(addedDependencies(before, '[packages]\nrequests = ">=2.32"\n', 'pipfile').map((d) => d.raw)).toEqual(['requests>=2.32']);
    expect(addedDependencies(before, before, 'pipfile')).toEqual([]);

    const file = '/repo/Pipfile';
    const edit = {
      tool_name: 'Edit',
      tool_input: { file_path: file, old_string: 'requests = "*"', new_string: 'requests = "*"\nhttpx = "*"' },
    };
    expect(dependenciesAdded(edit, () => before).map((d) => d.raw)).toEqual(['httpx']);
  });

  it('sends edits to a Pipfile to the edit check', () => {
    const edit = (file_path: string) => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path, old_string: 'a', new_string: 'b' } });
    expect(hookRoute(edit('/repo/Pipfile'))).toBe('edit');
    expect(hookRoute(edit('C:\\repo\\Pipfile'))).toBe('edit');
    expect(hookRoute(edit('/repo/Pipfile.lock'))).toBeUndefined();
  });
});
