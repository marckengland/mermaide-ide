import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { LspService } from "../src/index.ts";

it("diagnoses staged text without changing disk or leaving rejected text open", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lsp-staged-"))), file = join(root, "a.fake");
  writeFileSync(file, "valid\n");
  const service = new LspService({ root, servers: [{ id: "fake", command: process.execPath, args: [fileURLToPath(new URL("./fixtures/versioned-server.mjs", import.meta.url))], extensions: [".fake"] }] });
  try {
    expect(await service.diagnose(file)).toMatchObject({ kind: "ok", diagnostics: [] });
    expect(await service.diagnoseText(file, "ERROR: staged invalid\n")).toMatchObject({ kind: "ok", diagnostics: [{ message: "staged invalid" }] });
    expect(readFileSync(file, "utf8")).toBe("valid\n");
    expect([...(await service.known()).values()]).toEqual([[]]);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
