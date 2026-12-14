import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { afterEach, expect, it } from "vitest";
import { RoleConfig } from "@mermaide/protocol";
import { startCore, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("keeps editable user chains separate from effective workspace overrides", async () => {
  const core = await startCore(cleanups, { replies: [], files: { ".mermaide/models.yaml": "version: 1\nroles:\n  default: [fake/thinker]\n" } });
  const fetched = await core.bridge.call("getRoles", {}); if (!fetched.ok) throw new Error(fetched.error.message);
  const config = RoleConfig.parse(fetched.value);
  expect(config.roles.default).toEqual(["fake/model-1"]);
  expect(config.effective?.default).toEqual(["fake/thinker"]);
  expect(config.sources?.default).toBe("workspace");
  expect(config.resolved.default).toBe("fake/thinker");
  const saved = await core.bridge.call("putRoles", { body: { roles: config.roles } }); if (!saved.ok) throw new Error(saved.error.message);
  expect(parse(readFileSync(join(dirname(core.workspace), "models.yaml"), "utf8")).roles.default).toEqual(["fake/model-1"]);
  expect(RoleConfig.parse(saved.value).effective?.default).toEqual(["fake/thinker"]);
});
