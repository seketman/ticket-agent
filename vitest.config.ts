import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // A stray .only must fail the run instead of silently skipping the rest.
    allowOnly: false,
  },
});
