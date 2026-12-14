import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionId, TurnId } from "@mermaide/protocol";
import { afterEach, expect, it } from "vitest";
import { outputQueryTool } from "../src/output-query.ts";
import { ToolOutputStore } from "../src/output-store.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
it("registers a read-only session-bound query tool whose errors expose no archive paths", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-query-"))); roots.push(workspace);
  const store = new ToolOutputStore({ workspace, directory: join(workspace, "private-archive"), redact: (text) => text.replaceAll("SECRET", "[redacted]"), readAccess: () => ({ allowed: true }) });
  const tool = outputQueryTool(store);
  expect(tool).toMatchObject({ name: "output_query", effect: "read-only" });
  expect(tool.trustedOutput).not.toBe(true);
  const context = { sessionId: SessionId.parse(`ses_${"a".repeat(26)}`), turnId: TurnId.parse(`trn_${"a".repeat(26)}`), callId: "query", idempotencyKey: "query", signal: new AbortController().signal };
  const saved = await store.capture({ sessionId: context.sessionId, callId: "source", output: "SECRET\n" + "line\n".repeat(4000) });
  const result = await tool.run({ id: saved.outputId, operation: "head", lines: 1 }, context);
  expect(result.isError).not.toBe(true); expect(result.output).toContain("[redacted]"); expect(result.output).not.toContain("SECRET");
  const denied = await tool.run({ id: "../../outside", operation: "head" }, context);
  expect(denied.isError).toBe(true); expect(denied.output).not.toContain(workspace);
  const other = await tool.run({ id: saved.outputId, operation: "head" }, { ...context, sessionId: SessionId.parse(`ses_${"b".repeat(26)}`) });
  expect(other.isError).toBe(true); expect(other.output).not.toContain(workspace);
});
