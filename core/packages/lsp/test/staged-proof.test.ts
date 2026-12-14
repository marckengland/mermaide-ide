import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { LspService } from "../src/index.ts";

async function withServer(run: (service: LspService, file: string) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lsp-proof-"))), file = join(root, "a.fake"); writeFileSync(file, "valid\n");
  const service = new LspService({ root, servers: [{ id: "fake", command: process.execPath, args: [fileURLToPath(new URL("./fixtures/versioned-server.mjs", import.meta.url))], extensions: [".fake"] }] });
  try { await service.diagnose(file); await run(service, file); expect(readFileSync(file, "utf8")).toBe("valid\n"); }
  finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
}
it("requires the staged document version rather than an earlier clean publish", async () => {
  await withServer(async (service, file) => {
    expect(await service.diagnoseText(file, "STALE_THEN_ERROR ERROR: staged syntax\n", { timeoutMs: 200 })).toMatchObject({ kind: "ok", diagnostics: [{ message: "staged syntax" }] });
    expect([...(await service.known()).values()]).toEqual([[]]);
  });
});
it("rejects timed-out staged checks and restores the prior diagnostic state", async () => {
  await withServer(async (service, file) => {
    await expect(service.diagnoseText(file, "TIMEOUT invalid syntax\n", { timeoutMs: 20 })).rejects.toThrow(/timed out|timeout/i);
    expect([...(await service.known()).values()]).toEqual([[]]);
    expect(await service.diagnoseText(file, "ERROR: next check\n", { timeoutMs: 200 })).toMatchObject({ kind: "ok", diagnostics: [{ message: "next check" }] });
  });
});
it("refuses unversioned staged proof while preserving normal diagnostic compatibility", async () => {
  await withServer(async (service, file) => {
    await expect(service.diagnoseText(file, "UNVERSIONED ERROR: unproven\n", { timeoutMs: 100 })).rejects.toThrow(/version/i);
    writeFileSync(file, "UNVERSIONED ERROR: ordinary\n");
    expect(await service.diagnose(file, { timeoutMs: 200 })).toMatchObject({ kind: "ok", diagnostics: [{ message: "ordinary" }] }); writeFileSync(file, "valid\n");
  });
});
it("serializes normal and staged calls through restoration for the same URI", async () => {
  await withServer(async (service, file) => {
    const results = await Promise.all([service.diagnoseText(file, "DELAY ERROR: first\n", { timeoutMs: 200 }), service.diagnoseText(file, "ERROR: second\n", { timeoutMs: 200 }), service.diagnose(file, { timeoutMs: 200 })]);
    expect(results).toMatchObject([{ kind: "ok", diagnostics: [{ message: "first" }] }, { kind: "ok", diagnostics: [{ message: "second" }] }, { kind: "ok", diagnostics: [] }]);
    expect([...(await service.known()).values()]).toEqual([[]]);
  });
});
