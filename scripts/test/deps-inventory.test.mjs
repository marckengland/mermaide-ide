import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInventory, renderInventory } from "../deps-inventory.mjs";

const deps = [
  { name: "zod", spec: "4.4.3", manifest: "core/packages/protocol/package.json", kind: "dependencies" },
  { name: "@mermaide/protocol", spec: "workspace:*", manifest: "core/packages/server/package.json", kind: "dependencies" },
  { name: "fastify", spec: "5.12.5", manifest: "core/packages/server/package.json", kind: "dependencies" },
];
const lock = { packages: { "node_modules/zod": { license: "MIT" }, "node_modules/fastify": { license: "MIT" } } };

test("new versions get today's adoption date, known ones keep theirs", () => {
  const adopted = { "zod@4.4.3": "2026-09-01" };
  const rows = buildInventory(deps, lock, adopted, "2026-09-26");
  assert.deepEqual(rows.map((r) => [r.name, r.adopted]), [["fastify", "2026-09-26"], ["zod", "2026-09-01"]]);
  assert.equal(adopted["fastify@5.12.5"], "2026-09-26");
});

test("workspace references are left out, and licenses come from the lockfile", () => {
  const rows = buildInventory(deps, lock, {}, "2026-09-26");
  assert.equal(rows.some((r) => r.name === "@mermaide/protocol"), false);
  assert.deepEqual(rows.map((r) => r.license), ["MIT", "MIT"]);
});

test("rendering is stable and says so when there's nothing yet", () => {
  const md = renderInventory(buildInventory(deps, lock, { "zod@4.4.3": "2026-09-01", "fastify@5.12.5": "2026-09-02" }, "2026-09-26"));
  assert.match(md, /\| `fastify` \| 5\.12\.5 \| MIT \| dependencies \| `core\/packages\/server\/package\.json` \| 2026-09-02 \|/);
  assert.match(renderInventory([]), /There are no third-party dependencies yet\./);
});
