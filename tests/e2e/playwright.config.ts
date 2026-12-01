import { defineConfig } from '@playwright/test';

// The suite runs against the live Compose entry point on loopback. The stack
// must already be up (make up); these tests never start or restart services.
// Workers stay at one so fixture account resets and rate-limit windows are
// deterministic.
export default defineConfig({
  testDir: './spec',
  fullyParallel: false,
  workers: 1,
  // Shared fixture traffic can consume one rate-limit window before a journey.
  timeout: 90_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list']],
  outputDir: './.run',
  use: {
    baseURL: 'http://localhost:18080',
    headless: true,
    viewport: { width: 1440, height: 900 },
    screenshot: 'off',
    trace: 'off',
  },
});
