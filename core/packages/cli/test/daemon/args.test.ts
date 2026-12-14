import { expect, it } from "vitest";
import { parseCommand, USAGE } from "../../src/args.ts";
it("parses explicit daemon lifecycle operations and keeps tokens out of arguments", () => {
 for (const action of ["install", "start", "stop", "status", "uninstall", "run"]) expect(parseCommand(["daemon", action, "--workspace", "/repo", "--data-dir", "/data", "--json"])).toMatchObject({ ok: true, command: { kind: "daemon", args: { action, workspace: "/repo", dataDir: "/data", json: true } } });
 for (const args of [["daemon"], ["daemon", "unknown"], ["daemon", "start", "--token", "secret"], ["daemon", "start", "extra"]]) expect(parseCommand(args).ok).toBe(false);
 expect(USAGE).toContain("daemon install|start|stop|status|uninstall");
});
