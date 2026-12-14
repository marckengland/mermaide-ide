import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reviewerEligibility } from "../src/index.ts";
import { fixture } from "./support.ts";

describe("reviewer execution control files", () => {
  it.each(["uv.lock", "poetry.lock", "composer.lock", "Jenkinsfile", "azure-pipelines.yml", "CMakeLists.txt", ".envrc", ".gitlab-ci.yml", ".eslintrc.js", ".babelrc"])("retains manual permission for %s", async (target) => {
    const f = await fixture({ workspace: { version: 1, reviewer: { enabled: true, kinds: ["read", "write"] }, defaults: { read: "ask", write: "ask" } } });
    writeFileSync(path.join(f.workspace, target), "configuration");
    expect(reviewerEligibility(f.engine, { name: "write", effect: "idempotent", args: { path: target, content: "new" }, actions: [{ kind: "read", target }, { kind: "write", target }] }).eligible).toBe(false);
  });
});
