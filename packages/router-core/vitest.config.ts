import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/test-setup.ts'],
    // Vitest 5 no longer excludes dist/ by default, so `vitest run` after
    // `tsc` picked up the compiled dist/__tests__/*.test.js alongside the
    // src tests and ran every suite twice (118 files / 1314 tests vs 59 /
    // 656 on vitest 2). Restore the vitest 2 default exclusion explicitly.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/cypress/**',
      '**/.{idea,git,cache,output,temp}/**',
      '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
    ],
  },
});
