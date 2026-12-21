import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/index.ts', 'src/types/**'],
      reporter: ['text-summary', 'lcov'],
      thresholds: { lines: 80, functions: 75, branches: 72, statements: 80 },
    },
  },
});
