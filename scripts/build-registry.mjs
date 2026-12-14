#!/usr/bin/env node
import { build } from "esbuild";
import { cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectBundledNotices } from "../core/bundled-notices.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--output") throw Error("Use node scripts/build-registry.mjs --output <new-directory>.");
const output = resolve(args[1]);
if (output === root || root.startsWith(output + "/") || output.startsWith(root + "/") && !output.startsWith(join(root, "build/output/") )) throw Error("Registry kit output must be external or under build/output.");
mkdirSync(output, { mode: 0o700 }); const owned = lstatSync(output);
try {
  const result = await build({ absWorkingDir: root, entryPoints: ["registry/service/entry.ts"], bundle: true, write: false, metafile: true, platform: "node", target: "node24", format: "esm", legalComments: "inline", banner: { js: "import { createRequire as __registryRequire } from 'node:module'; const require = __registryRequire(import.meta.url);" } });
  writeFileSync(join(output, "registry-tool.mjs"), result.outputFiles[0].contents, { flag: "wx" });
  writeFileSync(join(output, "registry-tool.mjs.LEGAL.txt"), collectBundledNotices({ root, inputs: Object.keys(result.metafile.inputs), overrides: JSON.parse(readFileSync(join(root, "core/licenses/sources.json"), "utf8")) }), { flag: "wx" });
  cpSync(join(root, "schemas/v1"), join(output, "schemas/v1"), { recursive: true, errorOnExist: true, force: false });
  const copy = (source, destination) => { for (const name of readdirSync(source)) { const input = join(source, name), target = join(destination, name), info = lstatSync(input); if (info.isSymbolicLink()) throw Error("Registry kit inputs cannot be symlinks."); if (info.isDirectory()) { mkdirSync(target); copy(input, target); } else if (info.isFile()) writeFileSync(target, readFileSync(input), { flag: "wx" }); else throw Error("Unsupported registry kit file."); } };
  copy(join(root, "registry/git-index"), output);
  writeFileSync(join(output, "LICENSE"), readFileSync(join(root, "LICENSE")), { flag: "wx" });
  console.log("Registry repository kit built at " + output);
} catch (error) { const current = lstatSync(output); if (!current.isSymbolicLink() && current.ino === owned.ino && current.dev === owned.dev) rmSync(output, { recursive: true }); throw error; }
