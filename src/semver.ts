// The semver functions pkgsniff uses, each loaded the first time it is called. The whole
// package is 47 CommonJS files and takes 60–90 ms to import on Windows; required directly,
// only the files these need are read, and only by commands that use them (the hook mostly
// doesn't).
import { createRequire } from 'node:module';
import type Lt from 'semver/functions/lt.js';
import type Lte from 'semver/functions/lte.js';
import type Prerelease from 'semver/functions/prerelease.js';
import type Rcompare from 'semver/functions/rcompare.js';
import type Satisfies from 'semver/functions/satisfies.js';
import type Valid from 'semver/functions/valid.js';
import type ValidRange from 'semver/ranges/valid.js';

const require = createRequire(import.meta.url);
const loaders: Array<() => unknown> = [];

function lazy<F extends (...args: never[]) => unknown>(id: string): F {
  let fn: F | undefined;
  const load = () => (fn ??= require(id) as F);
  loaders.push(load);
  return ((...args: Parameters<F>) => load()(...args)) as F;
}

/** Loads the functions on the next turn of the event loop, i.e. while a registry request is in flight. */
export function loadSoon(): void {
  setImmediate(() => {
    for (const load of loaders) load();
  });
}

export const valid = lazy<typeof Valid>('semver/functions/valid');
export const validRange = lazy<typeof ValidRange>('semver/ranges/valid');
export const satisfies = lazy<typeof Satisfies>('semver/functions/satisfies');
export const rcompare = lazy<typeof Rcompare>('semver/functions/rcompare');
export const lt = lazy<typeof Lt>('semver/functions/lt');
export const lte = lazy<typeof Lte>('semver/functions/lte');
export const prerelease = lazy<typeof Prerelease>('semver/functions/prerelease');
