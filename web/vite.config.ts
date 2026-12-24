import preact from "@preact/preset-vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [preact()],
  build: { target: "es2022", license: { fileName: "licences.json" } },
  server: { proxy: { "/api": { target: "http://127.0.0.1:7878", ws: true } } },
  test: { include: ["src/**/*.test.{ts,tsx}"] },
});
