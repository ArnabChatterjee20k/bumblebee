import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const PORT = 7899;

/** The page for GitHub Pages, from a server that only has its files: `npm run build:pages` first. */
export default defineConfig({
  ...base,
  testDir: "pages-tests",
  workers: 1,
  // What the laptop runs. The phone has Chromium, except in the last one.
  // CI chooses them by how the name begins, so another beginning has to be added in ci.yml.
  projects: [
    { name: "chromium" },
    { name: "firefox" },
    { name: "firefox on the phone", grep: /connect with two codes|a minute|opened twice/ },
  ],
  webServer: {
    command: "node support/pages-server.mjs",
    env: { PORT: String(PORT) },
    url: `http://localhost:${PORT}/bumblebee/`,
  },
  use: { ...base.use, baseURL: `http://localhost:${PORT}/bumblebee/` },
});
