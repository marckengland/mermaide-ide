// The headless LSP client against a real (small) language server over stdio, and the service's
// server choice. The agent's `lsp` tool on top of it is tested in @mermaide/tools.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { fromLspDiagnostic, LspService, type LspServerConfig } from "../src/index.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-lsp-")));
const fake: LspServerConfig = { id: "fake", command: process.execPath, args: [fileURLToPath(new URL("./fixtures/fake-server.mjs", import.meta.url))], extensions: [".fake"] };
const service = new LspService({ root, servers: [fake, { id: "absent", command: "mermaide-no-such-language-server", args: [], extensions: [".nope"] }] });
afterAll(async () => {
  await service.close();
  rmSync(root, { recursive: true, force: true });
});

describe("the headless LSP client", () => {
  it("opens a file, waits for its diagnostics, and follows changes to it", async () => {
    const file = join(root, "a.fake");
    writeFileSync(file, "fine\n  ERROR: something broke\nfine\n");
    expect(await service.diagnose(file)).toEqual({
      kind: "ok",
      server: "fake",
      diagnostics: [{ severity: "error", message: "something broke", source: "fake", code: "42", range: { startLine: 1, startCharacter: 2, endLine: 1, endCharacter: 24 } }],
    });
    writeFileSync(file, "all fine now\n");
    expect(await service.diagnose(file)).toEqual({ kind: "ok", server: "fake", diagnostics: [] });
    expect([...(await service.known()).entries()]).toEqual([[file, []]]);
  });

  it("says which server is missing instead of failing", async () => {
    expect(await service.diagnose(join(root, "b.nope"))).toEqual({ kind: "no_server", message: "No language server for .nope is installed (mermaide-no-such-language-server isn't on PATH)." });
    expect(await service.diagnose(join(root, "c.txt"))).toEqual({ kind: "no_server", message: "No language server is configured for .txt." });
  });

  it("maps LSP severities, and a missing one as an error", () => {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    expect([1, 2, 3, 4, undefined].map((severity) => fromLspDiagnostic({ range, message: "m", ...(severity === undefined ? {} : { severity }) }).severity)).toEqual(["error", "warning", "information", "hint", "error"]);
  });
});
