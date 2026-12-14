#!/usr/bin/env node
// Bundles each Core entry point into one ESM file with esbuild (design: Efficiency).
// Native modules stay external and are shipped next to the bundle in <core>/node_modules by the
// packaging step (build/scripts/bundle-core.mjs, `stageCore`): better-sqlite3, @napi-rs/keyring,
// and node-pty (loaded from its own folder, which holds its addon and spawn-helper). The JS of
// @parcel/watcher is bundled; it requires its per-platform addon package at run time, and the
// shell and search tools find ripgrep in @vscode/ripgrep's per-platform package the same way. The shell grammar for the
// permission policy (task 3.6) is WASM, the same file for every target: web-tree-sitter.wasm and
// tree-sitter-bash.wasm are copied next to the bundle, where policy/src/shell.ts looks first.
// On Linux it also compiles the sandbox's Landlock helper into dist/native/linux-<arch>/.

import { appendFileSync, copyFileSync, cpSync, readFileSync, rmSync } from "node:fs";
import { collectBundledNotices } from "./bundled-notices.mjs";
import { buildNativeArtifacts } from "../build/scripts/build-native.mjs";
import { sourceNoticeEntries, writeNoticeArtifact } from "../build/scripts/notice-artifacts.mjs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, transformSync } from "esbuild";
import { buildLandlockHelpers } from "./packages/sandbox/native/build.mjs";

buildNativeArtifacts();

const root = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "..", "package.json"), "utf8"));

/** Entry points: output name → source file. */
const entries = {
  mermaide: "packages/cli/src/main.ts",
  "plugin-host": "packages/cli/src/plugins/index.ts",
};

const result = await build({
  entryPoints: Object.fromEntries(Object.entries(entries).map(([name, file]) => [name, join(root, file)])),
  outdir: join(root, "dist"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: "linked",
  legalComments: "linked",
  metafile: true,
  external: ["better-sqlite3", "@napi-rs/keyring", "node-pty", "playwright-core"],
  define: { MERMAIDE_VERSION: JSON.stringify(version ?? "0.0.0-dev") },
  // Ink imports its own process binding, so an esbuild global define cannot disable this guard.
  // Remove only its optional debugger branches from production, without installing that peer.
  plugins: [{ name: "ink-production", setup(builder) {
    builder.onLoad({ filter: /[/\\]node_modules[/\\]ink[/\\]build[/\\](ink|reconciler)\.js$/ }, ({ path: file }) => {
      const source = readFileSync(file, "utf8"), guard = /process\.env\[[\x27\x22]DEV[\x27\x22]\]/g;
      const expected = file.endsWith("reconciler.js") ? 2 : 1;
      if ((source.match(guard) ?? []).length !== expected) throw new Error("Ink production debugger guards changed; review the pinned transform before building.");
      return { contents: transformSync(source.replace(guard, "false"), { loader: "js", format: "esm", target: "node24", minifySyntax: true, legalComments: "inline" }).code, loader: "js" };
    });
  } }],
  banner: {
    // Bundled CommonJS dependencies (pino, fastify) call require(); give ESM output one.
    js: "import { createRequire as __mermaideCreateRequire } from 'node:module'; const require = __mermaideCreateRequire(import.meta.url);",
  },
  logLevel: "warning",
});

for (const [file, output] of Object.entries(result.metafile.outputs)) {
  if (!file.endsWith(".mjs")) continue;
  const inputs = Object.entries(output.inputs).filter(([, info]) => info.bytesInOutput > 0).map(([source]) => source);
  appendFileSync(file + ".LEGAL.txt", collectBundledNotices({ root: join(root, ".."), inputs, overrides: JSON.parse(readFileSync(join(root, "licenses", "sources.json"), "utf8")) }));
}

const require = createRequire(import.meta.url);
/** The grammar files, from the packages the policy resolves them from in development. */
export const GRAMMAR_FILES = { "web-tree-sitter.wasm": "web-tree-sitter/web-tree-sitter.wasm", "tree-sitter-bash.wasm": "tree-sitter-bash/tree-sitter-bash.wasm" };
for (const [name, specifier] of Object.entries(GRAMMAR_FILES)) {
  const file = require.resolve(specifier, { paths: [join(root, "packages", "policy")] });
  copyFileSync(file, join(root, "dist", name));
  // Both are MIT: their license texts go with them.
  copyFileSync(join(dirname(file), "LICENSE"), join(root, "dist", `${name.replace(/\.wasm$/, "")}.LICENSE`));
}

// The config compiler (task 4.1) validates every config file against Mermaide's JSON Schemas.
// schemas/validate.mjs is bundled; it reads the schemas from schemas/v1 next to mermaide.mjs.
rmSync(join(root, "dist", "schemas"), { recursive: true, force: true });
cpSync(join(root, "..", "schemas", "v1"), join(root, "dist", "schemas", "v1"), { recursive: true });
// Agent prompts come from the prompt library (engine/src/prompt/library.ts reads prompts/ next to mermaide.mjs).
rmSync(join(root, "dist", "prompts"), { recursive: true, force: true });
cpSync(join(root, "..", "prompts"), join(root, "dist", "prompts"), { recursive: true });
// The sandbox's Landlock helper (task 3.8): a static C executable per Linux target, built on a
// Linux host (the host's architecture with cc, the other with a cross compiler when there is one;
// see packages/sandbox/native/build.mjs). bundle-core.mjs ships the target's one next to mermaide.mjs.
const helpers = buildLandlockHelpers({ distDir: join(root, "dist") });
for (const line of [...helpers.built.map((name) => `built ${name}`), ...helpers.skipped]) console.log(line);
for (const [file, info] of Object.entries(result.metafile.outputs)) {
  if (file.endsWith(".mjs")) console.log(`${file.replace(`${root}/`, "")}: ${(info.bytes / 1024).toFixed(0)} KiB`);
}

// Playwright locates protocol/runtime assets relative to its package. Keep its approved
// package intact, without installing browsers or resolving another workspace's version.
const browserRuntime = dirname(require.resolve("playwright-core/package.json", { paths: [join(root, "packages", "tools")] }));
const browserOutput = join(root, "dist", "node_modules", "playwright-core");
rmSync(browserOutput, { recursive: true, force: true });
cpSync(browserRuntime, browserOutput, { recursive: true });
const browserMetadata = JSON.parse(readFileSync(join(browserRuntime, "package.json"), "utf8"));
const browserNotices = { identity: `playwright-core@${browserMetadata.version}`, license: browserMetadata.license, documents: ["LICENSE", "NOTICE", "ThirdPartyNotices.txt"].map(name => ({ name, text: readFileSync(join(browserRuntime, name), "utf8") })) };

// Include all source-map inputs and the separately copied WASM packages, not only Ink/React.
const noticeInputs = [...Object.keys(result.metafile.inputs), ...Object.values(GRAMMAR_FILES).map((specifier) => require.resolve(specifier, { paths: [join(root, "packages", "policy")] }))];
writeNoticeArtifact({ directory: join(root, "dist"), entries: [...sourceNoticeEntries({ root: join(root, ".."), inputs: noticeInputs }), browserNotices] });
