import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findLockfiles, LOCKFILE_NAMES, lockfileDefaultsFor, lockfileEcosystem, parseLockfile, scanLockfile } from '../src/audit/lockfiles.js';

/** name@version of every package a lockfile pins, in the order found. */
const ids = (file: string, text: string): string[] => parseLockfile(file, text).map((p) => `${p.name}@${p.version}`);

const SHA = 'sha512-xwII0//EObnq89Ji5AKYQaRYiW/nZ3llSv29d49IuxPhKbtJoLP+9QUUZ4nVragQVtaVGeZrpB+ZtG/Pdy/POw==';

describe('lockfileEcosystem', () => {
  it('maps lockfile names, with or without a folder, to their ecosystem', () => {
    expect(lockfileEcosystem('package-lock.json')).toBe('npm');
    expect(lockfileEcosystem('npm-shrinkwrap.json')).toBe('npm');
    expect(lockfileEcosystem('/repo/web/pnpm-lock.yaml')).toBe('npm');
    expect(lockfileEcosystem('C:\\repo\\yarn.lock')).toBe('npm');
    expect(lockfileEcosystem('bun.lock')).toBe('npm');
    expect(lockfileEcosystem('poetry.lock')).toBe('pypi');
    expect(lockfileEcosystem('uv.lock')).toBe('pypi');
    expect(lockfileEcosystem('Pipfile.lock')).toBe('pypi');
    expect(lockfileEcosystem('requirements.txt')).toBe('pypi');
    expect(lockfileEcosystem('requirements-dev.txt')).toBe('pypi');
    expect(lockfileEcosystem('api/requirements_prod.txt')).toBe('pypi');
    expect(lockfileEcosystem('Cargo.lock')).toBe('crates');
  });

  it('knows nothing of files it does not read', () => {
    expect(lockfileEcosystem('bun.lockb')).toBeUndefined();
    expect(lockfileEcosystem('package.json')).toBeUndefined();
    expect(lockfileEcosystem('requirements.in')).toBeUndefined();
    expect(lockfileEcosystem('dev-requirements.txt')).toBeUndefined();
    expect(lockfileEcosystem('Cargo.toml')).toBeUndefined();
  });

  it('has an ecosystem for every name in LOCKFILE_NAMES', () => {
    for (const name of LOCKFILE_NAMES) expect(lockfileEcosystem(name), name).toBeDefined();
  });
});

describe('findLockfiles', () => {
  it('lists the lockfiles in a folder in LOCKFILE_NAMES order, as absolute paths', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pkgsniff-lockfiles-'));
    try {
      for (const name of [
        'Cargo.lock',
        'package-lock.json',
        'npm-shrinkwrap.json',
        'yarn.lock',
        'requirements_test.txt',
        'requirements.txt',
        'requirements-dev.txt',
        'bun.lockb',
        'README.md',
      ]) {
        writeFileSync(path.join(dir, name), '');
      }
      mkdirSync(path.join(dir, 'uv.lock')); // a folder, not a lockfile
      mkdirSync(path.join(dir, 'sub'));
      writeFileSync(path.join(dir, 'sub', 'poetry.lock'), ''); // not directly in dir

      const found = findLockfiles(dir);
      expect(found.map((f) => path.basename(f))).toEqual([
        'yarn.lock',
        'npm-shrinkwrap.json',
        'package-lock.json',
        'requirements.txt',
        'requirements-dev.txt',
        'requirements_test.txt',
        'Cargo.lock',
      ]);
      for (const file of found) {
        expect(path.isAbsolute(file)).toBe(true);
        expect(path.dirname(file)).toBe(path.resolve(dir));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns nothing for a folder that does not exist', () => {
    expect(findLockfiles(path.join(tmpdir(), 'pkgsniff-no-such-folder-3f9a'))).toEqual([]);
  });
});

describe('parseLockfile: package-lock.json', () => {
  const V3 = JSON.stringify({
    name: 'shop',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'shop', version: '1.0.0', workspaces: ['packages/*'], dependencies: { debug: '^4.3.4' } },
      'node_modules/@babel/code-frame': {
        version: '7.24.2',
        resolved: 'https://registry.npmjs.org/@babel/code-frame/-/code-frame-7.24.2.tgz',
        integrity: SHA,
        dev: true,
      },
      'node_modules/debug': {
        version: '4.3.4',
        resolved: 'https://registry.npmjs.org/debug/-/debug-4.3.4.tgz',
        integrity: SHA,
        dependencies: { ms: '2.1.2' },
      },
      'node_modules/debug/node_modules/ms': {
        version: '2.1.2',
        resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.2.tgz',
        integrity: SHA,
      },
      'node_modules/ms': { version: '2.1.3', resolved: 'https://registry.npmjs.org/ms/-/ms-2.1.3.tgz', integrity: SHA },
      // npm install string-width-cjs@npm:string-width@^4.2.0
      'node_modules/string-width-cjs': {
        name: 'string-width',
        version: '4.2.3',
        resolved: 'https://registry.npmjs.org/string-width/-/string-width-4.2.3.tgz',
        integrity: SHA,
      },
      'node_modules/string-width': {
        version: '4.2.3',
        resolved: 'https://registry.npmjs.org/string-width/-/string-width-4.2.3.tgz',
        integrity: SHA,
      },
      'node_modules/@shop/ui': { resolved: 'packages/ui', link: true },
      'packages/ui': { name: '@shop/ui', version: '0.1.0', dependencies: { 'left-pad': '1.3.0' } },
      'packages/ui/node_modules/left-pad': {
        version: '1.3.0',
        resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz',
        integrity: SHA,
      },
      'node_modules/my-fork': {
        version: '2.0.0',
        resolved: 'git+ssh://git@github.com/acme/my-fork.git#0123456789abcdef0123456789abcdef01234567',
        license: 'MIT',
      },
      'node_modules/vendored': { version: '1.0.0', resolved: 'file:vendor/vendored-1.0.0.tgz', integrity: SHA },
      'node_modules/remote-tgz': { version: '3.0.0', resolved: 'https://example.com/downloads/remote-tgz.tgz' },
      'node_modules/private': {
        version: '2.0.0',
        resolved: 'https://npm.internal.example/repository/npm/private/-/private-2.0.0.tgz',
        integrity: SHA,
      },
      'node_modules/fsevents': {
        version: '2.3.3',
        resolved: 'https://registry.npmjs.org/fsevents/-/fsevents-2.3.3.tgz',
        integrity: SHA,
        optional: true,
        os: ['darwin'],
      },
      // Shipped inside its parent's tarball: no resolved of its own.
      'node_modules/npm/node_modules/abbrev': { version: '2.0.0', inBundle: true },
    },
  });

  it('reads lockfileVersion 3 install paths, real names of aliases, and skips links, workspaces, git, files, private registries and bundled entries', () => {
    expect(ids('package-lock.json', V3)).toEqual([
      '@babel/code-frame@7.24.2',
      'debug@4.3.4',
      'ms@2.1.2',
      'ms@2.1.3',
      'string-width@4.2.3',
      'left-pad@1.3.0',
      'fsevents@2.3.3',
    ]);
    expect(scanLockfile('package-lock.json', V3).sourceSkipped).toBe(5);
  });

  it('reads npm-shrinkwrap.json the same way and tags every package npm', () => {
    const pkgs = parseLockfile('npm-shrinkwrap.json', V3);
    expect(pkgs).toHaveLength(7);
    expect(pkgs[0]).toEqual({ ecosystem: 'npm', name: '@babel/code-frame', version: '7.24.2' });
    expect(pkgs.every((p) => p.ecosystem === 'npm')).toBe(true);
  });

  it('prefers the packages map in lockfileVersion 2, which also has dependencies', () => {
    const v2 = JSON.stringify({
      name: 'shop',
      lockfileVersion: 2,
      packages: {
        '': { name: 'shop' },
        'node_modules/react': { version: '18.2.0', resolved: 'https://registry.npmjs.org/react/-/react-18.2.0.tgz' },
      },
      dependencies: {
        react: { version: '18.2.0', resolved: 'https://registry.npmjs.org/react/-/react-18.2.0.tgz' },
        'only-in-v1-section': { version: '1.0.0' },
      },
    });
    expect(ids('package-lock.json', v2)).toEqual(['react@18.2.0']);
  });

  it('walks the nested dependencies of lockfileVersion 1 and skips git, file and URL versions', () => {
    const v1 = JSON.stringify({
      name: 'legacy',
      version: '1.0.0',
      lockfileVersion: 1,
      requires: true,
      dependencies: {
        express: {
          version: '4.17.1',
          resolved: 'https://registry.npmjs.org/express/-/express-4.17.1.tgz',
          integrity: SHA,
          requires: { debug: '2.6.9' },
          dependencies: {
            debug: {
              version: '2.6.9',
              resolved: 'https://registry.npmjs.org/debug/-/debug-2.6.9.tgz',
              integrity: SHA,
              dependencies: {
                ms: { version: '2.0.0', resolved: 'https://registry.npmjs.org/ms/-/ms-2.0.0.tgz', integrity: SHA },
              },
            },
          },
        },
        '@types/node': {
          version: '14.14.31',
          resolved: 'https://registry.npmjs.org/@types/node/-/node-14.14.31.tgz',
          integrity: SHA,
          dev: true,
        },
        'my-fork': { version: 'github:acme/my-fork#0123abc', from: 'github:acme/my-fork' },
        'from-git': {
          version: 'git+https://github.com/acme/from-git.git#4567def',
          from: 'git+https://github.com/acme/from-git.git',
        },
        'local-lib': { version: 'file:../local-lib' },
        tarball: { version: 'https://example.com/tarball-1.0.0.tgz', integrity: SHA },
        'lodash-old': {
          version: 'npm:lodash@3.10.1',
          resolved: 'https://registry.npmjs.org/lodash/-/lodash-3.10.1.tgz',
          integrity: SHA,
        },
      },
    });
    expect(ids('package-lock.json', v1)).toEqual([
      'express@4.17.1',
      'debug@2.6.9',
      'ms@2.0.0',
      '@types/node@14.14.31',
      'lodash@3.10.1',
    ]);
  });

  it('accepts only HTTPS public npm registry tarballs and rejects spoofed or private hosts', () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/good': { version: '1.0.0', resolved: 'https://registry.npmjs.org/good/-/good-1.0.0.tgz' },
        'node_modules/yarn': { version: '1.0.0', resolved: 'https://registry.yarnpkg.com/yarn/-/yarn-1.0.0.tgz' },
        'node_modules/http': { version: '1.0.0', resolved: 'http://registry.npmjs.org/http/-/http-1.0.0.tgz' },
        'node_modules/spoof': { version: '1.0.0', resolved: 'https://registry.npmjs.org.evil.example/spoof/-/spoof-1.0.0.tgz' },
        'node_modules/creds': { version: '1.0.0', resolved: 'https://user:pass@registry.npmjs.org/creds/-/creds-1.0.0.tgz' },
        'node_modules/port': { version: '1.0.0', resolved: 'https://registry.npmjs.org:444/port/-/port-1.0.0.tgz' },
        'node_modules/private': { version: '1.0.0', resolved: 'https://npm.internal.example/private/-/private-1.0.0.tgz' },
        'node_modules/nonregistry': { version: '1.0.0', resolved: 'https://registry.npmjs.org/nonregistry-1.0.0.tgz' },
      },
    });
    expect(ids('package-lock.json', lock)).toEqual(['good@1.0.0', 'yarn@1.0.0']);
    expect(scanLockfile('package-lock.json', lock).sourceSkipped).toBe(6);
  });

  it('reads a file with a byte order mark and a project with no dependencies', () => {
    expect(ids('package-lock.json', `\uFEFF{"lockfileVersion":3,"packages":{"":{"name":"empty"}}}`)).toEqual([]);
    expect(ids('package-lock.json', '{"name":"old","lockfileVersion":1}')).toEqual([]);
  });

  it('throws a clear error for text that is not a lockfile', () => {
    expect(() => parseLockfile('package-lock.json', '{"lockfileVersion": 3, "packages": {')).toThrow(
      /package-lock\.json is not valid JSON/,
    );
    expect(() => parseLockfile('package-lock.json', '[]')).toThrow(/package-lock\.json should hold a JSON object/);
  });
});

describe('parseLockfile: pnpm-lock.yaml', () => {
  it('reads v5 keys and drops their peer suffixes', () => {
    const v5 = `lockfileVersion: 5.4

importers:

  .:
    specifiers:
      '@emotion/react': ^11.10.6
      local-lib: link:../local-lib
      react-dom: ^18.2.0
    dependencies:
      '@emotion/react': 11.10.6_kzrn4yqq7avxkhkrlkqhcssr4a
      local-lib: link:../local-lib
      react-dom: 18.2.0_react@18.2.0

packages:

  /@babel/runtime/7.21.0:
    resolution: {integrity: ${SHA}}
    engines: {node: '>=6.9.0'}
    dependencies:
      regenerator-runtime: 0.13.11
    dev: false

  /@emotion/react/11.10.6_kzrn4yqq7avxkhkrlkqhcssr4a:
    resolution: {integrity: ${SHA}}
    peerDependencies:
      react: '>=16.8.0'
    dev: false

  /js-tokens/4.0.0:
    resolution: {integrity: ${SHA}}
    dev: false

  /react-dom/18.2.0_react@18.2.0:
    resolution: {integrity: ${SHA}}
    peerDependencies:
      react: ^18.2.0
    dependencies:
      loose-envify: 1.4.0
      react: 18.2.0
      scheduler: 0.23.0
    dev: false

  github.com/acme/forked/0123456789abcdef:
    resolution: {tarball: https://codeload.github.com/acme/forked/tar.gz/0123456789abcdef}
    name: forked
    version: 1.0.0
    dev: false

  file:../vendor/pkg-1.0.0.tgz:
    resolution: {integrity: ${SHA}, tarball: file:../vendor/pkg-1.0.0.tgz}
    name: pkg
    version: 1.0.0
    dev: false
`;
    expect(ids('pnpm-lock.yaml', v5)).toEqual([
      '@babel/runtime@7.21.0',
      '@emotion/react@11.10.6',
      'js-tokens@4.0.0',
      'react-dom@18.2.0',
    ]);
  });

  it('reads v6 keys, (peer) suffixes, explicit long keys and public registry tarballs, skipping non-public ones', () => {
    const v6 = `lockfileVersion: '6.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

dependencies:
  local-lib:
    specifier: link:../local-lib
    version: link:../local-lib
  react:
    specifier: ^18.2.0
    version: 18.2.0

packages:

  /@types/react@18.2.0:
    resolution: {integrity: ${SHA}}
    dependencies:
      csstype: 3.1.2
    dev: true

  /react@18.2.0:
    resolution: {integrity: ${SHA}}
    engines: {node: '>=0.10.0'}
    dependencies:
      loose-envify: 1.4.0
    dev: false

  /use-sync-external-store@1.2.0(react@18.2.0):
    resolution: {integrity: ${SHA}}
    peerDependencies:
      react: ^16.8.0 || ^17.0.0 || ^18.0.0
    dependencies:
      react: 18.2.0
    dev: false

  ? /@tanstack/react-query@5.0.0(@types/react@18.2.0)(react-dom@18.2.0)(react@18.2.0)
  :
    resolution: {integrity: ${SHA}}
    dev: false

  /private-pkg@2.0.0:
    resolution: {integrity: ${SHA}, tarball: https://npm.internal.example/private-pkg/-/private-pkg-2.0.0.tgz}
    dev: false

  github.com/acme/forked/0123abc:
    resolution: {tarball: https://codeload.github.com/acme/forked/tar.gz/0123abc}
    name: forked
    version: 1.0.0
    dev: false

  file:packages/local:
    resolution: {directory: packages/local, type: directory}
    name: local
    version: 0.0.0
    dev: false
`;
    expect(ids('pnpm-lock.yaml', v6)).toEqual([
      '@types/react@18.2.0',
      'react@18.2.0',
      'use-sync-external-store@1.2.0',
      '@tanstack/react-query@5.0.0',
    ]);
    expect(scanLockfile('pnpm-lock.yaml', v6).sourceSkipped).toBe(1);
  });

  it('reads only packages: in v9, not snapshots:, and skips git, tarball URL and file entries', () => {
    const v9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      '@tanstack/react-query':
        specifier: ^5.0.0
        version: 5.0.0(react@18.3.1)
      forked:
        specifier: github:acme/forked
        version: https://codeload.github.com/acme/forked/tar.gz/0123abc
      ui:
        specifier: workspace:*
        version: link:packages/ui

  packages/ui:
    dependencies:
      react:
        specifier: ^18.3.1
        version: 18.3.1

packages:

  '@tanstack/query-core@5.0.0':
    resolution: {integrity: ${SHA}}

  '@tanstack/react-query@5.0.0':
    resolution: {integrity: ${SHA}}
    peerDependencies:
      react: ^18.0.0

  forked@https://codeload.github.com/acme/forked/tar.gz/0123abc:
    resolution: {tarball: https://codeload.github.com/acme/forked/tar.gz/0123abc}
    version: 1.0.0

  from-git@git+https://github.com/acme/from-git.git#4567def:
    resolution: {commit: 4567def, repo: https://github.com/acme/from-git.git, type: git}
    version: 2.0.0

  local@file:vendor/local:
    resolution: {directory: vendor/local, type: directory}
    version: 0.0.0

  js-tokens@4.0.0:
    resolution: {integrity: ${SHA}}

  loose-envify@1.4.0:
    resolution: {integrity: ${SHA}}
    hasBin: true

  react@18.3.1:
    resolution: {integrity: ${SHA}}
    engines: {node: '>=0.10.0'}

snapshots:

  '@tanstack/query-core@5.0.0': {}

  '@tanstack/react-query@5.0.0(react@18.3.1)':
    dependencies:
      '@tanstack/query-core': 5.0.0
      react: 18.3.1

  only-in-snapshots@9.9.9: {}

  js-tokens@4.0.0: {}

  loose-envify@1.4.0:
    dependencies:
      js-tokens: 4.0.0

  react@18.3.1:
    dependencies:
      loose-envify: 1.4.0
`;
    expect(ids('pnpm-lock.yaml', v9)).toEqual([
      '@tanstack/query-core@5.0.0',
      '@tanstack/react-query@5.0.0',
      'js-tokens@4.0.0',
      'loose-envify@1.4.0',
      'react@18.3.1',
    ]);
  });

  it('reads CRLF line endings and an empty packages map', () => {
    const crlf = ["lockfileVersion: '9.0'", '', 'packages:', '', '  ms@2.1.3:', `    resolution: {integrity: ${SHA}}`, '']
      .join('\r\n');
    expect(ids('pnpm-lock.yaml', crlf)).toEqual(['ms@2.1.3']);
    expect(ids('pnpm-lock.yaml', "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\npackages: {}\n")).toEqual([]);
  });

  it('throws when there is no lockfileVersion', () => {
    expect(() => parseLockfile('pnpm-lock.yaml', 'hello: world\n')).toThrow(/pnpm-lock\.yaml has no lockfileVersion/);
  });
});

describe('parseLockfile: yarn.lock', () => {
  it('reads classic v1 entries and keeps only registry tarballs', () => {
    const classic = `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1


"@babel/code-frame@^7.0.0", "@babel/code-frame@^7.22.13":
  version "7.22.13"
  resolved "https://registry.yarnpkg.com/@babel/code-frame/-/code-frame-7.22.13.tgz#e3c1c099402598483b7a8c46a721d1038803755e"
  integrity ${SHA}
  dependencies:
    "@babel/highlight" "^7.22.13"
    chalk "^2.4.2"

chalk@^2.4.2:
  version "2.4.2"
  resolved "https://registry.yarnpkg.com/chalk/-/chalk-2.4.2.tgz#cd42541677a54333cf541a49108c1432b44c9424"
  integrity ${SHA}
  dependencies:
    ansi-styles "^3.2.1"

forked@acme/forked:
  version "1.0.0"
  resolved "https://codeload.github.com/acme/forked/tar.gz/0123456789abcdef"

"from-git@git+https://github.com/acme/from-git.git#v2":
  version "2.0.0"
  resolved "git+https://github.com/acme/from-git.git#4567def"

"local@file:./vendor/local":
  version "0.0.0"

lodash@4.17.21, lodash@^4.17.20:
  version "4.17.21"
  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.21.tgz#679591c564c3bffaae8454cf0b3df370c3d6911c"
  integrity ${SHA}

"string-width-cjs@npm:string-width@^4.2.0":
  version "4.2.3"
  resolved "https://registry.yarnpkg.com/string-width/-/string-width-4.2.3.tgz#269c7117d27b05ad2e536830a8ec895ef9c6d010"
  integrity ${SHA}

"string-width@^4.1.0", "string-width@^4.2.0":
  version "4.2.3"
  resolved "https://registry.yarnpkg.com/string-width/-/string-width-4.2.3.tgz#269c7117d27b05ad2e536830a8ec895ef9c6d010"
  integrity ${SHA}
`;
    expect(ids('yarn.lock', classic)).toEqual([
      '@babel/code-frame@7.22.13',
      'chalk@2.4.2',
      'lodash@4.17.21',
      'string-width@4.2.3',
    ]);
  });

  it('reads Berry resolutions: public npm and patched npm packages only', () => {
    const berry = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 8
  cacheKey: 10c0

"@babel/code-frame@npm:^7.0.0":
  version: 7.24.2
  resolution: "@babel/code-frame@npm:7.24.2"
  dependencies:
    "@babel/highlight": "npm:^7.24.2"
    picocolors: "npm:^1.0.0"
  checksum: 10c0/d1d4cba89475ab6aab7a88242e1fd73b15ecb9f30c109b69752956434d10a26a52cbd37727c4eca104b6d45227bd1dfce39a6a6f4a14c9b2f07f871e968cf406
  languageName: node
  linkType: hard

"forked@https://github.com/acme/forked.git#commit=0123abc":
  version: 1.0.0
  resolution: "forked@https://github.com/acme/forked.git#commit=0123abc"
  languageName: node
  linkType: hard

"lib@link:../lib::locator=shop%40workspace%3A.":
  version: 0.0.0-use.local
  resolution: "lib@link:../lib::locator=shop%40workspace%3A."
  languageName: node
  linkType: soft

"portal-lib@portal:../portal-lib::locator=shop%40workspace%3A.":
  version: 0.0.0-use.local
  resolution: "portal-lib@portal:../portal-lib::locator=shop%40workspace%3A."
  languageName: node
  linkType: soft

"private@npm:^2.0.0":
  version: 2.0.0
  resolution: "private@npm:2.0.0::__archiveUrl=https%3A%2F%2Fnpm.internal.example%2Fprivate%2F-%2Fprivate-2.0.0.tgz"
  languageName: node
  linkType: hard

"remote@https://example.com/remote-1.0.0.tgz":
  version: 1.0.0
  resolution: "remote@https://example.com/remote-1.0.0.tgz"
  languageName: node
  linkType: hard

"resolve@patch:resolve@npm%3A^1.22.0#optional!builtin<compat/resolve>":
  version: 1.22.8
  resolution: "resolve@patch:resolve@npm%3A1.22.8#optional!builtin<compat/resolve>::version=1.22.8&hash=c3c19d"
  languageName: node
  linkType: hard

"shop@workspace:.":
  version: 0.0.0-use.local
  resolution: "shop@workspace:."
  dependencies:
    lib: "link:../lib"
    typescript: "npm:^5.4.0"
  languageName: unknown
  linkType: soft

"string-width-cjs@npm:string-width@^4.2.0, string-width@npm:^4.1.0":
  version: 4.2.3
  resolution: "string-width@npm:4.2.3"
  languageName: node
  linkType: hard

"typescript@npm:^5.4.0":
  version: 5.4.5
  resolution: "typescript@npm:5.4.5"
  languageName: node
  linkType: hard

"typescript@patch:typescript@npm%3A^5.4.0#optional!builtin<compat/typescript>":
  version: 5.4.5
  resolution: "typescript@patch:typescript@npm%3A5.4.5#optional!builtin<compat/typescript>::version=5.4.5&hash=5adc0c"
  languageName: node
  linkType: hard

"vendored@file:./vendored.tgz::locator=shop%40workspace%3A.":
  version: 1.0.0
  resolution: "vendored@file:./vendored.tgz#./vendored.tgz::hash=0a1b2c&locator=shop%40workspace%3A."
  languageName: node
  linkType: hard

? "@types/a@npm:^1.0.0, @types/a@npm:^1.0.1"
:
  version: 1.0.1
  resolution: "@types/a@npm:1.0.1"
  languageName: node
  linkType: hard
`;
    expect(ids('yarn.lock', berry)).toEqual([
      '@babel/code-frame@7.24.2',
      'resolve@1.22.8',
      'string-width@4.2.3',
      'typescript@5.4.5',
      '@types/a@1.0.1',
    ]);
    expect(scanLockfile('yarn.lock', berry).sourceSkipped).toBe(1);
  });

  it('accepts a Berry __archiveUrl only on a public npm registry host', () => {
    const archive = encodeURIComponent('https://registry.npmjs.org/public/-/public-1.0.0.tgz');
    const lock = `__metadata:
  version: 8

"public@npm:^1.0.0":
  version: 1.0.0
  resolution: "public@npm:1.0.0::__archiveUrl=${archive}"

"internal@npm:^2.0.0":
  version: 2.0.0
  resolution: "internal@npm:2.0.0::__archiveUrl=${encodeURIComponent('https://npm.internal.example/internal/-/internal-2.0.0.tgz')}"

"spoofed@npm:^3.0.0":
  version: 3.0.0
  resolution: "spoofed@npm:3.0.0::__archiveUrl=${encodeURIComponent('https://registry.npmjs.org.evil.example/spoofed/-/spoofed-3.0.0.tgz')}"
`;
    expect(ids('yarn.lock', lock)).toEqual(['public@1.0.0']);
    expect(scanLockfile('yarn.lock', lock).sourceSkipped).toBe(2);
  });

  it('reads an empty lockfile and throws on merge-conflict markers', () => {
    expect(ids('yarn.lock', '# yarn lockfile v1\n\n')).toEqual([]);
    const conflicted = `# yarn lockfile v1

ms@^2.1.1:
<<<<<<< HEAD
  version "2.1.2"
=======
  version "2.1.3"
>>>>>>> feature
`;
    expect(() => parseLockfile('yarn.lock', conflicted)).toThrow(/yarn\.lock could not be read: .*line 4/);
  });
});

describe('parseLockfile: bun.lock', () => {
  const BUN = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "shop",
      "dependencies": {
        "@tanstack/react-query": "^5.0.0",
        "forked": "github:acme/forked",
        "local": "file:./vendor/local",
        "react": "^18.3.1",
        "string-width-cjs": "npm:string-width@^4.2.0",
      },
    },
    "packages/ui": {
      "name": "@shop/ui",
      "dependencies": {
        "react": "18.2.0",
      },
    },
  },
  "packages": {
    "@shop/ui": ["@shop/ui@workspace:packages/ui"],

    "@tanstack/query-core": ["@tanstack/query-core@5.0.0", "", {}, "${SHA}"],

    "@tanstack/react-query": ["@tanstack/react-query@5.0.0", "", { "dependencies": { "@tanstack/query-core": "5.0.0" }, "peerDependencies": { "react": "^18 || ^19" } }, "${SHA}"],

    "forked": ["forked@github:acme/forked#0123abc", {}, "acme-forked-0123abc"],

    "local": ["local@file:vendor/local", {}],

    "private": ["private@2.0.0", "https://npm.internal.example/", {}, "${SHA}"],

    "react": ["react@18.3.1", "", { "dependencies": { "loose-envify": "^1.1.0" } }, "${SHA}"],

    "remote": ["remote@https://example.com/remote-1.0.0.tgz", {}],

    "string-width-cjs": ["string-width@4.2.3", "", { "dependencies": { "emoji-regex": "^8.0.0" } }, "${SHA}"],

    "tricky": ["tricky@1.0.0", "", { "bin": { "tricky": "bin/a,}//b.js" } }, "${SHA}"],

    "@shop/ui/react": ["react@18.2.0", "", { "dependencies": { "loose-envify": "^1.1.0" } }, "${SHA}"],
  }
}
`;

  it('reads JSONC with trailing commas and keeps only public-registry name@version entries', () => {
    expect(ids('bun.lock', BUN)).toEqual([
      '@tanstack/query-core@5.0.0',
      '@tanstack/react-query@5.0.0',
      'react@18.3.1',
      'string-width@4.2.3',
      'tricky@1.0.0',
      'react@18.2.0',
    ]);
    expect(scanLockfile('bun.lock', BUN).sourceSkipped).toBe(1);
  });

  it('accepts an explicit public registry URL and rejects non-public ones', () => {
    const lock = JSON.stringify({
      lockfileVersion: 1,
      packages: {
        public: ['public@1.0.0', 'https://registry.npmjs.org/', {}, SHA],
        yarn: ['yarn-pkg@2.0.0', 'https://registry.yarnpkg.com/', {}, SHA],
        internal: ['internal@3.0.0', 'https://npm.internal.example/', {}, SHA],
        http: ['insecure@4.0.0', 'http://registry.npmjs.org/', {}, SHA],
        missing: ['missing@5.0.0', null, {}],
      },
    });
    expect(ids('bun.lock', lock)).toEqual(['public@1.0.0', 'yarn-pkg@2.0.0']);
    expect(scanLockfile('bun.lock', lock).sourceSkipped).toBe(3);
  });

  it('ignores comments outside strings', () => {
    const commented = `{
  // written by hand
  "lockfileVersion": 1, /* old */
  "packages": { "ms": ["ms@2.1.3", "", {}, "${SHA}"], },
}`;
    expect(ids('bun.lock', commented)).toEqual(['ms@2.1.3']);
  });

  it('refuses the binary bun.lockb and broken text', () => {
    expect(() => parseLockfile('bun.lockb', '\u0000\u0001binary')).toThrow(/bun\.lockb is a binary lockfile/);
    expect(() => parseLockfile('bun.lock', '{ "packages": { "ms": ["ms@2.1.3"')).toThrow(/bun\.lock is not valid JSON/);
  });
});

describe('parseLockfile: poetry.lock', () => {
  it('keeps PyPI packages and skips git, directory, file, url and private index sources', () => {
    const poetry = `# This file is automatically @generated by Poetry 1.8.2 and should not be changed by hand.

[[package]]
name = "certifi"
version = "2024.2.2"
description = "Python package for providing Mozilla's CA Bundle."
optional = false
python-versions = ">=3.6"
files = [
    {file = "certifi-2024.2.2-py3-none-any.whl", hash = "sha256:dc383c07b76109f368f6106eee2b593b04a011ea4d55f652c6ca24a754d1cdd1"},
    {file = "certifi-2024.2.2.tar.gz", hash = "sha256:0569859f95fc761b18b45ef421b1290a0f65f147e92a1e5eb3e635f9a5e4e66f"},
]

[[package]]
name = "flask-utils"
version = "0.3.0"
description = ""
optional = false
python-versions = "*"
files = []
develop = false

[package.dependencies]
flask = ">=2"

[package.source]
type = "git"
url = "https://github.com/acme/flask-utils.git"
reference = "main"
resolved_reference = "0123456789abcdef0123456789abcdef01234567"

[[package]]
name = "local-lib"
version = "0.1.0"
description = ""
optional = false
python-versions = "^3.11"
files = []
develop = true

[package.source]
type = "directory"
url = "../local-lib"

[[package]]
name = "wheel-file"
version = "1.0.0"
description = ""
optional = false
python-versions = "*"
files = [
    {file = "wheel_file-1.0.0-py3-none-any.whl", hash = "sha256:abc"},
]

[package.source]
type = "file"
url = "vendor/wheel_file-1.0.0-py3-none-any.whl"

[[package]]
name = "remote"
version = "2.0.0"
description = ""
optional = false
python-versions = "*"
files = [
    {file = "remote-2.0.0.tar.gz", hash = "sha256:def"},
]

[package.source]
type = "url"
url = "https://example.com/remote-2.0.0.tar.gz"

[[package]]
name = "internal-tools"
version = "4.1.0"
description = "Internal helpers"
optional = false
python-versions = ">=3.9"
files = [
    {file = "internal_tools-4.1.0-py3-none-any.whl", hash = "sha256:123"},
]

[package.source]
type = "legacy"
url = "https://pypi.internal.example/simple"
reference = "internal"

[[package]]
name = "Requests"
version = "2.31.0"
description = "Python HTTP for Humans."
optional = false
python-versions = ">=3.7"
files = [
    {file = "requests-2.31.0-py3-none-any.whl", hash = "sha256:58cd2187c01e70e6e26505bca751777aa9f2ee0b7f4300988b709f44e013003f"},
]

[package.dependencies]
certifi = ">=2017.4.17"
charset-normalizer = ">=2,<4"
typing-extensions = {version = ">=4.0", markers = "python_version < \\"3.11\\""}

[package.extras]
socks = ["PySocks (>=1.5.6,!=1.5.7)"]
use-chardet-on-py3 = ["chardet (>=3.0.2,<6)"]

[[package]]
name = "six"
version = "1.16.0"
description = "Python 2 and 3 compatibility utilities"
optional = false
python-versions = ">=2.7, !=3.0.*, !=3.1.*, !=3.2.*"
files = []

[package.source]
type = "legacy"
url = "https://pypi.org/simple"
reference = "pypi-explicit"

[metadata]
lock-version = "2.0"
python-versions = "^3.11"
content-hash = "3c1e1a6d9e0f7a2b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b"
`;
    const scanned = scanLockfile('poetry.lock', poetry);
    expect(scanned.packages.map((p) => `${p.name}@${p.version}`)).toEqual(['certifi@2024.2.2', 'Requests@2.31.0', 'six@1.16.0']);
    expect(scanned.packages.every((p) => p.ecosystem === 'pypi')).toBe(true);
    expect(scanned.sourceSkipped).toBe(5);
  });

  it('reads the old format with [metadata.files]', () => {
    const old = `[[package]]
name = "six"
version = "1.16.0"
description = "Python 2 and 3 compatibility utilities"
category = "main"
optional = false
python-versions = ">=2.7, !=3.0.*, !=3.1.*, !=3.2.*"

[metadata]
lock-version = "1.1"
python-versions = "^3.8"
content-hash = "abc"

[metadata.files]
six = [
    {file = "six-1.16.0-py2.py3-none-any.whl", hash = "sha256:8abb2f1d86890a2dfb989f9a77cfcfd3e47c2a354b01111771326f8aa26e0254"},
]
`;
    expect(ids('poetry.lock', old)).toEqual(['six@1.16.0']);
  });

  it('throws a clear error for broken TOML', () => {
    expect(() => parseLockfile('poetry.lock', '[[package]]\nname = "x\n')).toThrow(/poetry\.lock could not be read/);
  });
});

describe('parseLockfile: uv.lock', () => {
  it('keeps registry sources only', () => {
    const uv = `version = 1
revision = 2
requires-python = ">=3.12"

[manifest]
members = [
    "shop",
    "shop-utils",
]

[[package]]
name = "anyio"
version = "4.3.0"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "idna" },
    { name = "sniffio" },
]
sdist = { url = "https://files.pythonhosted.org/packages/db/4d/anyio-4.3.0.tar.gz", hash = "sha256:f75253795a87df48568485fd18cdd2a3fa5c4f7c5be8e5e36637733fce06fed6", size = 159642, upload-time = "2024-02-19T08:36:28.641Z" }
wheels = [
    { url = "https://files.pythonhosted.org/packages/14/fd/anyio-4.3.0-py3-none-any.whl", hash = "sha256:048e05d0f6caeed70d731f3db756d35dcc1f35747c8c403364a8332c630441b8", size = 85584, upload-time = "2024-02-19T08:36:26.842Z" },
]

[[package]]
name = "from-git"
version = "1.0.0"
source = { git = "https://github.com/acme/from-git?rev=main#0123456789abcdef0123456789abcdef01234567" }

[[package]]
name = "from-url"
version = "2.0.0"
source = { url = "https://example.com/from_url-2.0.0-py3-none-any.whl" }
wheels = [
    { url = "https://example.com/from_url-2.0.0-py3-none-any.whl", hash = "sha256:abc" },
]

[[package]]
name = "local-dir"
version = "0.2.0"
source = { directory = "vendor/local-dir" }

[[package]]
name = "local-wheel"
version = "1.0.0"
source = { path = "vendor/local_wheel-1.0.0-py3-none-any.whl" }

[[package]]
name = "pytest"
version = "8.1.1"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "colorama", marker = "sys_platform == 'win32'" },
    { name = "iniconfig" },
]

[package.optional-dependencies]
testing = [
    { name = "hypothesis" },
]

[[package]]
name = "shop"
version = "0.1.0"
source = { virtual = "." }
dependencies = [
    { name = "anyio" },
    { name = "shop-utils" },
]

[package.metadata]
requires-dist = [
    { name = "anyio", specifier = ">=4" },
    { name = "shop-utils", editable = "packages/utils" },
]

[package.metadata.requires-dev]
dev = [{ name = "pytest", specifier = ">=8" }]

[[package]]
name = "shop-utils"
version = "0.1.0"
source = { editable = "packages/utils" }

[[package]]
name = "torch"
version = "2.3.0+cpu"
source = { registry = "https://download.pytorch.org/whl/cpu" }

[[package]]
name = "internal"
version = "1.2.3"
source = { registry = "https://pypi.internal.example/simple" }
`;
    const scanned = scanLockfile('uv.lock', uv);
    expect(scanned.packages.map((p) => `${p.name}@${p.version}`)).toEqual(['anyio@4.3.0', 'pytest@8.1.1', 'torch@2.3.0+cpu']);
    expect(scanned.sourceSkipped).toBe(7);
  });

  it('skips packages without a version (dynamic editable projects)', () => {
    expect(ids('uv.lock', 'version = 1\n\n[[package]]\nname = "app"\nsource = { editable = "." }\n')).toEqual([]);
  });
});

describe('parseLockfile: Pipfile.lock', () => {
  it('reads == pins from every package group and skips git, path and file entries', () => {
    const pipfile = JSON.stringify({
      _meta: {
        hash: { sha256: '7f3a' },
        'pipfile-spec': 6,
        requires: { python_version: '3.11' },
        sources: [
          { name: 'pypi', url: 'https://pypi.org/simple', verify_ssl: true },
          { name: 'internal', url: 'https://pypi.internal.example/simple', verify_ssl: true },
        ],
      },
      default: {
        certifi: { hashes: ['sha256:0569'], markers: "python_version >= '3.6'", version: '==2024.2.2' },
        requests: { hashes: ['sha256:58cd'], index: 'pypi', version: '==2.31.0' },
        'internal-tools': { index: 'internal', version: '==1.2.3' },
        'unknown-index': { index: 'missing', version: '==1.0.0' },
        'my-fork': { git: 'https://github.com/acme/my-fork.git', ref: '0123abc' },
        'local-lib': { editable: true, path: './local-lib' },
        wheel: { file: 'https://example.com/wheel-1.0-py3-none-any.whl', version: '==1.0' },
        unpinned: { version: '*' },
      },
      develop: {
        certifi: { hashes: ['sha256:0569'], version: '==2024.2.2' },
        pytest: { hashes: ['sha256:ac97'], index: 'pypi', markers: "python_version >= '3.8'", version: '==8.1.1' },
      },
      docs: { sphinx: { hashes: ['sha256:1e09'], version: '==7.2.6' } },
    });
    const scanned = scanLockfile('Pipfile.lock', pipfile);
    expect(scanned.packages.map((p) => `${p.name}@${p.version}`)).toEqual([
      'certifi@2024.2.2',
      'requests@2.31.0',
      'pytest@8.1.1',
      'sphinx@7.2.6',
    ]);
    expect(scanned.sourceSkipped).toBe(3); // private index, unknown index, and pinned file entry
  });

  it('skips entries when the default pypi source itself is not public', () => {
    const pipfile = JSON.stringify({
      _meta: { sources: [{ name: 'pypi', url: 'https://pypi.internal.example/simple' }] },
      default: {
        internal: { version: '==1.0.0' },
        explicit: { index: 'pypi', version: '==2.0.0' },
      },
    });
    const scanned = scanLockfile('Pipfile.lock', pipfile);
    expect(scanned.packages).toEqual([]);
    expect(scanned.sourceSkipped).toBe(2);
  });

  it('throws a clear error for text that is not a lockfile', () => {
    expect(() => parseLockfile('Pipfile.lock', '[1, 2]')).toThrow(/Pipfile\.lock should hold a JSON object/);
  });
});

describe('parseLockfile: requirements.txt', () => {
  const REQS = `#
# This file is autogenerated by pip-compile with Python 3.11
# by the following command:
#
#    pip-compile --generate-hashes requirements.in
#
--index-url https://pypi.org/simple
--extra-index-url https://download.pytorch.org/whl/cpu

certifi==2024.2.2 \\
    --hash=sha256:0569859f95fc761b18b45ef421b1290a0f65f147e92a1e5eb3e635f9a5e4e66f \\
    --hash=sha256:dc383c07b76109f368f6106eee2b593b04a011ea4d55f652c6ca24a754d1cdd1
    # via requests
colorama==0.4.6 ; sys_platform == "win32" \\
    --hash=sha256:08695f5cb7ed6e0531a20572697297273c47b8cae5a63ffc6d6ed5c201be6e44
    # via pytest
requests[socks,use-chardet-on-py3]==2.31.0  # pinned for TLS
Django===4.2.11
-r requirements-dev.txt
-c constraints.txt
-e git+https://github.com/acme/forked.git#egg=forked
-e .
./vendor/local_lib-1.0.0-py3-none-any.whl
https://example.com/pkg-1.0.tar.gz#egg=pkg
pkg-from-url @ https://example.com/pkg_from_url-1.0-py3-none-any.whl
git+https://github.com/acme/other.git@v1#egg=other
flask>=3.0
numpy==1.*
pandas==2.2.1,!=2.2.0
urllib3 == 2.2.1
# old-pin==1.0.0
torch==2.3.0+cpu --index-url https://download.pytorch.org/whl/cpu
zope.interface==6.2
# a comment that ends in a backslash \\
six==1.16.0
`;

  it('keeps exact == and === pins and skips options, ranges, URLs and paths', () => {
    expect(ids('requirements.txt', REQS)).toEqual([
      'certifi@2024.2.2',
      'colorama@0.4.6',
      'requests@2.31.0',
      'Django@4.2.11',
      'urllib3@2.2.1',
      'torch@2.3.0+cpu',
      'zope.interface@6.2',
      'six@1.16.0',
    ]);
  });

  it('reads any requirements*.txt name, CRLF line endings and a continuation on the last line', () => {
    const crlf = 'attrs==23.2.0 \\\r\n    --hash=sha256:99b8\r\nidna==3.6 \\';
    expect(ids('requirements-dev.txt', crlf)).toEqual(['attrs@23.2.0', 'idna@3.6']);
    expect(parseLockfile('requirements_prod.txt', 'attrs==23.2.0\n')[0]?.ecosystem).toBe('pypi');
  });

  it('skips the whole file when a global index option is not public, and only that line for a per-line one', () => {
    const global = `--index-url https://pypi.org/simple
--extra-index-url https://pypi.internal.example/simple
certifi==2024.2.2
torch==2.3.0+cpu --index-url https://download.pytorch.org/whl/cpu
`;
    const allSkipped = scanLockfile('requirements.txt', global);
    expect(allSkipped.packages).toEqual([]);
    expect(allSkipped.sourceSkipped).toBe(2);

    const perLine = `certifi==2024.2.2
torch==2.3.0+cpu --index-url https://pypi.internal.example/simple
requests==2.31.0 --extra-index-url=https://pypi.internal.example/simple
flask==3.0.0 -ihttps://pypi.internal.example/simple
six==1.16.0 --index-url=https://pypi.org/simple
urllib3==2.2.1
`;
    const scanned = scanLockfile('requirements.txt', perLine);
    expect(scanned.packages.map((p) => `${p.name}@${p.version}`)).toEqual(['certifi@2024.2.2', 'six@1.16.0', 'urllib3@2.2.1']);
    expect(scanned.sourceSkipped).toBe(3);
  });

  it('accepts separate, attached and equals forms of public index options, and skips other source-changing options', () => {
    const options = `-i https://pypi.org/simple
--index-url=https://pypi.org/simple/
--extra-index-url https://files.pythonhosted.org/simple
attrs==23.2.0
`;
    expect(ids('requirements.txt', options)).toEqual(['attrs@23.2.0']);

    for (const option of ['--no-index', '--find-links ./wheels', '-f ./wheels', '--find-links=./wheels']) {
      const scanned = scanLockfile('requirements.txt', `${option}\nattrs==23.2.0\n`);
      expect(scanned.packages, option).toEqual([]);
      expect(scanned.sourceSkipped, option).toBe(1);
    }

    const perLine = scanLockfile('requirements.txt', 'attrs==23.2.0 --no-index\nsix==1.16.0\n');
    expect(perLine.packages.map((p) => p.name)).toEqual(['six']);
    expect(perLine.sourceSkipped).toBe(1);
  });
});

describe('parseLockfile: Cargo.lock', () => {
  it('keeps crates.io packages (git and sparse index) and skips git, other registries and workspace crates', () => {
    const cargo = `# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = "anyhow"
version = "1.0.86"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "b3d1d046238990b9cf5bcde22a3fb3584ee5cf65fb2765f454ed428c7a0063da"

[[package]]
name = "forked-crate"
version = "0.2.0"
source = "git+https://github.com/acme/forked-crate?branch=main#0123456789abcdef"

[[package]]
name = "internal"
version = "1.0.0"
source = "registry+https://dl.cloudsmith.io/acme/crates/cargo/index.git"
checksum = "5f1a"

[[package]]
name = "serde"
version = "1.0.203"
source = "sparse+https://index.crates.io/"
checksum = "7253ab4de971e72fb7be983802300c30b5a7f0c2e56fab8abfc6a214307c0094"
dependencies = [
 "serde_derive",
]

[[package]]
name = "shop"
version = "0.1.0"
dependencies = [
 "anyhow",
 "forked-crate",
 "internal",
 "serde",
 "syn 1.0.109",
 "syn 2.0.66",
]

[[package]]
name = "syn"
version = "1.0.109"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "72b64191b275b66ffe2469e8af2c1cfe3bafa67b529ead792a6d0160888b4237"

[[package]]
name = "syn"
version = "2.0.66"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "c42f3f41a2de00b01c0aaad383c5a45241efc8b2d1eda5661812fda5f3cdcff5"
`;
    const scanned = scanLockfile('Cargo.lock', cargo);
    expect(scanned.packages.map((p) => `${p.name}@${p.version}`)).toEqual([
      'anyhow@1.0.86',
      'serde@1.0.203',
      'syn@1.0.109',
      'syn@2.0.66',
    ]);
    expect(scanned.packages[0]).toEqual({ ecosystem: 'crates', name: 'anyhow', version: '1.0.86' });
    expect(scanned.sourceSkipped).toBe(3); // git, another registry, and the workspace crate
  });

  it('reads the v1 format with a [metadata] checksum table', () => {
    const v1 = `[[package]]
name = "app"
version = "0.1.0"
dependencies = [
 "libc 0.2.80 (registry+https://github.com/rust-lang/crates.io-index)",
]

[[package]]
name = "libc"
version = "0.2.80"
source = "registry+https://github.com/rust-lang/crates.io-index"

[metadata]
"checksum libc 0.2.80 (registry+https://github.com/rust-lang/crates.io-index)" = "4d58d1b70b004888f764dfbf6a26a3b0342a1632d33968e4a179d8011c760614"
`;
    expect(ids('/repo/Cargo.lock', v1)).toEqual(['libc@0.2.80']);
  });
});

describe('local registry config for blank lockfile sources', () => {
  const secret = { npmPublic: false, bunPublic: false };

  it('skips bun.lock entries with a blank registry when the project defaults to a private one', () => {
    const lock = JSON.stringify({
      lockfileVersion: 1,
      packages: { pub: ['pub@1.0.0', '', {}, SHA], explicit: ['explicit@2.0.0', 'https://registry.npmjs.org/', {}, SHA] },
    });
    expect(ids('bun.lock', lock)).toEqual(['pub@1.0.0', 'explicit@2.0.0']);
    const scanned = scanLockfile('bun.lock', lock, secret);
    expect(scanned.packages.map((p) => `${p.name}@${p.version}`)).toEqual(['explicit@2.0.0']);
    expect(scanned.sourceSkipped).toBe(1);
  });

  it('skips pnpm integrity-only resolutions when .npmrc points at a private registry', () => {
    const lock = `lockfileVersion: '6.0'\n\npackages:\n\n  /left-pad@1.3.0:\n    resolution: {integrity: ${SHA}}\n    dev: false\n`;
    expect(ids('pnpm-lock.yaml', lock)).toEqual(['left-pad@1.3.0']);
    expect(scanLockfile('pnpm-lock.yaml', lock, secret).packages).toEqual([]);
    expect(scanLockfile('pnpm-lock.yaml', lock, secret).sourceSkipped).toBe(1);
  });

  it('reads the default registry from .npmrc and bunfig.toml in the lockfile folder or a parent', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pkgsniff-defaults-'));
    try {
      const app = path.join(root, 'packages', 'app');
      mkdirSync(app, { recursive: true });
      expect(lockfileDefaultsFor(app)).toEqual({ npmPublic: true, bunPublic: true });
      writeFileSync(path.join(root, '.npmrc'), 'registry=https://npm.internal.example/\n');
      writeFileSync(path.join(app, 'bunfig.toml'), '[install]\nregistry = "https://registry.npmjs.org/"\n');
      expect(lockfileDefaultsFor(app)).toEqual({ npmPublic: false, bunPublic: true });
      // The nearest .npmrc wins over a parent one.
      writeFileSync(path.join(app, '.npmrc'), 'registry=https://registry.npmjs.org/\n');
      expect(lockfileDefaultsFor(app).npmPublic).toBe(true);
      // An unreadable config is not treated as public.
      writeFileSync(path.join(app, 'bunfig.toml'), '[install\nregistry = ');
      expect(lockfileDefaultsFor(app).bunPublic).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('parseLockfile: other files', () => {
  it('refuses files it does not know', () => {
    expect(() => parseLockfile('package.json', '{}')).toThrow(/package\.json is not a lockfile pkgsniff can read/);
  });
});
