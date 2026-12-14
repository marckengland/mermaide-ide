// Offline notices from actual Metro inputs and pinned native upstream texts.
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewedLicenseText } from "../../../core/bundled-notices.mjs";
import { sourceNoticeEntries, writeNoticeArtifact } from "../../../build/scripts/notice-artifacts.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const digest = value => createHash("sha256").update(value).digest("hex");
export function metroInputs(map) {
  if (!Array.isArray(map.sources) || map.sources.length > 25_000) throw new Error("Invalid Metro source inventory.");
  return map.sources.filter(source => {
    if (typeof source !== "string" || source.length > 16_384 || source.split("/").includes("..")) throw new Error("Invalid Metro source path.");
    return !source.startsWith("\0");
  }).map(source => source.replace(/^\//, ""));
}
export function nativeNoticeEntries(project = root) {
  const sources = JSON.parse(readFileSync(join(project, "core/licenses/mobile/sources.json"), "utf8"));
  return sources.entries.map(entry => ({ identity: entry.identity, license: entry.license, documents: entry.documents.map(document => ({ name: document.source, text: reviewedLicenseText(project, document) })) }));
}
export function generateNotices(mapFile, destination) {
  const inputs = metroInputs(JSON.parse(readFileSync(mapFile, "utf8")));
  // Native modules can be linked without a corresponding JavaScript import.
  const dependencies = join(root, "apps/companion/node_modules");
  for (const base of [dependencies, join(root, "node_modules")]) {
    for (const name of readdirSync(base)) {
      if (name !== "expo" && !name.startsWith("expo-")) continue;
      const metadata = join(base, name, "package.json");
      inputs.push(metadata);
    }
  }
  const entries = [...sourceNoticeEntries({ root, inputs }), ...nativeNoticeEntries()];
  const unique = [...new Map(entries.map(entry => [entry.identity, entry])).values()].sort((a, b) => a.identity.localeCompare(b.identity, "en"));
  const asset = { version: 1, lockSha256: digest(readFileSync(join(root, "package-lock.json"))), entries: unique };
  writeFileSync(destination, JSON.stringify(asset) + "\n");
  return unique;
}
export function exportNotices(directory, entries) {
  return writeNoticeArtifact({ directory: resolve(directory), entries, excludeSourceMaps: true });
}
