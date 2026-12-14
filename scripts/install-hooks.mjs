#!/usr/bin/env node
// npm's `prepare` step: point git at the committed hooks in .githooks (the pre-push check).
// Does nothing outside a git checkout (a source tarball, the IDE build's copy, the Docker run's
// copy) or without git, and leaves a hooks path the developer set to somewhere else alone.
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// .git is a directory in a clone and a file in a worktree.
if (existsSync(join(root, ".git")) && existsSync(join(root, ".githooks"))) {
  const git = (/** @type {string[]} */ ...args) => spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const current = git("config", "--local", "--get", "core.hooksPath");
  const value = current.status === 0 ? current.stdout.trim() : "";
  if (current.error) {
    // No git on PATH: nothing to install into.
  } else if (value !== "" && value !== ".githooks") {
    console.log(`git hooks: core.hooksPath is already ${value}, so .githooks isn't installed. Run .githooks/pre-push from your own hook to keep the pre-push checks.`);
  } else if (value === "" && git("config", "--local", "core.hooksPath", ".githooks").status === 0) {
    console.log("git hooks: core.hooksPath is .githooks (pre-push runs npm run check, or check:full for main).");
  }
}
