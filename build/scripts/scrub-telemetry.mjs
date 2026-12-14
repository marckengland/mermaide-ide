#!/usr/bin/env node
// Point every *.data.microsoft.com telemetry endpoint in the checkout (including node_modules)
// at 0.0.0.0, so nothing can reach them even if a code path escapes 00-telemetry-disable.
// SPDX-License-Identifier: MIT
// Ported from VSCodium/vscodium@5a73682ca091082675b10c9dc3f348c1d824d94f undo_telemetry.sh
// (MIT, see build/licenses/VSCodium.LICENSE), rewritten in Node. Same pattern and replacement.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { log, run, vscodeDir } from "./lib.mjs";

export const TELEMETRY_HOST = /\/\/[^/\s"'`]+\.data\.microsoft\.com/g;

export function scrub(text) {
  return text.replace(TELEMETRY_HOST, "//0.0.0.0");
}

function main() {
  const rg = join(vscodeDir, "node_modules", "@vscode", "ripgrep", "bin", process.platform === "win32" ? "rg.exe" : "rg");
  const started = Date.now();
  const listed = run(rg, ["--no-ignore", "--hidden", "--files-with-matches", "-g", "!.git", "\\.data\\.microsoft\\.com", "."], { cwd: vscodeDir, capture: true, allowFailure: true });
  // ripgrep exits 1 when nothing matches, which is fine.
  if (listed.status > 1) throw new Error(`ripgrep failed: ${listed.stderr}`);
  const files = listed.stdout.split(/\r?\n/).filter(Boolean);
  let changed = 0;
  for (const file of files) {
    const path = join(vscodeDir, file);
    const text = readFileSync(path, "utf8");
    const scrubbed = scrub(text);
    if (scrubbed !== text) {
      writeFileSync(path, scrubbed);
      changed += 1;
    }
  }
  log(`telemetry endpoints scrubbed in ${changed} of ${files.length} matching files (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
