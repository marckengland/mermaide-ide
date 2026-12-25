import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Exclusion } from "../src/index.ts";

it("hard-excludes private runtime paths and their aliases despite user ignore negation", () => {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "runtime-deny-workspace-")));
  const privateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "runtime-deny-private-")));
  try {
    writeFileSync(join(privateRoot, "credential.sock"), "synthetic private endpoint");
    writeFileSync(join(workspace, ".mermaideignore"), "!**\n");
    symlinkSync(privateRoot, join(workspace, "alias"));
    const denied = new Exclusion({ workspace, protectedPaths: [privateRoot] });
    expect(denied.excluded(join(privateRoot, "credential.sock"))).toMatchObject({ excluded: true });
    expect(denied.excluded(join(workspace, "alias", "credential.sock"))).toMatchObject({ excluded: true });
    expect(denied.excludedPaths()).toContain(privateRoot);
    expect(denied.admissionIdentity().identity).not.toBe(new Exclusion({ workspace }).admissionIdentity().identity);
  } finally { rmSync(workspace, { recursive: true, force: true }); rmSync(privateRoot, { recursive: true, force: true }); }
});
