#!/usr/bin/env node
// Reset the Code-OSS checkout to the pinned commit and apply build/patches in order (task 1.2).
// SPDX-License-Identifier: MIT
// Ported from VSCodium/vscodium@5a73682ca091082675b10c9dc3f348c1d824d94f utils.sh (apply_patch,
// apply_actions) and prepare_vscode.sh (the patch loop), MIT, see build/licenses/VSCodium.LICENSE.
// Rewritten in Node. Changed: every patch is checked first and all failures are reported
// together (the upstream-update workflow lists them in its PR); any failure fails the build.
//
// Usage: node build/scripts/apply-patches.mjs [--check]
//   --check  apply everything, report, then put the checkout back to the pristine commit.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDir, log, placeholders, readUpstream, run, vscodeDir } from "./lib.mjs";

const checkOnly = process.argv.includes("--check");
const patchesDir = join(buildDir, "patches");

/** Replace every `!!NAME!!` placeholder; an unknown placeholder is an error, not a silent leftover. */
export function substitute(text, values = placeholders) {
  return text.replace(/!!([A-Z_]+)!!/g, (match, name) => {
    if (!(name in values)) throw new Error(`Unknown placeholder ${match}`);
    return values[name];
  });
}

/** JSON action files: `[{ "action": "remove", "paths": [...] }]`, as in VSCodium. */
function applyActions(file) {
  const actions = JSON.parse(readFileSync(file, "utf8"));
  for (const entry of actions) {
    if (entry.action !== "remove") throw new Error(`${file}: unknown action ${entry.action}`);
    for (const path of entry.paths) {
      const full = join(vscodeDir, path);
      if (!existsSync(full)) throw new Error(`${file}: ${path} not found`);
      rmSync(full, { recursive: true, force: true });
    }
  }
}

function main() {
  const { codeOss } = readUpstream();
  const head = run("git", ["-C", vscodeDir, "rev-parse", "HEAD"], { capture: true }).stdout.trim();
  if (head !== codeOss.commit) throw new Error(`${vscodeDir} is at ${head}, not the pinned ${codeOss.commit}. Run get-upstream.mjs first.`);
  // Start from the pristine commit every time. node_modules is kept so rebuilds don't reinstall.
  const reset = () => {
    run("git", ["-C", vscodeDir, "reset", "--quiet", "--hard", codeOss.commit]);
    run("git", ["-C", vscodeDir, "clean", "-fdxq", "-e", "node_modules"]);
  };
  reset();

  const entries = readdirSync(patchesDir).sort();
  const temp = mkdtempSync(join(tmpdir(), "mermaide-patches-"));
  const failures = [];
  try {
    for (const name of entries) {
      const path = join(patchesDir, name);
      if (name.endsWith(".json")) {
        applyActions(path);
        log(`actions ${name}`);
        continue;
      }
      if (!name.endsWith(".patch")) continue;
      const resolved = join(temp, name);
      writeFileSync(resolved, substitute(readFileSync(path, "utf8")));
      const check = run("git", ["-C", vscodeDir, "apply", "--check", "--ignore-whitespace", "--whitespace=nowarn", resolved], { capture: true, allowFailure: true });
      if (check.status !== 0) {
        failures.push({ name, detail: check.stderr.trim() });
        log(`FAILED ${name}`);
        continue;
      }
      // Patches apply cumulatively, so a later patch may build on an earlier one.
      run("git", ["-C", vscodeDir, "apply", "--ignore-whitespace", "--whitespace=nowarn", resolved]);
      log(`applied ${name}`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
    if (checkOnly) reset();
  }
  if (failures.length > 0) {
    process.stderr.write(`\n${failures.length} patch(es) failed to apply to Code-OSS ${codeOss.tag}:\n`);
    for (const failure of failures) process.stderr.write(`\n- ${failure.name}\n${failure.detail.replace(/^/gm, "    ")}\n`);
    process.exitCode = 1;
    return;
  }
  log(`all patches ${checkOnly ? "apply" : "applied"} to Code-OSS ${codeOss.tag}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
