import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const patched = ["shell-quote", "ip-address", "undici", "@anthropic-ai/sdk", "adm-zip", "axios", "follow-redirects", "katex", "tar", "uuid", "ws", "chrome-remote-interface/node_modules/ws", "zod"];
const npmExtension = ["brace-expansion", "js-yaml"];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "codeoss-patched-notices-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "ThirdPartyNotices.txt"), "Untouched upstream original\n");
  const packages = [
    ...patched.map(name => [name, join(root, "node_modules", name)]),
    ...npmExtension.map(name => [name, join(root, "extensions", "npm", "node_modules", name)]),
  ];
  for (const [name, folder] of packages) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0", license: "MIT" }));
    writeFileSync(join(folder, "LICENSE"), "Original fixture terms: " + name + "\n");
  }
  const run = () => spawnSync(process.execPath, ["build/scripts/security-notices.mjs", root], { encoding: "utf8" });
  return { root, run, notices: () => readFileSync(join(root, "ThirdPartyNotices.txt"), "utf8") };
}

test("the Code-OSS build preserves upstream terms and adds original patched-package licenses without duplicates", t => {
  const f = fixture(t), first = f.run();
  assert.equal(first.status, 0, first.stderr);
  const text = f.notices(); assert.ok(text.startsWith("Untouched upstream original\n"));
  for (const name of [...patched, ...npmExtension]) assert.ok(text.includes("Original fixture terms: " + name + "\n"), name);
  const second = f.run(); assert.equal(second.status, 0, second.stderr); assert.equal(f.notices(), text);
});
test("a missing patched-package license fails before overwriting the Code-OSS notice", t => {
  const f = fixture(t), prepared = f.run(); assert.equal(prepared.status, 0, prepared.stderr);
  const before = f.notices(); rmSync(join(f.root, "node_modules/undici/LICENSE"));
  const rejected = f.run(); assert.notEqual(rejected.status, 0); assert.match(rejected.stderr, /Bundled license missing/); assert.equal(f.notices(), before);
});
