#!/usr/bin/env node
// Capture the `--vscode-*` color variables a built Mermaide gives its webviews, for each default
// theme, into themes.json. The webview accessibility check (webviews.mjs) renders every webview
// with these, so its contrast checks use the real theme colors. Rerun after a Code-OSS update:
//   node extensions/mermaide/test/a11y/capture-themes.mjs [--app <path to the built app>]
// The workbench root carries the same variables VS Code passes to webviews (both come from the
// color registry of the active theme).
// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { app: { type: "string" } } });
/** Each theme, and the class the workbench root gets once it's applied. */
const THEMES = {
  dark: { name: "Default Dark Modern", root: "vs-dark" },
  light: { name: "Default Light Modern", root: "vs" },
  "high-contrast": { name: "Default High Contrast", root: "hc-black" },
  "high-contrast-light": { name: "Default High Contrast Light", root: "hc-light" },
};
const extension = join(here, "..", "..");

/** Every `--vscode-*` variable our webviews and @vscode-elements use: only those are kept. */
function usedVariables() {
  const used = new Set();
  const scan = (path) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      if (statSync(full).isDirectory()) scan(full);
      else if (/\.(tsx?|css|js)$/.test(name)) for (const match of readFileSync(full, "utf8").matchAll(/--vscode-[A-Za-z0-9-]+/g)) used.add(match[0]);
    }
  };
  scan(join(extension, "webview"));
  scan(join(extension, "..", "..", "node_modules", "@vscode-elements", "elements", "dist"));
  return used;
}

function executable() {
  if (values.app) return values.app;
  const out = join(process.env.MERMAIDE_BUILD_ROOT ?? join(homedir(), ".cache", "mermaide-build"), `VSCode-${process.platform}-${process.arch}`);
  if (process.platform === "darwin") {
    const app = readdirSync(out).find((name) => name.endsWith(".app"));
    const macos = join(out, app ?? "", "Contents", "MacOS");
    return join(macos, readdirSync(macos)[0] ?? "");
  }
  return join(out, process.platform === "win32" ? "Mermaide.exe" : "mermaide");
}

async function capture({ name: theme, root }, port) {
  const sandbox = mkdtempSync(join(tmpdir(), "mermaide-themes-"));
  mkdirSync(join(sandbox, "user", "User"), { recursive: true });
  writeFileSync(join(sandbox, "user", "User", "settings.json"), JSON.stringify({ "workbench.colorTheme": theme, "update.mode": "none", "workbench.startupEditor": "none" }));
  // The app's Core inherits the env: MERMAIDE_TEST and MERMAIDE_KEYCHAIN keep it off the OS keychain.
  // The two switches keep the app's own secret storage and Chromium's cookie key off it too.
  const app = spawn(executable(), [`--user-data-dir=${join(sandbox, "user")}`, `--extensions-dir=${join(sandbox, "ext")}`, "--use-inmemory-secretstorage", "--use-mock-keychain", `--remote-debugging-port=${port}`, "--skip-welcome", "--disable-workspace-trust", "--new-window"], { stdio: "ignore", detached: process.platform !== "win32", env: { ...process.env, MERMAIDE_CORE_DATA_DIR: join(sandbox, "core"), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" } });
  try {
    let browser;
    for (let attempt = 0; attempt < 60 && !browser; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => undefined);
    }
    if (!browser) throw new Error("the app didn't open a debugging port");
    let page;
    for (let attempt = 0; attempt < 60 && !page; attempt++) {
      page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().includes("workbench"));
      if (!page) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!page) throw new Error("no workbench window");
    await page.waitForSelector(`.monaco-workbench.${root}`, { timeout: 60_000 });
    // Let the theme's own colors replace the defaults painted before it loaded.
    await page.waitForTimeout(2000);
    const variables = await page.evaluate(() => {
      const root = document.querySelector(".monaco-workbench");
      const style = root ? getComputedStyle(root) : undefined;
      const found = {};
      for (const sheet of document.styleSheets) {
        let rules;
        try {
          rules = sheet.cssRules;
        } catch {
          continue;
        }
        for (const rule of rules) {
          if (!(rule instanceof CSSStyleRule)) continue;
          for (const name of rule.style) if (name.startsWith("--vscode-") && style) found[name] = style.getPropertyValue(name).trim();
        }
      }
      return found;
    });
    await browser.close();
    return variables;
  } finally {
    try {
      process.kill(process.platform === "win32" ? app.pid : -app.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    rmSync(sandbox, { recursive: true, force: true });
  }
}

const used = usedVariables();
const out = {};
let port = 9400;
for (const [kind, theme] of Object.entries(THEMES)) {
  const variables = await capture(theme, port++);
  // Only colors: fonts and sizes come from the harness page, the same on every OS.
  out[kind] = Object.fromEntries(Object.entries(variables).filter(([name, value]) => value && used.has(name) && !/font|size|weight|family/i.test(name)).sort(([a], [b]) => a.localeCompare(b)));
  console.log(`${kind}: ${Object.keys(out[kind]).length} variables`);
}
writeFileSync(join(here, "themes.json"), `${JSON.stringify(out, null, 2)}\n`);
