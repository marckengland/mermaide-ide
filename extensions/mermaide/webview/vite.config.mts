// Vite config for Mermaide's webviews (design: "one entry per surface"). Each entry is built on
// its own into dist/webview/<name>.js and <name>.css, with no shared chunks, so a panel loads
// exactly two files under its CSP. Chat also loads Shiki grammars and Mermaid on demand, from
// dist/webview/chat-chunks/ (its CSP allows the extension's own scripts). extensions/mermaide/build.mjs
// builds every entry.
// SPDX-License-Identifier: Apache-2.0
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import type { InlineConfig } from "vite";

const here = dirname(fileURLToPath(import.meta.url));

/** The webview entries: output name → source folder. */
export const WEBVIEW_ENTRIES = ["usage", "settings", "chat", "connectors", "hooks", "privacy", "spec-map", "skills", "decisions", "storage", "board", "reviews", "memory", "marketplace"] as const;
/** Entries that load chunks on demand. */
const LAZY: ReadonlySet<WebviewEntry> = new Set<WebviewEntry>(["chat"]);
export type WebviewEntry = (typeof WEBVIEW_ENTRIES)[number];

export function webviewConfig(entry: WebviewEntry): InlineConfig {
  return {
    configFile: false,
    root: here,
    base: "./",
    plugins: [react()],
    logLevel: "warn",
    build: {
      outDir: join(here, "..", "dist", "webview"),
      emptyOutDir: false,
      // Electron 42's Chromium.
      target: "chrome140",
      sourcemap: true,
      // No preload helper that injects <link> tags: chunks load as plain module imports.
      modulePreload: false,
      // Mermaid and the Shiki grammars are large, but they're chunks loaded on first use.
      chunkSizeWarningLimit: 4096,
      rolldownOptions: {
        input: { [entry]: join(here, entry, "main.tsx") },
        output: LAZY.has(entry)
          ? { entryFileNames: "[name].js", assetFileNames: "[name][extname]", chunkFileNames: `${entry}-chunks/[name]-[hash].js` }
          : { entryFileNames: "[name].js", assetFileNames: "[name][extname]", codeSplitting: false },
      },
    },
  };
}
