#!/usr/bin/env node
// Validates every recognized file in a .mermaide/ folder against the v1 schemas.
// Usage: node scripts/validate-config.mjs [path/to/.mermaide]   (default: ./.mermaide)

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateFile } from "../schemas/validate.mjs";

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "data" || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function main() {
  const dir = resolve(process.argv[2] ?? ".mermaide");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.log(`No config folder at ${dir}. Nothing to validate.`);
    return;
  }
  const results = walk(dir)
    .map((file) => validateFile(readFileSync(file, "utf8"), relative(dir, file)))
    .filter((result) => result.schema !== undefined);
  const failures = results.filter((result) => !result.valid);
  for (const failure of failures) {
    console.error(`${failure.path} (${failure.schema}):`);
    for (const error of failure.errors) console.error(`  ${error}`);
  }
  if (failures.length > 0) {
    console.error(`Config validation failed: ${failures.length} of ${results.length} files.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Config validation passed: ${results.length} files.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
