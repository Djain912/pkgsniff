import { createRequire } from 'node:module';

// Works from both src/ (tests) and dist/ (published): package.json is one level up.
const pkg = createRequire(import.meta.url)('../package.json') as { version: string };

export const VERSION: string = pkg.version;
export const USER_AGENT = `pkgsniff/${VERSION}`;
