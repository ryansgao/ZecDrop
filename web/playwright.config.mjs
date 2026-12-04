// End-to-end tests: system Chromium (no Playwright browser download), dev server + mock services started per run.
import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT || 18790);

export default defineConfig({
  testDir: 'test',
  testMatch: /.*\.spec\.mjs$/,
  timeout: 90_000,
  workers: 1,
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    baseURL: `http://127.0.0.1:${PORT}`,
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' },
  },
  webServer: {
    command: 'node dev-server.mjs',
    url: `http://127.0.0.1:${PORT}/api/config`,
    env: { WEB_PORT: String(PORT), ATTESTOR_PORT: '0', KEYSERVICE_PORT: '0' },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
