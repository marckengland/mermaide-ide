#!/usr/bin/env node
// Downloads the official Node binary pinned in build/node.json for one target,
// verifies it against nodejs.org's SHASUMS256.txt, and extracts the executable
// to build/output/node/<target>/.
//
// Usage: node build/scripts/fetch-node.mjs <target>   e.g. darwin-arm64, win-x64

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const buildDir = join(here, "..");

/**
 * The archive name and the path of the executable inside it.
 * @param {string} version
 * @param {string} target
 * @returns {{ archive: string, executable: string, format: "tar.xz" | "tar.gz" | "zip" }}
 */
export function artifactFor(version, target) {
  const base = `node-v${version}-${target}`;
  if (target.startsWith("win-")) return { archive: `${base}.zip`, executable: `${base}/node.exe`, format: "zip" };
  if (target.startsWith("linux-")) return { archive: `${base}.tar.xz`, executable: `${base}/bin/node`, format: "tar.xz" };
  if (target.startsWith("darwin-")) return { archive: `${base}.tar.gz`, executable: `${base}/bin/node`, format: "tar.gz" };
  throw new Error(`Unknown target: ${target}`);
}

/**
 * Find a file's SHA-256 in SHASUMS256.txt.
 * @param {string} shasums
 * @param {string} file
 * @returns {string | undefined}
 */
export function expectedSha256(shasums, file) {
  for (const line of shasums.split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === file && hash && /^[0-9a-f]{64}$/.test(hash)) return hash;
  }
  return undefined;
}

/** @param {string} url */
async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Node distributes the complete license, including embedded third-party components. */
export function licensePathFor(version, target) {
  artifactFor(version, target);
  return `node-v${version}-${target}/LICENSE`;
}

export function nodeBundleReady(directory, version, executable) {
  try {
    const source = JSON.parse(readFileSync(join(directory, "SOURCE.json"), "utf8"));
    if (source.version !== version) return false;
    for (const [name, hash] of [[executable, source.binarySha256], ["LICENSE", source.licenseSha256]]) {
      if (!existsSync(join(directory, name)) || !/^[a-f0-9]{64}$/.test(hash ?? "") || createHash("sha256").update(readFileSync(join(directory, name))).digest("hex") !== hash) return false;
    }
    return true;
  } catch { return false; }
}

async function main() {
  const target = process.argv[2];
  const config = JSON.parse(readFileSync(join(buildDir, "node.json"), "utf8"));
  if (!target || !config.targets.includes(target)) {
    console.error(`Usage: node build/scripts/fetch-node.mjs <${config.targets.join("|")}>`);
    process.exitCode = 2;
    return;
  }
  const { archive, executable, format } = artifactFor(config.version, target);
  const license = licensePathFor(config.version, target);
  const baseUrl = `https://nodejs.org/dist/v${config.version}`;
  const shasums = (await download(`${baseUrl}/SHASUMS256.txt`)).toString("utf8");
  const expected = expectedSha256(shasums, archive);
  if (!expected) throw new Error(`${archive} is not listed in SHASUMS256.txt`);

  const data = await download(`${baseUrl}/${archive}`);
  const actual = createHash("sha256").update(data).digest("hex");
  if (actual !== expected) throw new Error(`Checksum mismatch for ${archive}: expected ${expected}, got ${actual}`);

  const work = mkdtempSync(join(tmpdir(), "mermaide-node-"));
  try {
    const archivePath = join(work, archive);
    writeFileSync(archivePath, data);
    // Windows has no unzip; its own bsdtar (System32, named in full so Git's GNU tar can't shadow
    // it on PATH) reads zip archives.
    if (format === "zip" && process.platform === "win32") execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", archivePath, "-C", work, executable, license]);
    else if (format === "zip") execFileSync("unzip", ["-q", archivePath, executable, license, "-d", work]);
    else execFileSync("tar", [format === "tar.xz" ? "-xJf" : "-xzf", archivePath, "-C", work, executable, license]);
    const outDir = join(buildDir, "output", "node", target);
    mkdirSync(outDir, { recursive: true });
    const outFile = join(outDir, format === "zip" ? "node.exe" : "node");
    copyFileSync(join(work, executable), outFile);
    copyFileSync(join(work, license), join(outDir, "LICENSE"));
    writeFileSync(join(outDir, "SOURCE.json"), `${JSON.stringify({ version: config.version, archive, sha256: actual, binarySha256: createHash("sha256").update(readFileSync(outFile)).digest("hex"), licenseSha256: createHash("sha256").update(readFileSync(join(outDir, "LICENSE"))).digest("hex"), url: `${baseUrl}/${archive}` }, null, 2)}\n`);
    console.log(`Node ${config.version} for ${target}: ${outFile} (sha256 of archive ${actual})`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
