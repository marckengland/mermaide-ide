// Offline notice artifacts shared by the Core, extension, and packaging builds.
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { collectBundledNoticeEntries, renderBundledNotices } from "../../core/bundled-notices.mjs";

const TEXT = "ThirdPartyNotices.txt";
const MANIFEST = "ThirdPartyNotices.json";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Inventory the component directory, including source maps and opaque native binaries. */
export function noticePayload(directory, excludeSourceMaps = false) {
  const files = [];
  function visit(folder) {
    for (const name of readdirSync(folder).sort()) {
      if (folder === directory && (name === TEXT || name === MANIFEST)) continue;
      if (excludeSourceMaps && name.endsWith(".map")) continue;
      const file = join(folder, name), stat = lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error("Notice payload contains a symlink: " + file);
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) files.push({ path: relative(directory, file).split("\\").join("/"), sha256: digest(readFileSync(file)) });
      else throw new Error("Notice payload is not a regular file: " + file);
      if (files.length > 50_000) throw new Error("Notice payload inventory exceeds its limit.");
    }
  }
  visit(directory);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function validateEntries(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 5000) throw new Error("Notice entries are missing or exceed their limit.");
  for (const entry of entries) {
    if (typeof entry.identity !== "string" || !entry.identity.trim() || typeof entry.license !== "string" || !entry.license.trim()) throw new Error("Notice identity or license metadata is missing.");
    if (!Array.isArray(entry.documents) || !entry.documents.length) throw new Error("Notice license documents are missing: " + entry.identity);
    for (const document of entry.documents) if (typeof document.name !== "string" || typeof document.text !== "string" || !document.text.trim()) throw new Error("Notice license document is empty: " + entry.identity);
  }
}

const isNativePayload = (file) => /(?:\.node|\.dll|\.so|\.dylib|\.exe(?:\.zst)?)$|(?:^|\/)(?:rg|spawn-helper)$/.test(file) && file.startsWith("node_modules/");

/** Write stable texts and bind them to the files built from the recorded package inputs. */
export function writeNoticeArtifact({ directory, entries, excludeSourceMaps = false, nativeReviews = {} }) {
  validateEntries(entries);
  const unique = new Map();
  for (const entry of entries) {
    const previous = unique.get(entry.identity);
    if (previous && JSON.stringify(previous) !== JSON.stringify(entry)) throw new Error("Conflicting bundled license copies: " + entry.identity);
    unique.set(entry.identity, entry);
  }
  const ordered = [...unique.values()].sort((a, b) => a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0);
  const files = noticePayload(directory, excludeSourceMaps);
  const identities = new Set(ordered.map((entry) => entry.identity));
  const nativeBinaries = files.filter(({ path }) => isNativePayload(path)).map(({ path, sha256 }) => {
    const review = nativeReviews[path];
    const complete = review?.sha256 === sha256 && Array.isArray(review.components) && review.components.length > 0 && review.components.every((identity) => identities.has(identity)) && typeof review.evidence === "string" && review.evidence.trim().length > 0;
    return { path, sha256, reviewed: complete, ...(complete ? { components: review.components, evidence: review.evidence } : {}) };
  });
  const unresolved = nativeBinaries.filter((binary) => !binary.reviewed);
  const text = renderBundledNotices(ordered) + (unresolved.length ? "\nNative binary notice review incomplete (development artifact):\n" + unresolved.map((binary) => binary.path).join("\n") + "\n" : "");
  const manifest = {
    version: 1,
    entries: ordered.map(({ identity, license, documents }) => ({ identity, license, documents: documents.map(({ name, text }) => ({ name, length: text.length, sha256: digest(text) })) })),
    noticeSha256: digest(text),
    excludeSourceMaps,
    files,
    nativeBinaries,
  };
  writeFileSync(join(directory, TEXT), text);
  writeFileSync(join(directory, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

/** Verify from the artifact alone, without the original checkout or installed packages. */
export function verifyNoticeArtifact(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, MANIFEST), "utf8"));
  const text = readFileSync(join(directory, TEXT), "utf8");
  if (manifest.version !== 1 || !Array.isArray(manifest.entries) || !manifest.entries.length || digest(text) !== manifest.noticeSha256) throw new Error("Notice text is missing, changed, or stale: " + directory);
  for (const entry of manifest.entries) {
    if (!entry.identity || !entry.license || !entry.documents?.length) throw new Error("Notice license entry is missing: " + directory);
    for (const document of entry.documents) {
      const marker = "\n--- " + entry.identity + " / " + document.name + " ---\n";
      const start = text.indexOf(marker);
      if (start < 0 || !Number.isSafeInteger(document.length) || document.length < 1 || digest(text.slice(start + marker.length, start + marker.length + document.length)) !== document.sha256) throw new Error("Notice entry is absent or changed: " + entry.identity);
    }
  }
  if (JSON.stringify(noticePayload(directory, manifest.excludeSourceMaps === true)) !== JSON.stringify(manifest.files)) throw new Error("Notice payload inventory mismatch (changed, added, or removed file): " + directory);
  return manifest;
}

/** Rehydrate verified entries when the built component is staged into the IDE. */
export function readNoticeEntries(directory) {
  const manifest = verifyNoticeArtifact(directory);
  const text = readFileSync(join(directory, TEXT), "utf8");
  return manifest.entries.map(({ identity, license, documents }) => ({ identity, license, documents: documents.map(({ name, length }) => {
    const marker = "\n--- " + identity + " / " + name + " ---\n";
    const start = text.indexOf(marker) + marker.length;
    return { name, text: text.slice(start, start + length) };
  }) }));
}

/** Full Apache terms and the original port attributions accompany every source bundle. */
export function sourceNoticeEntries({ root, inputs }) {
  const overrides = JSON.parse(readFileSync(join(root, "core", "licenses", "sources.json"), "utf8"));
  const entries = collectBundledNoticeEntries({ root, inputs, overrides });
  const documents = ["LICENSE", "NOTICE", "core/PORTED.md"].map((name) => ({ name, text: readFileSync(join(root, name), "utf8") }));
  for (const folder of ["core/licenses", "build/licenses"]) for (const name of readdirSync(join(root, folder)).sort()) {
    if (/\.(?:LICENSE|NOTICE)$/.test(name)) documents.push({ name: folder + "/" + name, text: readFileSync(join(root, folder, name), "utf8") });
  }
  entries.push({ identity: "Mermaide and attributed ports", license: "Apache-2.0 AND MIT", documents });
  return entries;
}

/** Wrapper licenses alone do not establish the dependency closure inside a native binary. */
export function assertNoticeArtifactReleasable(directory) {
  const manifest = verifyNoticeArtifact(directory);
  const binaries = manifest.files.filter(({ path }) => isNativePayload(path));
  if (!Array.isArray(manifest.nativeBinaries) || binaries.some(({ path, sha256 }) => {
    const review = manifest.nativeBinaries.find((binary) => binary.path === path);
    return !review?.reviewed || review.sha256 !== sha256 || !review.components?.length || !review.evidence || review.components.some((identity) => !manifest.entries.some((entry) => entry.identity === identity));
  })) throw new Error("Native notice review incomplete; release packaging is blocked: " + binaries.map((binary) => binary.path).join(", "));
  return true;
}
