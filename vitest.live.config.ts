// "npm run test:live": the live tests in test/live, against the real registries.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/live/**/*.live.ts'],
    testTimeout: 300_000,
    hookTimeout: 60_000,
    // Agent mode follows the shell the tests run in: off, as in vitest.config.ts.
    env: { PKGSNIFF_AGENT: '0' },
  },
});
