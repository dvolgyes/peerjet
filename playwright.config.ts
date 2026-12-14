import { defineConfig, devices } from "@playwright/test";
import { origin, port, prefix } from "./tests/browser/origin.ts";

export default defineConfig({
  testDir: "tests/browser",
  fullyParallel: true,
  workers: 2,
  reporter: "list",
  use: { baseURL: origin },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: {
    command: `node node_modules/peer-file-send/dist/src/build/serve.js site ${port} ${prefix}`,
    url: origin,
    reuseExistingServer: false,
  },
});
