import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Agent mode follows the shell the tests run in (Claude Code, Codex, ...): off unless a test turns it on.
    env: { PKGSNIFF_AGENT: '0' },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
      thresholds: {
        statements: 85,
        branches: 80,
        functions: 90,
        lines: 90,
      },
    },
  },
});
