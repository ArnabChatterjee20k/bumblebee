import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const PORT = 7899;

/** The page for GitHub Pages, from a server that only has its files: `npm run build:pages` first. */
export default defineConfig({
  ...base,
  testDir: "pages-tests",
  workers: 1,
  // What the second device runs. The first one is always Chromium.
  projects: [{ name: "chromium" }, { name: "firefox" }],
  webServer: {
    command: "node support/pages-server.mjs",
    env: { PORT: String(PORT) },
    url: `http://localhost:${PORT}/bumblebee/`,
  },
  use: { ...base.use, baseURL: `http://localhost:${PORT}/bumblebee/` },
});
