#!/usr/bin/env node
// Pick the Code-OSS release to build from and, with --write, update build/upstream.json (task 1.3).
// SPDX-License-Identifier: Apache-2.0
//
// The rule (R46.4, R1.2): the newest release that is at least 14 days old and whose minor line
// has at least one patch release. A newer patch release on the line we're already on is taken
// right away, whatever its age, because patch releases carry the fixes (including security ones)
// and R1.2 asks for those within 7 days.
//
// Usage: node build/scripts/update-upstream.mjs [--write] [--today YYYY-MM-DD]
// Prints a JSON summary. Uses GITHUB_TOKEN for the GitHub API when it's set.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildDir, readUpstream, run } from "./lib.mjs";

export const MIN_AGE_DAYS = 14;
const DAY = 24 * 60 * 60 * 1000;

/** `1.136.2` → [1, 136, 2]; anything else (insiders, pre-releases) → undefined. */
export function parseVersion(tag) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * @param {readonly { tag: string, date: string }[]} releases  every stable tag with its commit date
 * @param {{ today: Date, currentTag: string }} options
 * @returns {{ tag: string, reason: string } | undefined}
 */
export function pickRelease(releases, { today, currentTag }) {
  const parsed = releases.map((release) => ({ ...release, version: parseVersion(release.tag) })).filter((release) => release.version);
  const current = parseVersion(currentTag);
  const lines = new Map();
  for (const release of parsed) {
    const key = `${release.version[0]}.${release.version[1]}`;
    lines.set(key, [...(lines.get(key) ?? []), release]);
  }
  const candidates = [];
  for (const line of lines.values()) {
    if (!line.some((release) => release.version[2] >= 1)) continue; // no patch release yet
    for (const release of line) {
      const age = (today.getTime() - Date.parse(release.date)) / DAY;
      const sameLineFix = current && release.version[0] === current[0] && release.version[1] === current[1] && release.version[2] > current[2];
      if (age >= MIN_AGE_DAYS) candidates.push({ ...release, reason: `${Math.floor(age)} days old, and ${release.version[0]}.${release.version[1]} has a patch release` });
      else if (sameLineFix) candidates.push({ ...release, reason: `a newer patch release on the pinned ${release.version[0]}.${release.version[1]} line (fixes are taken right away)` });
    }
  }
  candidates.sort((a, b) => compare(b.version, a.version));
  const best = candidates[0];
  return best ? { tag: best.tag, reason: best.reason } : undefined;
}

async function github(path) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "mermaide-upstream-update" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`GitHub API ${path}: HTTP ${response.status}`);
  return response.json();
}

async function raw(tag, file) {
  const response = await fetch(`https://raw.githubusercontent.com/microsoft/vscode/${tag}/${file}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${file} at ${tag}: HTTP ${response.status}`);
  return response.text();
}

async function main() {
  const { values } = parseArgs({ options: { write: { type: "boolean", default: false }, today: { type: "string" } } });
  const today = values.today ? new Date(`${values.today}T00:00:00Z`) : new Date();
  const upstream = readUpstream();
  const current = upstream.codeOss;

  // Stable tags from the last few minor lines; only those need dates.
  const tags = run("git", ["ls-remote", "--tags", "--refs", current.repository], { capture: true })
    .stdout.split("\n")
    .map((line) => line.split("\t"))
    .filter(([sha, ref]) => sha && ref)
    .map(([sha, ref]) => ({ sha, tag: ref.replace("refs/tags/", "") }))
    .filter(({ tag }) => parseVersion(tag));
  const newestMinor = Math.max(...tags.map(({ tag }) => parseVersion(tag)[1]));
  const recent = tags.filter(({ tag }) => parseVersion(tag)[1] >= newestMinor - 6);
  const releases = [];
  for (const { tag, sha } of recent) {
    const commit = await github(`/repos/microsoft/vscode/commits/${sha}`);
    releases.push({ tag, sha, date: commit.commit.committer.date });
  }

  const pick = pickRelease(releases, { today, currentTag: current.tag });
  if (!pick) throw new Error("No Code-OSS release meets the rule");
  const chosen = releases.find((release) => release.tag === pick.tag);
  const changed = chosen.tag !== current.tag;
  const summary = { current: current.tag, chosen: chosen.tag, commit: chosen.sha, reason: pick.reason, changed };
  if (changed) {
    const npmrc = await raw(chosen.tag, ".npmrc");
    const electron = /^target="?([^"\n]+)"?$/m.exec(npmrc)?.[1];
    const node = (await raw(chosen.tag, ".nvmrc")).trim();
    if (!electron || !/^\d+\.\d+\.\d+$/.test(node)) throw new Error(`Couldn't read the Electron or Node version at ${chosen.tag}`);
    Object.assign(summary, { electron, node });
    if (values.write) {
      const path = join(buildDir, "upstream.json");
      const next = JSON.parse(readFileSync(path, "utf8"));
      next.codeOss = { ...next.codeOss, tag: chosen.tag, commit: chosen.sha, released: chosen.date.slice(0, 10), electron, node };
      writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
    }
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
