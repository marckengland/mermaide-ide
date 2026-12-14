import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionId } from "@mermaide/protocol";
import { SessionWriteAllowances } from "../src/setup/allowances.ts";
it("covers the guarded read of the same setup draft without allowing general reads", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "setup-edit-"))), file = join(root, "AGENTS.md"), other = join(root, "other.md"), sessionId = SessionId.parse("ses_00000000000000000000000001");
  try {
    const allowance = new SessionWriteAllowances(); allowance.grant({ sessionId, agent: "project-setup", files: [file] });
    const covers = (actions: Parameters<typeof allowance.covers>[0]["actions"]) => allowance.covers({ sessionId, agent: "project-setup", actions });
    expect(covers([{ kind: "read", target: file }, { kind: "write", target: file }])).toBe(true);
    expect(covers([{ kind: "read", target: file }])).toBe(false);
    expect(covers([{ kind: "read", target: other }, { kind: "write", target: file }])).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
