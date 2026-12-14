import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectBundledNotices } from "../../core/bundled-notices.mjs";

test("collects actual bundled package license and notice files once in stable order", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bundled-notices-"));
  try {
    for (const name of ["second", "first"]) { const dir = path.join(root, "node_modules", name); mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0" })); writeFileSync(path.join(dir, "LICENSE"), "Copyright synthetic " + name + "\nPermission is hereby granted.\n"); writeFileSync(path.join(dir, "NOTICE"), "Synthetic notice " + name + "\n"); }
    const inputs = ["node_modules/second/index.js", "src/project.js", "node_modules/first/one.js", "node_modules/first/two.js"];
    const a = collectBundledNotices({ root, inputs }), b = collectBundledNotices({ root, inputs: [...inputs].reverse() });
    assert.equal(a, b); assert.equal(a.split("Copyright synthetic first").length - 1, 1); assert.ok(a.includes("Synthetic notice second")); assert.ok(a.indexOf("first@1.0.0") < a.indexOf("second@1.0.0"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("fails closed when a bundled license is absent or resource limits are exceeded", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bundled-notices-limits-"));
  try {
    const directory = path.join(root, "node_modules", "missing"); mkdirSync(directory, { recursive: true }); writeFileSync(path.join(directory, "package.json"), '{"name":"missing","version":"1.0.0"}');
    assert.throws(() => collectBundledNotices({ root, inputs: ["node_modules/missing/file.js"] }), /license.*missing|no.*license/i);
    writeFileSync(path.join(directory, "LICENSE"), "x".repeat(1_048_577)); assert.throws(() => collectBundledNotices({ root, inputs: ["node_modules/missing/file.js"] }), /limit|large/i);
    assert.throws(() => collectBundledNotices({ root, inputs: Array.from({ length: 25_001 }, (_, index) => "src/" + index + ".js") }), /limit/i);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
