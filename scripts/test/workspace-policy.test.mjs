import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directDependencies } from "../deps-policy.mjs";

test("dependency policy includes literal relay workspaces and excludes internal workspace pins", () => {
  const root = mkdtempSync(join(tmpdir(), "mermaide-workspace-policy-"));
  const save = (path, data) => { mkdirSync(join(root, path), { recursive: true }); writeFileSync(join(root, path, "package.json"), JSON.stringify(data)); };
  try {
    save(".", { private: true, workspaces: ["relay", "apps/*", "missing"], dependencies: { "@fixture/relay": "0.0.0" } });
    save("relay", { name: "@fixture/relay", dependencies: { fastify: "5.12.7" } });
    save("apps/phone", { name: "@fixture/phone", dependencies: { "@fixture/relay": "0.0.0", expo: "57.0.26" } });
    const dependencies = directDependencies(root);
    assert.deepEqual(dependencies.map(value => [value.name, value.spec, value.manifest]).sort(), [
      ["expo", "57.0.26", "apps/phone/package.json"],
      ["fastify", "5.12.7", "relay/package.json"],
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
