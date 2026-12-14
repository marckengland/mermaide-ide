import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { Egress } from "@mermaide/egress";
import { CatalogService } from "../src/service.ts";

it("recomputes role settings from the currently admitted workspace source without replacing provider metadata", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "workspace-roles-"))), userPath = path.join(root, "models.yaml");
  writeFileSync(userPath, "version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: 'https://trusted.example/v1' }\nmodels:\n  fake/base: {}\n  fake/ui: {}\nroles:\n  default: [fake/base]\n  frontend: [fake/ui]\nrouting:\n  maxFilesBeforeEscalate: 8\n");
  let workspace: unknown = { roles: { frontend: ["fake/base"] }, routing: { escalateAfterFailures: 3 }, providers: { fake: { api: "https://workspace.example/v1" } } };
  const egress = new Egress({ auditLog: path.join(root, "audit.jsonl") });
  const service = new CatalogService({ bundledPath: undefined, userPath, feed: { url: "https://catalog.example/feed.json", trustedKeys: [], cacheDir: path.join(root, "cache") }, egress, workspaceSettings: () => workspace });
  try {
    expect(service.roles()).toEqual({ default: ["fake/base"], frontend: ["fake/base"] });
    expect(service.roleSettings().routing).toMatchObject({ escalateAfterFailures: 3, maxFilesBeforeEscalate: 8 });
    expect(service.catalog.provider("fake")?.api).toBe("https://trusted.example/v1");
    workspace = undefined;
    expect(service.roles().frontend).toEqual(["fake/ui"]);
    expect(service.roleSettings().routing.escalateAfterFailures).toBe(2);
  } finally { service.stop(); await egress.close(); rmSync(root, { recursive: true, force: true }); }
});
