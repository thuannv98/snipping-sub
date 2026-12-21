import { defineConfig } from '@playwright/test';

/**
 * E2E tests: inject the page functions from `lib/page-scan.ts` and the built overlay content script into mock pages
 * served by the tests themselves. The `extension*.spec.ts` files load the built extension (run `npm run build` first); the rest load none. No network is needed. Run with `npm run test:e2e`.
 */
export default defineConfig({
  testDir: './tests/e2e',
  // Builds the extension: the overlay tests load the built content script.
  globalSetup: './tests/e2e/global-setup.ts',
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
