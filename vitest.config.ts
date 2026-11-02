import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    // Route handlers share one credential store per file; keep files isolated and serial.
    fileParallelism: false,
  },
});
