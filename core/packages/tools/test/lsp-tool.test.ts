// The agent's `lsp` tool: the headless LSP client (against the lsp package's small real
// language server) until the IDE forwards Code-OSS diagnostics, then the IDE's.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DiagnosticsHub, LspService } from "@mermaide/lsp";
import { afterAll, describe, expect, it } from "vitest";
import { lspTool, Workspace } from "../src/index.ts";
import { cleanup, context as makeContext, tempDir } from "./support.ts";

const root = tempDir("mermaide-lsp-tool-");
const service = new LspService({ root, servers: [{ id: "fake", command: process.execPath, args: [fileURLToPath(new URL("../../lsp/test/fixtures/fake-server.mjs", import.meta.url))], extensions: [".fake"] }] });
afterAll(async () => {
  await service.close();
  cleanup();
});
const context = makeContext();

describe("the lsp tool", () => {
  it("uses the headless client until the IDE forwards diagnostics, then the IDE's", async () => {
    const hub = new DiagnosticsHub();
    const workspace = new Workspace(root);
    const tool = lspTool({ workspace, hub, lsp: service });
    writeFileSync(join(root, "d.fake"), "ERROR: bad thing\n");
    expect(tool.permissions?.({ path: "d.fake" })).toEqual([{ kind: "read", target: "d.fake", cwd: root }]);
    expect((await tool.run({ path: "d.fake" }, context)).output).toBe("d.fake (fake):\nd.fake:1:1 error [fake 42] bad thing");
    expect((await tool.run({}, context)).output).toContain("d.fake:1:1 error [fake 42] bad thing");

    hub.putFromIde({ files: [{ path: "d.fake", diagnostics: [{ severity: "warning", message: "from the editor", source: null, code: null, range: { startLine: 4, startCharacter: 0, endLine: 4, endCharacter: 2 } }] }], replace: false });
    expect((await tool.run({ path: "d.fake" }, context)).output).toBe("d.fake (from the editor):\nd.fake:5:1 warning from the editor");
    expect((await tool.run({ path: "a.fake" }, context)).output).toBe("a.fake: no problems in the editor.");
    expect((await tool.run({}, context)).output).toBe("Problems in the editor:\nd.fake:5:1 warning from the editor");
  });
});
