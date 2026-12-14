import { afterEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommand } from "../../src/args.ts";
import { configureSurfaces } from "../../src/surfaces/command.ts";
import { SurfaceStore } from "../../src/surfaces/store.ts";
const roots: string[] = []; afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });
it("parses private setup without accepting secrets on the command line", () => {
  expect(parseCommand(["surfaces", "configure", "--workspace", "/fixture"])).toMatchObject({ ok: true, command: { kind: "surfaces", args: { action: "configure", workspace: "/fixture" } } });
  expect(parseCommand(["surfaces", "disable", "telegram"])).toMatchObject({ ok: true, command: { kind: "surfaces", args: { action: "disable", provider: "telegram" } } });
  expect(parseCommand(["surfaces", "configure", "--token", "secret"])).toMatchObject({ ok: false });
  expect(parseCommand(["surfaces", "secret", "messaging:telegram"])).toMatchObject({ ok: true, command: { kind: "surfaces", args: { action: "secret", secretRef: "messaging:telegram" } } });
});
it("requires explicit disclosure consent, preserves other providers and disables only the requested one", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "surfaces-command-"))); roots.push(root); const store = new SurfaceStore(root, "b".repeat(32));
  const setup = JSON.stringify({ kind: "telegram", users: ["123"], tokenRef: "messaging:bot", disclose: true });
  expect(configureSurfaces(store, { action: "status" })).toEqual({ configured: [] });
  expect(configureSurfaces(store, { action: "configure" }, setup)).toMatchObject({ configured: [{ kind: "telegram", users: ["123"] }] });
  expect(() => configureSurfaces(store, { action: "configure" }, setup.replace('"disclose":true', '"disclose":false'))).toThrow();
  expect(configureSurfaces(store, { action: "disable", provider: "telegram" })).toEqual({ configured: [] });
});
