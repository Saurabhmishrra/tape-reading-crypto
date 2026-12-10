import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: '/tape-reading-crypto/',
  build: { rollupOptions: { input: ['index.html', 'analytics.html'] } },
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});
