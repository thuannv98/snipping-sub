import { defineConfig } from '@playwright/test';

/**
 * E2E tests: inject the page functions from `lib/page-scan.ts` into mock pages served by the tests themselves.
 * No extension is loaded and no network is needed. Run with `npm run test:e2e`.
 */
export default defineConfig({
  testDir: './tests/e2e',
  // These cases measure real playback speed: run them one at a time so parallel load does not skew the numbers.
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  reporter: [['list']],
  use: {
    headless: true,
    launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] },
  },
});
