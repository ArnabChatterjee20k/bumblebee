import preact from "@preact/preset-vite";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/** GitHub Pages sends no headers of our own, so what the server says in one is in the page. */
const POLICY =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'";

/** Such as "25 December, 17:40 UTC (f310b91)". Only pages.yml knows it, a build needs no git. */
const VERSION = process.env.PAGE_VERSION?.replace(/[^\w ,:()]/g, "");

/** The same page, started another way: see src/pages. */
const withoutServer: Plugin = {
  name: "without-server",
  transformIndexHtml: {
    order: "pre",
    handler: (html) =>
      html
        .replace("/src/main.tsx", "/src/pages/main.tsx")
        .replace(
          '<meta charset="utf-8" />',
          `$&\n    <meta http-equiv="Content-Security-Policy" content="${POLICY}" />${
            VERSION ? `\n    <meta name="bumblebee-version" content="${VERSION}" />` : ""
          }`,
        ),
  },
};

export default defineConfig(({ mode }) => {
  const isForPages = mode === "pages";
  return {
    base: isForPages ? "/bumblebee/" : "/",
    plugins: [preact(), isForPages && withoutServer],
    build: {
      target: "es2022",
      license: { fileName: "licences.json" },
      outDir: isForPages ? "dist-pages" : "dist",
    },
    server: { proxy: { "/api": { target: "http://127.0.0.1:7878", ws: true } } },
    test: { include: ["src/**/*.test.{ts,tsx}"] },
  };
});
