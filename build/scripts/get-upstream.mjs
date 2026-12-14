#!/usr/bin/env node
// Fetch the pinned Code-OSS commit (task 1.2).
// SPDX-License-Identifier: MIT
// Ported from VSCodium/vscodium@5a73682ca091082675b10c9dc3f348c1d824d94f get_repo.sh
// (MIT, see build/licenses/VSCodium.LICENSE), rewritten in Node. Changed: the commit comes
// only from build/upstream.json, and the tag must resolve to that exact commit.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { log, readUpstream, run, vscodeDir, workRoot } from "./lib.mjs";

const { codeOss } = readUpstream();

// The tag must still point at the pinned commit: a moved tag means someone rewrote history.
const refs = new Map(
  run("git", ["ls-remote", codeOss.repository, `refs/tags/${codeOss.tag}`, `refs/tags/${codeOss.tag}^{}`], { capture: true })
    .stdout.trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ref] = line.split("\t");
      return [ref, sha];
    }),
);
// An annotated tag lists the commit under `^{}`; a lightweight tag points at it directly.
const tagged = refs.get(`refs/tags/${codeOss.tag}^{}`) ?? refs.get(`refs/tags/${codeOss.tag}`);
if (tagged !== codeOss.commit) {
  throw new Error(`Tag ${codeOss.tag} points at ${tagged ?? "nothing"}, but build/upstream.json pins ${codeOss.commit}`);
}

const head = existsSync(vscodeDir) ? run("git", ["-C", vscodeDir, "rev-parse", "HEAD"], { capture: true, allowFailure: true }).stdout.trim() : "";
if (head === codeOss.commit) {
  log(`Code-OSS ${codeOss.tag} (${codeOss.commit}) already checked out in ${vscodeDir}`);
} else {
  if (existsSync(vscodeDir)) {
    log(`Replacing ${vscodeDir} (it had ${head || "no valid checkout"})`);
    rmSync(vscodeDir, { recursive: true, force: true });
  }
  mkdirSync(workRoot, { recursive: true });
  run("git", ["init", "--quiet", vscodeDir]);
  run("git", ["-C", vscodeDir, "remote", "add", "origin", codeOss.repository]);
  run("git", ["-C", vscodeDir, "fetch", "--quiet", "--depth", "1", "origin", codeOss.commit]);
  run("git", ["-C", vscodeDir, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", "FETCH_HEAD"]);
  log(`Fetched Code-OSS ${codeOss.tag} (${codeOss.commit}) into ${vscodeDir}`);
}
