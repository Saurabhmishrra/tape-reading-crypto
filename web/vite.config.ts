import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: '/tape-reading-crypto/',
  // The standalone Node bundle has no optional native ws addons.
  define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
  ssr: { noExternal: ['ws'] },
  build: { rollupOptions: { input: ['index.html', 'analytics.html'] } },
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});
