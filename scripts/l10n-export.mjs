#!/usr/bin/env node
// Write the built-in extension's English string bundle (R40.1): every `vscode.l10n.t("…")` in
// the extension and every `t("…")` in its webviews, into extensions/mermaide/l10n/bundle.l10n.json.
// Translations are bundle.l10n.<lang>.json files next to it, with the same keys; VS Code loads
// the one for the display language, and the host hands it to each webview.
//
// Usage: node scripts/l10n-export.mjs [--check]
//   --check  fail when the bundle is out of date instead of writing it (CI)
// SPDX-License-Identifier: Apache-2.0
import ts from "typescript";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const extension = join(root, "extensions", "mermaide");
const out = join(extension, "l10n", "bundle.l10n.json");

function files(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...files(path));
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) found.push(path);
  }
  return found;
}

export function extract(source) {
  const file = ts.createSourceFile("ui.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), strings = [];
  const visit = node => {
    if (ts.isCallExpression(node) && ["t", "l10n.t", "vscode.l10n.t"].includes(node.expression.getText(file))) {
      const message = node.arguments[0];
      if (message && (ts.isStringLiteral(message) || ts.isNoSubstitutionTemplateLiteral(message))) strings.push(message.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return strings;
}

/** The bundle for every string in the extension and its webviews, sorted by message. */
export function buildBundle() {
  const bundle = {};
  for (const file of [...files(join(extension, "src")), ...files(join(extension, "webview"))].sort()) {
    for (const message of extract(readFileSync(file, "utf8"))) bundle[message] = message;
  }
  return Object.fromEntries(Object.entries(bundle).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Only display text, never command IDs, setting keys, URLs or enum wire values. */
export function manifestMessages(manifest) {
  const result = [], fields = new Set(["title", "shortTitle", "name", "description", "markdownDescription", "contents", "label", "button"]), arrays = new Set(["enumDescriptions", "markdownEnumDescriptions", "enumItemLabels"]);
  const add = (parts, value) => { if (typeof value === "string" && value.length) result.push({ path: parts.join("."), parts, value }); };
  const visit = (value, parts) => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (fields.has(key)) add([...parts, key], child);
      if (arrays.has(key) && Array.isArray(child)) child.forEach((message, index) => add([...parts, key, String(index)], message));
      visit(child, [...parts, key]);
    }
  };
  add(["displayName"], manifest.displayName); add(["description"], manifest.description);
  visit(manifest.contributes, ["contributes"]); visit(manifest.capabilities, ["capabilities"]);
  return result;
}

/** Partial community bundles fall back to English. Every supplied replacement must be valid. */
export function validateTranslation(base, translation) {
  if (!translation || typeof translation !== "object" || Array.isArray(translation)) return ["expected a translation object"];
  const placeholders = value => [...value.matchAll(/\{(\d+)\}/g)].map(match => match[1]).sort().join(",");
  const issues = [];
  for (const [key, value] of Object.entries(translation)) {
    if (["__proto__", "prototype", "constructor"].includes(key) || !Object.hasOwn(base, key)) issues.push(`unknown translation key: ${key}`);
    else if (typeof value !== "string" || !value.trim() || value.length > 65536) issues.push(`invalid translation value: ${key}`);
    else if (placeholders(base[key]) !== placeholders(value)) issues.push(`translation placeholders differ: ${key}`);
  }
  return issues;
}

function validateCommunity(bundle) {
  const manifest = JSON.parse(readFileSync(join(extension, "package.json"), "utf8"));
  const english = JSON.parse(readFileSync(join(extension, "package.nls.json"), "utf8"));
  const issues = [];
  for (const { path, value } of manifestMessages(manifest)) {
    if (!/^%[^%]+%$/.test(value) || typeof english[value.slice(1, -1)] !== "string") issues.push(`unbundled manifest message: ${path}`);
  }
  for (const name of readdirSync(join(extension, "l10n"))) if (/^bundle\.l10n\.[a-z0-9-]+\.json$/.test(name)) {
    try { issues.push(...validateTranslation(bundle, JSON.parse(readFileSync(join(extension, "l10n", name), "utf8"))).map(issue => `${name}: ${issue}`)); }
    catch { issues.push(`${name}: malformed translation JSON`); }
  }
  for (const name of readdirSync(extension)) if (/^package\.nls\.[a-z0-9-]+\.json$/.test(name)) {
    try { issues.push(...validateTranslation(english, JSON.parse(readFileSync(join(extension, name), "utf8"))).map(issue => `${name}: ${issue}`)); }
    catch { issues.push(`${name}: malformed translation JSON`); }
  }
  return issues;
}

function main() {
  const sorted = buildBundle();
  const issues = validateCommunity(sorted);
  if (issues.length) { console.error(issues.join("\n")); process.exitCode = 1; return; }
  const text = `${JSON.stringify(sorted, null, 2)}\n`;
  const path = relative(root, out);
  if (process.argv.includes("--check")) {
    if (!existsSync(out) || readFileSync(out, "utf8") !== text) {
      console.error(`${path} is out of date. Run: node scripts/l10n-export.mjs`);
      process.exit(1);
    }
    console.log(`${path} is up to date (${Object.keys(sorted).length} strings).`);
  } else {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
    console.log(`${path}: ${Object.keys(sorted).length} strings.`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
