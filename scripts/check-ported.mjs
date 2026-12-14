#!/usr/bin/env node
// Checks that ported code in core/ is declared and attributed (core/PORTED.md).
// A file is ported if its header has "Ported from: owner/repo@commit path".

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path, { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ALLOWED_LICENSES = new Set(["MIT", "Apache-2.0"]);

/**
 * @typedef {{ file: string, repo: string, commit: string, path: string, license: string }} PortedEntry
 * @typedef {{ repo: string, commit: string, path: string, license: string | undefined }} PortedHeader
 */

/**
 * Parse the table rows of PORTED.md.
 * @param {string} markdown
 * @returns {PortedEntry[]}
 */
export function parsePortedTable(markdown) {
  const entries = [];
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("|") || /^\|\s*-/.test(line) || /^\|\s*File\s*\|/.test(line)) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim().replace(/^`|`$/g, ""));
    if (cells.length < 5) continue;
    const [file = "", repo = "", commit = "", path = "", license = ""] = cells;
    entries.push({ file, repo, commit, path, license });
  }
  return entries;
}

/**
 * Read the attribution header from the first 40 lines of a source file.
 * @param {string} text
 * @returns {PortedHeader | undefined}
 */
export function readPortedHeader(text) {
  const head = text.split("\n").slice(0, 40).join("\n");
  const ported = /Ported from:\s*([\w.-]+\/[\w.-]+)@([0-9a-f]{7,40})\s+(\S+)/.exec(head);
  if (!ported) return undefined;
  const license = /SPDX-License-Identifier:\s*([\w.+-]+)/.exec(head)?.[1];
  return { repo: ported[1] ?? "", commit: ported[2] ?? "", path: ported[3] ?? "", license };
}

/**
 * Compare file headers with the table.
 * @param {Map<string, string>} files relative path -> contents, for every source file in core/
 * @param {PortedEntry[]} entries
 * @returns {string[]} problems
 */
export function checkPorted(files, entries) {
  const problems = [];
  const byFile = new Map(entries.map((entry) => [entry.file, entry]));
  for (const entry of entries) {
    if (!files.has(entry.file)) problems.push(`${entry.file}: listed in PORTED.md but the file doesn't exist`);
    if (!ALLOWED_LICENSES.has(entry.license)) problems.push(`${entry.file}: license "${entry.license}" isn't MIT or Apache-2.0`);
  }
  for (const [file, text] of files) {
    const header = readPortedHeader(text);
    const entry = byFile.get(file);
    if (!header) {
      if (entry) problems.push(`${file}: listed in PORTED.md but has no "Ported from:" header`);
      continue;
    }
    if (!entry) {
      problems.push(`${file}: has a "Ported from:" header but no row in PORTED.md`);
      continue;
    }
    if (!header.license) problems.push(`${file}: no SPDX-License-Identifier line in its header`);
    else if (header.license !== entry.license) problems.push(`${file}: header license ${header.license} doesn't match PORTED.md (${entry.license})`);
    if (header.repo !== entry.repo || header.commit !== entry.commit || header.path !== entry.path) {
      problems.push(`${file}: header source ${header.repo}@${header.commit} ${header.path} doesn't match PORTED.md`);
    }
  }
  return problems;
}

/**
 * A source file's key in PORTED.md: its path relative to core/, with forward slashes on every
 * OS. path.relative gives backslashes on Windows, which never match the table's paths.
 * @param {string} core
 * @param {string} file
 * @param {path.PlatformPath} [pathApi] path.win32 or path.posix in tests
 */
export function portedPath(core, file, pathApi = path) {
  return pathApi.relative(core, file).split(pathApi.sep).join("/");
}

/** The source files the check reads: TypeScript and JavaScript, Seatbelt and tree-sitter queries, and C (the sandbox's native helper). */
export const PORTED_SOURCE = /\.(ts|tsx|mts|js|mjs|sbpl|scm|c|h)$/;

/** @param {string} dir @returns {string[]} */
function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist"].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (PORTED_SOURCE.test(entry.name)) out.push(path);
  }
  return out;
}

function main() {
  const core = join(root, "core");
  const tablePath = join(core, "PORTED.md");
  const entries = existsSync(tablePath) ? parsePortedTable(readFileSync(tablePath, "utf8")) : [];
  const files = new Map(sourceFiles(core).map((file) => [portedPath(core, file), readFileSync(file, "utf8")]));
  const problems = checkPorted(files, entries);
  if (problems.length === 0) {
    console.log(`Ported-code check passed: ${entries.length} ported files, ${files.size} source files scanned.`);
    return;
  }
  console.error(`Ported-code check failed:\n  ${problems.join("\n  ")}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
