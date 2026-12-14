#!/usr/bin/env node
// Package the pinned Code-OSS remote host with the same Core and workspace extension.
// SPDX-License-Identifier: Apache-2.0
import { remoteBuildId } from "./remote-build-id.mjs";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appRootOf, nodeTarget } from "./bundle-core.mjs";
import { nodeBundleReady } from "./fetch-node.mjs";
import { assertNoticeArtifactReleasable } from "./notice-artifacts.mjs";
import { buildDir, npmCommand, readUpstream, run, target, repoRoot, vscodeDir, workRoot } from "./lib.mjs";

export function verifyRemoteServer(root, commit, buildId) {
  const product = JSON.parse(readFileSync(join(root, "product.json"), "utf8"));
  if (product.applicationName !== "mermaide" || product.commit !== commit || !/^[a-f0-9]{64}$/.test(buildId ?? "") || product.mermaideRemoteBuild !== buildId || product.agentSdks) throw Error("Remote server build does not match this desktop.");
  for (const file of ["node" + (process.platform === "win32" ? ".exe" : ""), "out/server-main.js", "core/mermaide.mjs", "core/node" + (process.platform === "win32" ? ".exe" : ""), "extensions/mermaide/dist/extension.js", "ThirdPartyNotices.txt", "LICENSE"]) {
    if (!existsSync(join(root, file))) throw Error("Remote server runtime or notice is missing: " + file);
  }
  if (readdirSync(join(root, "extensions")).some(name => /copilot/i.test(name)) || existsSync(join(root, "node_modules/@github/copilot"))) throw Error("Remote server contains a prohibited Copilot payload.");
  return true;
}

export function buildRemoteServer() {
  const { platform, arch } = target(), commit = readUpstream().codeOss.commit;
  const version = JSON.parse(readFileSync(join(buildDir, "node.json"), "utf8")).version;
  const nodeSource = join(buildDir, "output/node", nodeTarget(platform, arch)), executable = platform === "win32" ? "node.exe" : "node";
  if (!nodeBundleReady(nodeSource, version, executable)) throw Error("The checksum-verified pinned Node bundle must be staged first.");
  const nodeStage = join(vscodeDir, ".build/node", "v" + version, platform + "-" + arch);
  mkdirSync(nodeStage, { recursive: true }); cpSync(join(nodeSource, executable), join(nodeStage, executable));
  const env = { ...process.env, MERMAIDE_SERVER_NODE_VERSION: version, NODE_OPTIONS: "--max-old-space-size=8192", VSCODE_QUALITY: "stable" };
  // Reuse the desktop's compiled extensions and the pinned current esbuild
  // server pipeline; the legacy REH TypeScript mangler is not used by desktop.
  run(process.execPath, ["--input-type=module", "-e", "import {runEsbuildBundle} from './build/lib/esbuild.ts'; await runEsbuildBundle('out-vscode-reh-min', true, true, 'server');"], { cwd: vscodeDir, env });
  run(npmCommand, ["run", "gulp", `vscode-reh-${platform}-${arch}-min-ci`], { cwd: vscodeDir, env });
  const root = join(workRoot, `vscode-reh-${platform}-${arch}`), appRoot = appRootOf(join(workRoot, `VSCode-${platform}-${arch}`), platform);
  const buildId = remoteBuildId(repoRoot), desktop = JSON.parse(readFileSync(join(appRoot, "product.json"), "utf8"));
  if (desktop.mermaideRemoteBuild !== buildId) throw Error("Rebuild the desktop before packaging its matching remote server.");
  const productPath = join(root, "product.json"), product = JSON.parse(readFileSync(productPath, "utf8"));
  product.mermaideRemoteBuild = buildId; writeFileSync(productPath, JSON.stringify(product, null, 2) + "\n");
  cpSync(join(appRoot, "core"), join(root, "core"), { recursive: true });
  cpSync(join(nodeSource, "LICENSE"), join(root, "Node.LICENSE"));
  cpSync(join(nodeSource, "SOURCE.json"), join(root, "Node.SOURCE.json"));
  // Preserve the server's original upstream notices, then append the exact built
  // components. There is no Electron runtime in this artifact.
  cpSync(join(buildDir, "..", "LICENSE"), join(root, "LICENSE"));
  cpSync(join(vscodeDir, "LICENSE.txt"), join(root, "LICENSE.CodeOSS.txt"));
  const upstream = readFileSync(join(vscodeDir, "ThirdPartyNotices.txt"), "utf8");
  writeFileSync(join(root, "ThirdPartyNotices.CodeOSS.txt"), upstream);
  let notices = upstream + "\n--- Node.js ---\n" + readFileSync(join(root, "Node.LICENSE"), "utf8");
  for (const component of ["core", "extensions/mermaide/dist", "extensions/mermaide-remote/dist"]) {
    if (!existsSync(join(root, component))) continue;
    assertNoticeArtifactReleasable(join(root, component));
    notices += "\n--- " + component + " ---\n" + readFileSync(join(root, component, "ThirdPartyNotices.txt"), "utf8");
  }
  writeFileSync(join(root, "ThirdPartyNotices.txt"), notices);
  verifyRemoteServer(root, commit, buildId);
  return root;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(buildRemoteServer());
