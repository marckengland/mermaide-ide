import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderFactory } from "@mermaide/providers";
import { main } from "../run.ts";

it("makes no credential read, provider call or report directory without explicit live opt-in", async () => {
 const directory = mkdtempSync(path.join(tmpdir(), "mermaide-chat-opt-in-"));
 const key = vi.spyOn(Keychain.prototype, "get").mockRejectedValue(new Error("Unexpected credential access"));
 const client = vi.spyOn(ProviderFactory.prototype, "client").mockRejectedValue(new Error("Unexpected provider access"));
 vi.spyOn(console, "error").mockImplementation(() => {});
 try {
  const out = path.join(directory, "must-not-exist");
  expect(await main(["--out", out], {})).toBe(2);
  expect(key).not.toHaveBeenCalled(); expect(client).not.toHaveBeenCalled(); expect(existsSync(out)).toBe(false);
 } finally { rmSync(directory, { recursive: true, force: true }); }
});
it("refuses non-OpenAI models before credentials and treats missing credentials as not verified", async () => {
 const key = vi.spyOn(Keychain.prototype, "get").mockResolvedValue({ ok: true, value: undefined });
 const client = vi.spyOn(ProviderFactory.prototype, "client").mockRejectedValue(new Error("Unexpected provider access"));
 vi.spyOn(console, "error").mockImplementation(() => {});
 await expect(main(["--live", "--model", "deepseek/deepseek-flash"], {})).rejects.toThrow("Choose one or two OpenAI models");
 expect(key).not.toHaveBeenCalled();
 expect(await main(["--live"], {})).toBe(2);
 expect(key).toHaveBeenCalledWith("provider:openai"); expect(client).not.toHaveBeenCalled();
});
