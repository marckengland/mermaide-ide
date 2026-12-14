// Original notices for native source and Cargo-resolved inputs.
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { reviewedLicenseText } from "../../core/bundled-notices.mjs";
import { findViolations } from "../../scripts/check-licenses.mjs";

const LICENSE_NAME = /^(?:licen[cs]e|copying|unlicense)(?:[._-].*)?$/i;
const NOTICE_NAME = /^(?:copyright|notice)(?:[._-].*)?$/i;

export function nativeLicenseDocuments(directory, { inheritFrom, licenseFile } = {}) {
  const root = realpathSync(directory), documents = []; let scanned = 0, bytes = 0;
  function read(file, name) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_048_576 || !realpathSync(file).startsWith(root + sep)) throw new Error("Native license is not a contained regular file: " + name);
    const data = readFileSync(file), text = data.toString("utf8");
    if (!text.trim() || !Buffer.from(text).equals(data)) throw new Error("Native license text is empty or not UTF-8: " + name);
    bytes += data.length;
    if (bytes > 16 * 1024 * 1024 || documents.length >= 5000) throw new Error("Native license text limit exceeded.");
    documents.push({ name, text });
  }
  function visit(folder, depth, licenseFolder = false) {
    if (depth > 32) throw new Error("Native license directory depth exceeds its limit.");
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (++scanned > 50_000) throw new Error("Native license directory scan exceeds its limit.");
      if ([".git", "target", "build", "node_modules"].includes(entry.name)) continue;
      const file = join(folder, entry.name), name = relative(directory, file).split("\\").join("/");
      if (entry.isDirectory()) visit(file, depth + 1, licenseFolder || /^(?:licenses|notices)$/i.test(entry.name));
      else if (licenseFolder || LICENSE_NAME.test(entry.name) || NOTICE_NAME.test(entry.name) || name === licenseFile) read(file, name);
      else if (entry.isSymbolicLink() && /^(?:licenses|notices)$/i.test(entry.name)) throw new Error("Native source license scan refuses license-directory symlinks: " + name);
    }
  }
  visit(directory, 0);
  if (licenseFile && !documents.some((document) => document.name === licenseFile)) {
    const file = resolve(directory, licenseFile);
    if (!file.startsWith(resolve(directory) + sep)) throw new Error("Native license path escapes its package.");
    read(file, licenseFile);
  }
  if (!documents.some((document) => LICENSE_NAME.test(document.name.split("/").at(-1)) || document.name === licenseFile) && inheritFrom && realpathSync(directory).startsWith(realpathSync(inheritFrom) + sep)) {
    const inherited = nativeLicenseDocuments(inheritFrom);
    documents.push(...inherited.filter((document) => !document.name.includes("/")).map((document) => ({ ...document, name: "workspace/" + document.name })));
  }
  if (!documents.some((document) => LICENSE_NAME.test(document.name.split("/").at(-1)) || document.name === licenseFile)) throw new Error("Native license missing in " + directory);
  return documents.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Cargo already filtered platform predicates. Retain normal and build/proc-macro closure. */
export function cargoNoticePackages(metadata) {
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const selected = new Set(), pending = [metadata.resolve.root];
  while (pending.length) {
    const id = pending.pop();
    if (selected.has(id)) continue;
    const node = nodes.get(id);
    if (!node || !packages.has(id)) throw new Error("Missing or unresolved Cargo notice component: " + id);
    selected.add(id);
    if (selected.size > 1000) throw new Error("Cargo notice package count exceeds its limit.");
    for (const dep of node.deps) if (dep.dep_kinds.some((kind) => kind.kind === null || kind.kind === "build")) pending.push(dep.pkg);
  }
  return [...selected].map((id) => packages.get(id)).sort((a, b) => (a.name + "@" + a.version).localeCompare(b.name + "@" + b.version));
}

export function cargoNoticeEntries({ root, metadata, projectDirectory, rootLicense, overrides = JSON.parse(readFileSync(join(root, "build", "native", "license-overrides.json"), "utf8")) }) {
  const policy = JSON.parse(readFileSync(join(root, "scripts", "license-policy.json"), "utf8"));
  return cargoNoticePackages(metadata).map((pkg) => {
    const license = (pkg.license ?? (pkg.id === metadata.resolve.root ? rootLicense : undefined))?.replace(/^MIT\/Apache-2\.0$/, "MIT OR Apache-2.0");
    const violations = findViolations([{ name: pkg.name, version: pkg.version, license, path: "cargo:" + pkg.name }], policy);
    if (violations.length) throw new Error("Native dependency license rejected: " + pkg.name + "@" + pkg.version + " (" + violations[0].problem + ")");
    let documents;
    try { documents = nativeLicenseDocuments(dirname(pkg.manifest_path), { inheritFrom: projectDirectory, licenseFile: pkg.license_file ? relative(dirname(pkg.manifest_path), pkg.license_file).split("\\").join("/") : undefined }); }
    catch (error) {
      const pin = overrides[pkg.name + "@" + pkg.version];
      if (!pin || !error.message.startsWith("Native license missing in ")) throw error;
      const vcs = JSON.parse(readFileSync(join(dirname(pkg.manifest_path), ".cargo_vcs_info.json"), "utf8"));
      if (pin.vcsCommit !== vcs.git?.sha1) throw new Error("Native license source commit mismatch: " + pkg.name);
      documents = [{ name: "LICENSE (reviewed upstream)", text: reviewedLicenseText(root, pin) }];
    }
    documents.push(...nativeCopyrightComments(dirname(pkg.manifest_path)));
    return { identity: "cargo:" + pkg.name + "@" + pkg.version, license, documents };
  });
}

/** Join independently collected wrapper/source notices; reject incompatible attributions. */
export function mergeNativeNoticeEntries(entries) {
  const merged = new Map();
  for (const entry of entries) {
    const previous = merged.get(entry.identity);
    if (previous && previous.license !== entry.license) throw new Error("Conflicting native notice license: " + entry.identity);
    const documents = new Map((previous?.documents ?? []).map((document) => [document.name, document]));
    for (const document of entry.documents) {
      if (documents.has(document.name) && documents.get(document.name).text !== document.text) throw new Error("Conflicting native notice text: " + entry.identity + " " + document.name);
      documents.set(document.name, { name: document.name, text: document.text });
    }
    merged.set(entry.identity, { identity: entry.identity, license: entry.license, documents: [...documents.values()] });
  }
  return [...merged.values()];
}

/** Retain source-embedded copyright/grant blocks, including vendored C libraries. */
export function nativeCopyrightComments(directory) {
  const documents = [], seen = new Set(); let scanned = 0, bytes = 0;
  function visit(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (++scanned > 50_000) throw new Error("Native copyright scan exceeds its limit.");
      if ([".git", "target", "build", "node_modules", "prebuilds"].includes(entry.name)) continue;
      const file = join(folder, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && /\.(?:c|h|cc|cpp|hpp|rs)$/.test(entry.name)) {
        if (lstatSync(file).size > 32 * 1024 * 1024) throw new Error("Native source comment input exceeds its limit.");
        const source = readFileSync(file, "utf8");
        const blocks = [...source.matchAll(/\/\*[\s\S]*?\*\//g), ...source.matchAll(/(?:^[ \t]*\/\/[^\r\n]*(?:\r?\n|$))+/gm)];
        for (const block of blocks) {
          const text = block[0];
          if (!/copyright/i.test(text) || !/permission|redistribution|licen[cs]e|public domain|disclaims copyright/i.test(text)) continue;
          const hash = createHash("sha256").update(text).digest("hex");
          if (seen.has(hash)) continue;
          seen.add(hash); bytes += Buffer.byteLength(text);
          if (bytes > 16 * 1024 * 1024 || documents.length >= 5000) throw new Error("Native copyright texts exceed their limit.");
          documents.push({ name: relative(directory, file).split("\\").join("/") + " copyright " + block.index, text });
        }
      }
    }
  }
  visit(directory);
  return documents;
}
