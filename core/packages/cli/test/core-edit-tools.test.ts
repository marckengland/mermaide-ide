import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import pino from "pino";
import { PolicyEngine, Redactor, localGitInfo } from "@mermaide/policy";
import { Keychain } from "@mermaide/keychain";
import type { Sandbox } from "@mermaide/sandbox";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { coreTools } from "../src/core-tools.ts";

it("wires shared read proofs, atomic edits, syntax checks and process tools into Core", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "core-edit-tools-")));
  const permissions = await PolicyEngine.create({ workspace: root, userConfigDir: join(root, "user"), layers: [], git: localGitInfo({ git: "git" }) });
  const sandbox = { isHostArtifact: () => false } as unknown as Sandbox;
  const tools = coreTools({ workspace: root, permissions, sandbox, redactor: new Redactor(), keychain: new Keychain({ backend: memoryBackend() }), logger: pino({ enabled: false }), env: {} });
  const context = { sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", callId: "call", idempotencyKey: "call", agent: "build", model: null, signal: new AbortController().signal } as never;
  const run = (name: string, args: unknown) => tools.tools.find((tool) => tool.name === name)!.run(args, context);
  try {
    expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["edit", "apply_patch", "process_start", "process_stop", "process_list", "process_output"]));
    writeFileSync(join(root, "a.txt"), "before\n"); await run("read", { path: "a.txt" });
    writeFileSync(join(root, "a.txt"), "external\n");
    const stale = await run("edit", { path: "a.txt", oldText: "before", newText: "changed" });
    expect(stale).toMatchObject({ isError: true, output: expect.stringContaining("external") }); expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("external\n");
    writeFileSync(join(root, "a.json"), "{\"value\":1}\n"); await run("read", { path: "a.json" });
    expect(await run("edit", { path: "a.json", oldText: "1", newText: "invalid" })).toMatchObject({ isError: true });
    expect(readFileSync(join(root, "a.json"), "utf8")).toBe("{\"value\":1}\n");
  } finally { await tools.close(); rmSync(root, { recursive: true, force: true }); }
});
