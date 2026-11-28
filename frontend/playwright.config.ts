import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  timeout: 60000,
  expect: { timeout: 12000 },
  use: {
    baseURL: process.env.WEB_ORIGIN ?? 'http://localhost:5173',
    channel: process.env.PLAYWRIGHT_CHANNEL,
  },
})
