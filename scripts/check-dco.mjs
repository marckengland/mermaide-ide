#!/usr/bin/env node
// Fails when a non-merge commit in a range lacks a Signed-off-by trailer matching its author.
// Usage: node scripts/check-dco.mjs <base>..<head>

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{ sha: string, authorName: string, authorEmail: string, parents: number, message: string }} Commit
 */

const FIELD = "\u001f";
const RECORD = "\u001e";

/**
 * Parse the output of `git log --format=%H%x1f%an%x1f%ae%x1f%P%x1f%B%x1e`.
 * @param {string} output
 * @returns {Commit[]}
 */
export function parseGitLog(output) {
  return output
    .split(RECORD)
    .map((record) => record.replace(/^\n/, ""))
    .filter((record) => record.trim() !== "")
    .map((record) => {
      const [sha = "", authorName = "", authorEmail = "", parents = "", message = ""] = record.split(FIELD);
      return { sha, authorName, authorEmail, parents: parents.trim() === "" ? 0 : parents.trim().split(/\s+/).length, message };
    });
}

/**
 * Read Signed-off-by trailers from a commit message.
 * @param {string} message
 * @returns {{ name: string, email: string }[]}
 */
export function signOffs(message) {
  const trailers = [];
  for (const line of message.split("\n")) {
    const match = /^Signed-off-by:\s*(.+?)\s*<([^>]+)>\s*$/i.exec(line.trim());
    if (match) trailers.push({ name: match[1] ?? "", email: match[2] ?? "" });
  }
  return trailers;
}

/**
 * Decide whether one commit satisfies the DCO. Merge commits are exempt.
 * @param {Commit} commit
 * @returns {string | undefined} the problem, or undefined when the commit passes
 */
export function dcoProblem(commit) {
  if (commit.parents > 1) return undefined;
  const trailers = signOffs(commit.message);
  if (trailers.length === 0) return "no Signed-off-by trailer";
  const matchesAuthor = trailers.some(
    (trailer) => trailer.email.toLowerCase() === commit.authorEmail.toLowerCase(),
  );
  if (!matchesAuthor) return `no Signed-off-by trailer for the author <${commit.authorEmail}>`;
  return undefined;
}

function main() {
  const range = process.argv[2];
  if (!range || !range.includes("..")) {
    console.error("Usage: node scripts/check-dco.mjs <base>..<head>");
    process.exitCode = 2;
    return;
  }
  const output = execFileSync("git", ["log", "--format=%H%x1f%an%x1f%ae%x1f%P%x1f%B%x1e", range], { encoding: "utf8" });
  const commits = parseGitLog(output);
  const failures = commits.map((commit) => ({ commit, problem: dcoProblem(commit) })).filter((item) => item.problem);

  if (failures.length === 0) {
    console.log(`DCO check passed: ${commits.length} commits checked.`);
    return;
  }
  console.error(`DCO check failed: ${failures.length} of ${commits.length} commits.`);
  for (const { commit, problem } of failures) console.error(`  ${commit.sha.slice(0, 12)} ${commit.authorName}: ${problem}`);
  console.error('Sign off with "git commit -s", or fix existing commits with "git rebase --signoff <base>".');
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
