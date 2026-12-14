#!/usr/bin/env node
// Bundle the built-in extension into dist/extension.js with esbuild (task 1.8), and build its
// webviews with Vite into dist/webview/<entry>.js and .css (task 2.7). The protocol package
// (zod schemas and the typed client) is bundled in; `vscode` is provided by the host.
// SPDX-License-Identifier: Apache-2.0
import { rmSync, cpSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { build as viteBuild } from "vite";
import { sourceNoticeEntries, writeNoticeArtifact } from "../../build/scripts/notice-artifacts.mjs";
import { WEBVIEW_ENTRIES, webviewConfig } from "./webview/vite.config.mts";

const root = dirname(fileURLToPath(import.meta.url));
const result = await build({
  entryPoints: [join(root, "src", "extension.ts")],
  outfile: join(root, "dist", "extension.js"),
  bundle: true,
  metafile: true,
  platform: "node",
  // Electron 42's Node.
  target: "node24",
  format: "cjs",
  external: ["vscode"],
  sourcemap: "linked",
  legalComments: "linked",
  logLevel: "warning",
});
console.log("extensions/mermaide/dist/extension.js");

rmSync(join(root, "dist", "webview"), { recursive: true, force: true });
const remoteResult = await build({
  entryPoints: [join(root, "src", "remote", "ui-extension.ts")],
  outfile: join(root, "remote", "dist", "extension.js"),
  bundle: true, metafile: true, platform: "node", target: "node24", format: "cjs",
  external: ["vscode"], sourcemap: "linked", legalComments: "linked", logLevel: "warning",
});
cpSync(join(root, "l10n"), join(root, "remote", "l10n"), { recursive: true });
writeNoticeArtifact({ directory: join(root, "remote", "dist"), excludeSourceMaps: true, entries: sourceNoticeEntries({ root: join(root, "..", ".."), inputs: Object.keys(remoteResult.metafile.inputs) }) });
const noticeInputs = new Set(Object.keys(result.metafile.inputs));
for (const entry of WEBVIEW_ENTRIES) {
  const config = webviewConfig(entry);
  config.plugins.push({ name: "mermaide-notice-inputs", generateBundle(_options, bundle) {
    for (const chunk of Object.values(bundle)) if (chunk.type === "chunk") for (const id of Object.keys(chunk.modules)) {
      if (!id.startsWith("\0") && id.includes("/node_modules/")) noticeInputs.add(id.split("?")[0]);
    }
  } });
  await viteBuild(config);
  console.log(`extensions/mermaide/dist/webview/${entry}.js`);
}

writeNoticeArtifact({ directory: join(root, "dist"), excludeSourceMaps: true, entries: sourceNoticeEntries({ root: join(root, "..", ".."), inputs: [...noticeInputs] }) });
