// Records for native outputs built from reviewed source inputs (task 8.3).
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** Check dyld/ABI compatibility without creating an entry or calling any credential API. */
export function assertKeyringBindingLoads(file) {
  const env = {};
  for (const name of ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"]) if (process.env[name]) env[name] = process.env[name];
  try {
    execFileSync(process.execPath, ["-e", 'const binding = require(process.argv[1]); if (typeof binding.AsyncEntry !== "function") throw Error("Missing AsyncEntry export");', resolve(file)], { env, timeout: 10000, maxBuffer: 16384, stdio: ["ignore", "ignore", "pipe"] });
  } catch (cause) {
    throw new Error("Keyring native binding could not load; rebuild native outputs before packaging.", { cause });
  }
}
const TARGETS = new Set(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);

function relativeFile(directory, name) {
  if (typeof name !== "string" || name.includes("\\") || name.startsWith("/") || name.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Native output path escapes its directory.");
  const file = resolve(directory, name), base = realpathSync(directory);
  if (!file.startsWith(resolve(directory) + sep)) throw new Error("Native output path escapes its directory.");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024 || !realpathSync(file).startsWith(base + sep)) throw new Error("Native output is not a contained regular file: " + name);
  return file;
}

function validate(record, directory, target, inputSha256) {
  if (record.version !== 1 || !TARGETS.has(record.target) || record.target !== target) throw new Error("Native build target mismatch.");
  if (!/^[a-f0-9]{64}$/.test(record.inputSha256 ?? "") || record.inputSha256 !== inputSha256) throw new Error("Native build inputs are stale.");
  if (!Array.isArray(record.entries) || !record.entries.length || record.entries.length > 1000) throw new Error("Native license component entries are missing.");
  const identities = new Set(); let bytes = 0;
  for (const entry of record.entries) {
    if (typeof entry.identity !== "string" || !entry.identity || identities.has(entry.identity) || typeof entry.license !== "string" || !entry.license.trim() || !Array.isArray(entry.documents) || !entry.documents.length) throw new Error("Native license component is invalid or duplicated.");
    identities.add(entry.identity);
    for (const document of entry.documents) {
      if (typeof document.name !== "string" || typeof document.text !== "string" || !document.text.trim() || sha256(document.text) !== document.sha256) throw new Error("Native license document hash mismatch.");
      bytes += Buffer.byteLength(document.text);
      if (bytes > 16 * 1024 * 1024) throw new Error("Native license documents exceed their limit.");
    }
  }
  if (!Array.isArray(record.binaries) || !record.binaries.length || record.binaries.length > 100) throw new Error("Native build outputs are missing.");
  const destinations = new Set();
  for (const binary of record.binaries) {
    if (typeof binary.destination !== "string" || !/^node_modules\/(?:[a-zA-Z0-9@._-]+\/)+[a-zA-Z0-9._-]+$/.test(binary.destination) || binary.destination.split("/").includes("..") || destinations.has(binary.destination)) throw new Error("Native staging destination path is invalid or duplicated.");
    destinations.add(binary.destination);
    if (!Array.isArray(binary.components) || !binary.components.length || binary.components.some((identity) => !identities.has(identity))) throw new Error("Native binary has an uncovered license component.");
    if (sha256(readFileSync(relativeFile(directory, binary.file))) !== binary.sha256) throw new Error("Native binary hash changed: " + binary.file);
  }
  return record;
}

export function writeNativeBuildRecord({ directory, target, inputSha256, entries, binaries }) {
  const record = {
    version: 1, target, inputSha256,
    entries: entries.map((entry) => ({ ...entry, documents: entry.documents.map((document) => ({ ...document, sha256: sha256(document.text) })) })),
    binaries: binaries.map((binary) => ({ ...binary, sha256: sha256(readFileSync(relativeFile(directory, binary.file))) })),
  };
  validate(record, directory, target, inputSha256);
  writeFileSync(join(directory, "build-record.json"), JSON.stringify(record, null, 2) + "\n");
  return record;
}

export function readNativeBuildRecord({ directory, target, inputSha256 }) {
  const file = join(directory, "build-record.json"), stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 24 * 1024 * 1024) throw new Error("Native build record exceeds its limit or is not a regular file.");
  return validate(JSON.parse(readFileSync(file, "utf8")), directory, target, inputSha256);
}

/** Source builds must produce the requested thin Mach-O, ELF64, or PE target. */
export function assertNativeArchitecture(file, arch) {
  const bytes = readFileSync(file); let actual;
  if (bytes.length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf) actual = { 16777223: "x64", 16777228: "arm64" }[bytes.readUInt32LE(4)];
  else if (bytes.length >= 64 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) && bytes[4] === 2 && bytes[5] === 1) actual = { 62: "x64", 183: "arm64" }[bytes.readUInt16LE(18)];
  else if (bytes.length >= 64 && bytes.toString("ascii", 0, 2) === "MZ") {
    const offset = bytes.readUInt32LE(0x3c);
    if (offset <= bytes.length - 6 && bytes.toString("ascii", offset, offset + 4) === "PE\0\0") actual = { 34404: "x64", 43620: "arm64" }[bytes.readUInt16LE(offset + 4)];
  }
  if (!actual || actual !== arch) throw new Error("Native binary architecture does not match target " + arch + ": " + file);
}
