// Supplement upstream's static notice with original terms from the patched npm payloads.
// SPDX-License-Identifier: Apache-2.0
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { collectBundledNoticeEntries, renderBundledNotices } from "../../core/bundled-notices.mjs";
import { vscodeDir } from "./lib.mjs";

const root = process.argv[2] ? resolve(process.argv[2]) : vscodeDir;
const file = join(root, "ThirdPartyNotices.txt");
const marker = "\n\n--- Mermaide patched Code-OSS dependency notices ---\n";
const original = readFileSync(file, "utf8");
if (!original.trim()) throw new Error("Original Code-OSS notices are missing.");
const patched = ["shell-quote", "ip-address", "undici", "@anthropic-ai/sdk", "adm-zip", "axios", "follow-redirects", "katex", "tar", "uuid", "ws", "chrome-remote-interface/node_modules/ws", "zod"];
const inputs = [
  ...patched.map(name => "node_modules/" + name + "/package.json"),
  "extensions/npm/node_modules/brace-expansion/package.json",
  "extensions/npm/node_modules/js-yaml/package.json",
];
const entries = collectBundledNoticeEntries({ root, inputs });
const boundary = original.indexOf(marker), upstream = boundary < 0 ? original : original.slice(0, boundary);
writeFileSync(file, upstream + marker + renderBundledNotices(entries));
