// Preserve upstream notices and add the verified Mermaide component notices.
// SPDX-License-Identifier: Apache-2.0
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertNoticeArtifactReleasable, verifyNoticeArtifact } from "./notice-artifacts.mjs";

const HEADER = "Mermaide third-party notices\n";
const COMPONENTS = ["core", "extensions/mermaide/dist"];
const components = root => [...COMPONENTS, ...(existsSync(join(root, "extensions/mermaide-remote")) ? ["extensions/mermaide-remote/dist"] : [])];
const UPSTREAM = "ThirdPartyNotices.CodeOSS.txt";

export function electronNoticePath(appRoot, platform) {
  return platform === "darwin" ? join(appRoot, "..", "LICENSES.chromium.html") : join(appRoot, "..", "..", "LICENSES.chromium.html");
}

function combinedText({ appRoot, electronLicense }, original) {
  const upstream = readFileSync(original, "utf8");
  const electron = readFileSync(electronLicense, "utf8");
  if (!upstream.trim() || upstream.startsWith(HEADER) || !electron.trim()) throw new Error("Upstream Code-OSS or Electron notices are missing or invalid.");
  let text = HEADER + "\n--- Code-OSS and its bundled components ---\n" + upstream + "\n--- Electron and Chromium (original HTML) ---\n" + electron;
  for (const component of components(appRoot)) {
    verifyNoticeArtifact(join(appRoot, component));
    text += "\n--- Mermaide component: " + component + " ---\n" + readFileSync(join(appRoot, component, "ThirdPartyNotices.txt"), "utf8");
  }
  return text;
}

/** Validate every input before replacing the IDE's notices. Retain the untouched upstream copy. */
export function assembleIdeNotices(options) {
  const { appRoot } = options;
  const destination = join(appRoot, "ThirdPartyNotices.txt");
  const saved = join(appRoot, UPSTREAM);
  const original = existsSync(saved) ? saved : destination;
  const text = combinedText(options, original);
  if (!existsSync(saved)) copyFileSync(original, saved);
  writeFileSync(destination, text);
}

/** Packaging uses the shipped texts and manifests, never repository node_modules. */
export function verifyIdeNotices(options) {
  for (const component of components(options.appRoot)) assertNoticeArtifactReleasable(join(options.appRoot, component));
  const expected = combinedText(options, join(options.appRoot, UPSTREAM));
  if (readFileSync(join(options.appRoot, "ThirdPartyNotices.txt"), "utf8") !== expected) throw new Error("IDE notices changed or are stale; rebuild before packaging.");
  return true;
}
