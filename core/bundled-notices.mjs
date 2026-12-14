import { constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { normalizeLicense } from "../scripts/check-licenses.mjs";

function boundedText(file, limit) {
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw new Error("Bundled license input is not a regular file or exceeds its size limit: " + file);
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size > limit) throw new Error("Bundled license input changed: " + file);
    const bytes = Buffer.alloc(opened.size + 1); let total = 0;
    while (total < bytes.length) { const count = readSync(descriptor, bytes, total, bytes.length - total, total); if (!count) break; total += count; }
    const after = fstatSync(descriptor);
    if (total !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw new Error("Bundled license input changed while reading: " + file);
    const text = bytes.subarray(0, total).toString("utf8");
    if (!Buffer.from(text).equals(bytes.subarray(0, total))) throw new Error("Bundled license text is not UTF-8: " + file);
    return text;
  } finally { closeSync(descriptor); }
}

/** Read a reviewed upstream text without accepting changed bytes or escaped paths. */
export function reviewedLicenseText(root, pin) {
  if (!pin || typeof pin.file !== "string" || !/^[a-f0-9]{64}$/.test(pin.sha256 ?? "")) throw new Error("Reviewed bundled license pin is invalid.");
  const project = path.resolve(root), file = path.resolve(project, pin.file);
  const reviewed = path.join(realpathSync(project), "core", "licenses");
  if (!file.startsWith(path.join(project, "core", "licenses") + path.sep) || realpathSync(path.join(project, "core", "licenses")) !== reviewed || !realpathSync(file).startsWith(reviewed + path.sep)) throw new Error("Bundled license fallback escapes its reviewed directory.");
  const text = boundedText(file, 1_048_576);
  if (createHash("sha256").update(text).digest("hex") !== pin.sha256) throw new Error("Reviewed bundled license fallback hash mismatch.");
  return text;
}

/** Full license texts for the package inputs that esbuild actually emitted. */
export function collectBundledNoticeEntries({ root, inputs, roots, overrides = {}, requireMetadata = true }) {
  if (!Array.isArray(inputs) || inputs.length > 25_000) throw new Error("Bundled license input count exceeds its limit.");
  const project = path.resolve(root), directories = new Set();
  for (const source of inputs) {
    if (typeof source !== "string" || source.length > 16_384) throw new Error("Invalid bundled license source path.");
    const absolute = path.resolve(project, source), parts = absolute.split(path.sep), marker = parts.lastIndexOf("node_modules");
    if (marker < 0) continue;
    if (path.relative(project, absolute).startsWith(".." + path.sep)) throw new Error("Bundled third-party source is outside the project.");
    const scoped = parts[marker + 1]?.startsWith("@"), count = scoped ? 3 : 2;
    if (parts.length <= marker + count) throw new Error("Cannot identify the bundled package root.");
    directories.add(parts.slice(0, marker + count).join(path.sep));
  }
  if (directories.size > 1000) throw new Error("Bundled package count exceeds its license limit.");
  const identities = new Map();
  for (const directory of directories) {
    const metadata = JSON.parse(boundedText(path.join(directory, "package.json"), 65_536));
    if (typeof metadata.name !== "string" || typeof metadata.version !== "string") throw new Error("Bundled package identity is unavailable: " + directory);
    metadata.license = normalizeLicense(metadata.license ?? metadata.licenses);
    identities.set(directory, metadata);
  }
  const dependency = (from, name) => {
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) throw new Error("Invalid bundled dependency name.");
    for (let directory = from; ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, "node_modules", name); if (directories.has(candidate)) return candidate;
      if (directory === project || path.dirname(directory) === directory) return undefined;
    }
  };
  const selected = roots ? new Set() : new Set(directories);
  const pending = roots ? roots.map((name) => { const found = dependency(project, name); if (!found) throw new Error("Bundled notice root is absent: " + name); return found; }) : [];
  while (pending.length) {
    const directory = pending.pop(); if (selected.has(directory)) continue; selected.add(directory);
    const metadata = identities.get(directory);
    for (const name of Object.keys({ ...metadata.dependencies, ...metadata.optionalDependencies, ...metadata.peerDependencies })) { const found = dependency(directory, name); if (found && !selected.has(found)) pending.push(found); }
  }
  const packages = []; let bytes = 0, files = 0;
  for (const directory of [...selected].sort()) {
    const metadata = identities.get(directory);
    const names = [], folder = opendirSync(directory); let entries = 0;
    try {
      for (let entry = folder.readSync(); entry !== null; entry = folder.readSync()) {
        if (++entries > 1024) throw new Error("Bundled package directory scan exceeds its limit.");
        if (/^(?:licen[cs]e|notice|copying)(?:[._-].*)?$/i.test(entry.name)) names.push(entry.name);
      }
    } finally { folder.closeSync(); }
    const fallback = overrides[metadata.name + "@" + metadata.version];
    const licenseFiles = names.sort().map((name) => ({ name, file: path.join(directory, name) }));
    const missingLicense = !names.some((name) => /^(?:licen[cs]e|copying)(?:[._-].*)?$/i.test(name));
    if (missingLicense || (!metadata.license && fallback?.license)) {
      if (!fallback || typeof fallback.file !== "string" || !/^[a-f0-9]{64}$/.test(fallback.sha256 ?? "")) throw new Error("Bundled license missing for " + metadata.name + "@" + metadata.version + ".");
      const file = path.resolve(project, fallback.file);
      reviewedLicenseText(project, fallback);
      if (missingLicense) licenseFiles.push({ name: "LICENSE (pinned upstream)", file });
      metadata.license ??= normalizeLicense(fallback.license);
    }
    if (requireMetadata && !metadata.license) throw new Error("Bundled license metadata missing for " + metadata.name + "@" + metadata.version + ".");
    const documents = [];
    for (const { name, file } of licenseFiles) {
      if (++files > 5000) throw new Error("Bundled license file count exceeds its limit.");
      const text = boundedText(file, 1_048_576); bytes += Buffer.byteLength(text);
      if (!text.trim()) throw new Error("Empty bundled license text: " + file);
      if (bytes > 16 * 1024 * 1024) throw new Error("Bundled license text exceeds its aggregate limit.");
      documents.push({ name, text });
    }
    packages.push({ identity: metadata.name + "@" + metadata.version, license: metadata.license, documents });
  }
  return packages.sort((a, b) => a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0);
}

/** Backward-compatible text API for callers that do not need package metadata. */
export function collectBundledNotices(options) {
  return renderBundledNotices(collectBundledNoticeEntries({ requireMetadata: false, ...options }));
}

export function renderBundledNotices(entries) {
  return "\nFull license and notice texts for bundled third-party packages\n" + entries.map((entry) => entry.documents.map(({ name, text }) => "\n--- " + entry.identity + " / " + name + " ---\n" + text + (text.endsWith("\n") ? "" : "\n")).join("")).join("");
}
