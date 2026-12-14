#!/usr/bin/env node
// Brand the patched Code-OSS checkout: product.json, license, metadata, recommendations, and the
// built-in extension (task 1.2, patch groups 00-brand, 00-gallery, 30-builtin).
// SPDX-License-Identifier: MIT
// Ported from VSCodium/vscodium@5a73682ca091082675b10c9dc3f348c1d824d94f prepare_vscode.sh
// (MIT, see build/licenses/VSCodium.LICENSE), rewritten in Node. Changed: product.json values
// come from build/product.json instead of inline jq calls, a null deletes a key, and the
// recommended-extension list comes from registry/recommended-extensions.json (R1.3).
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDir, log, repoRoot, run, sourceRepositoryUrl, vscodeDir } from "./lib.mjs";

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Deep-merge `overlay` into `base`. Arrays and scalars replace; `null` deletes; `$comment` keys are dropped. */
export function mergeProduct(base, overlay) {
  const result = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (key === "$comment") continue;
    if (value === null) delete result[key];
    else if (isObject(value) && isObject(result[key])) result[key] = mergeProduct(result[key], value);
    else result[key] = value;
  }
  return result;
}

/** registry/recommended-extensions.json → product.json `extensionRecommendations`. */
export function toExtensionRecommendations(registry) {
  if (registry.version !== 1 || !Array.isArray(registry.extensions)) throw new Error("recommended-extensions.json: expected version 1 with an extensions array");
  const recommendations = {};
  for (const entry of registry.extensions) {
    if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i.test(entry.id ?? "")) throw new Error(`recommended-extensions.json: bad id ${entry.id}`);
    const conditions = [];
    if (Array.isArray(entry.languages) && entry.languages.length > 0) conditions.push({ languages: entry.languages });
    if (typeof entry.pathGlob === "string") conditions.push({ pathGlob: entry.pathGlob });
    if (conditions.length === 0) throw new Error(`recommended-extensions.json: ${entry.id} needs languages or pathGlob`);
    recommendations[entry.id] = { onFileOpen: conditions };
  }
  return recommendations;
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);

/** Replace the expected literals without changing the checkout's line endings. */
export function replaceBrandingText(text, relative, pairs) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  for (const [from, to] of pairs) {
    const expected = from.replace(/\r?\n/g, newline);
    if (!text.includes(expected)) throw new Error(`${relative}: expected to find "${from}"`);
    text = text.split(expected).join(to.replace(/\r?\n/g, newline));
  }
  return text;
}

function replaceIn(relative, pairs) {
  const path = join(vscodeDir, relative);
  writeFileSync(path, replaceBrandingText(readFileSync(path, "utf8"), relative, pairs));
}

const MAINTAINER = "Mermaide contributors";

function main() {
  // product.json
  const upstreamProduct = readJson(join(vscodeDir, "product.json"));
  const product = mergeProduct(upstreamProduct, readJson(join(buildDir, "product.json")));
  product.quality = "stable";
  product.extensionRecommendations = toExtensionRecommendations(readJson(join(repoRoot, "registry", "recommended-extensions.json")));
  writeJson(join(vscodeDir, "product.json"), product);
  log(`product.json: ${product.nameLong}, gallery ${product.extensionsGallery.serviceUrl}, ${Object.keys(product.extensionRecommendations).length} recommendations`);

  // License: Mermaide's Apache-2.0 license, followed by Code-OSS's MIT license it builds on.
  const codeOssLicense = readFileSync(join(vscodeDir, "LICENSE.txt"), "utf8");
  writeFileSync(join(vscodeDir, "LICENSE.txt"), `${readFileSync(join(repoRoot, "LICENSE"), "utf8")}\n\n---\n\nMermaide is built from Code-OSS, which is licensed as follows:\n\n${codeOssLicense}`);

  // Metadata that names Microsoft as the author of this build.
  const pkg = readJson(join(vscodeDir, "package.json"));
  pkg.author = { name: MAINTAINER };
  writeJson(join(vscodeDir, "package.json"), pkg);
  replaceIn("build/lib/electron.ts", [
    ["companyName: 'Microsoft Corporation'", `companyName: '${MAINTAINER}'`],
    ["copyright: 'Copyright (C) 2026 Microsoft. All rights reserved'", `copyright: 'Copyright (C) 2026 ${MAINTAINER}'`],
  ]);
  const manifest = readJson(join(vscodeDir, "resources", "server", "manifest.json"));
  writeJson(join(vscodeDir, "resources", "server", "manifest.json"), { ...manifest, name: "Mermaide", short_name: "Mermaide" });

  // Linux packages (VSCodium does the same with sed).
  replaceIn("resources/linux/debian/postinst.template", [["code-oss", "mermaide"]]);
  replaceIn("resources/linux/code.appdata.xml", [
    ["Visual Studio Code", "Mermaide"],
    ["https://code.visualstudio.com/docs/setup/linux", sourceRepositoryUrl],
    ['<url type="homepage">https://code.visualstudio.com</url>', `<url type="homepage">${sourceRepositoryUrl}</url>`],
    ["\t<screenshots>\n\t\t<screenshot type=\"default\">\n\t\t\t<image>https://code.visualstudio.com/home/home-screenshot-linux-lg.png</image>\n\t\t\t<caption>Editing TypeScript and searching for extensions</caption>\n\t\t</screenshot>\n\t</screenshots>\n", ""],
  ]);
  replaceIn("resources/linux/debian/control.template", [
    ["Microsoft Corporation <vscode-linux@microsoft.com>", MAINTAINER],
    ["Visual Studio Code", "Mermaide"],
    ["https://code.visualstudio.com/docs/setup/linux", sourceRepositoryUrl],
  ]);
  replaceIn("resources/linux/rpm/code.spec.template", [
    ["Microsoft Corporation", MAINTAINER],
    ["Visual Studio Code Team <vscode-linux@microsoft.com>", MAINTAINER],
    ["Visual Studio Code", "Mermaide"],
    ["https://code.visualstudio.com/docs/setup/linux", sourceRepositoryUrl],
  ]);
  // Windows installer.
  replaceIn("build/win32/code.iss", [
    ["https://code.visualstudio.com", sourceRepositoryUrl],
    ["Microsoft Corporation", MAINTAINER],
  ]);

  stageBuiltinExtensions();
}

export function stageBuiltinExtensions() {
  // 30-builtin: the Mermaide extension ships inside the app and is compiled with the others.
  const extension = join(repoRoot, "extensions", "mermaide");
  const target = join(vscodeDir, "extensions", "mermaide");
  rmSync(target, { recursive: true, force: true });
  // It's bundled by our own esbuild (the protocol package is inlined), so Code-OSS's gulp
  // only copies the files .vscodeignore leaves in.
  run(process.execPath, [join(extension, "build.mjs")], { cwd: repoRoot });
  cpSync(extension, target, { recursive: true, filter: (source) => !/[\\/]node_modules([\\/]|$)/.test(source.slice(extension.length)) });
  cpSync(join(repoRoot, "LICENSE"), join(target, "LICENSE"));
  const manifestPath = join(target, "package.json");
  const extensionManifest = readJson(manifestPath);
  delete extensionManifest.devDependencies;
  writeJson(manifestPath, extensionManifest);
  const remote = join(extension, "remote"), remoteTarget = join(vscodeDir, "extensions", "mermaide-remote");
  rmSync(remoteTarget, { recursive: true, force: true });
  cpSync(remote, remoteTarget, { recursive: true });
  cpSync(join(repoRoot, "LICENSE"), join(remoteTarget, "LICENSE"));
  rmSync(join(target, "remote"), { recursive: true, force: true });
  log("built-in extensions: extensions/mermaide and extensions/mermaide-remote");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
