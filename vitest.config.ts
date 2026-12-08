import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // A stray .only must fail the run instead of silently skipping the rest.
    allowOnly: false,
    // Many tests run real git and real processes; process spawn on Windows is far slower than
    // elsewhere (endpoint protection scans each one), so the 5 s defaults time out there.
    ...(process.platform === 'win32' ? { testTimeout: 120_000, hookTimeout: 120_000 } : {}),
  },
});
