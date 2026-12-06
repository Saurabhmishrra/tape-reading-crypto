import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: '/tape-reading-crypto/',
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});
