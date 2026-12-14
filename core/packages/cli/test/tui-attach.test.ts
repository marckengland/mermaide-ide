import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { loadPty, type Pty } from "@mermaide/tools";
import { connectCore } from "../src/connect.ts";

it.skipIf(process.platform === "win32")("attaches the selected session and leaves its parent Core alive after terminal detach or SIGTERM", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-tui-attach-"))), workspace = path.join(root, "workspace"), home = path.join(root, "home"), dataDir = path.join(root, "private"); mkdirSync(workspace); mkdirSync(home);
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url)), env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: path.join(home, ".mermaide"), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_SANDBOX: "off", TERM: "xterm-256color", CI: "false", NODE_NO_WARNINGS: "1" }; delete env.MERMAIDE_CORE_TOKEN;
  const core = await connectCore({ workspace, dataDir, startIfMissing: true, launch: { executable: process.execPath, args: [main], env } });
  const terminals: { pty: Pty; exited: boolean }[] = [];
  async function until(check: () => boolean, label: string) { const end = Date.now() + 4000; while (Date.now() < end) { if (check()) return; await pause(20); } throw new Error("Timed out waiting for " + label); }
  try {
    const session = await core.client.call("createSession", { body: { title: "Shared terminal session" } }); if (!session.ok) throw new Error("Session creation failed.");
    for (const ending of ["detach", "SIGTERM"] as const) {
      const pty = loadPty().spawn(process.execPath, [main, "attach", "--session", session.value.id, "--workspace", workspace, "--data-dir", dataDir], { name: "xterm-256color", cols: 100, rows: 26, cwd: workspace, env });
      const terminal = { pty, exited: false }; terminals.push(terminal); let output = ""; pty.onData((chunk) => output += chunk); pty.onExit(() => { terminal.exited = true; });
      await until(() => stripVTControlCharacters(output).includes("Mermaide · " + session.value.id), "selected session banner");
      if (ending === "detach") pty.write("\u0004"); else pty.kill("SIGTERM");
      await until(() => terminal.exited, ending + " exit"); expect((await core.client.call("health", {})).ok).toBe(true);
      const sessions = await core.client.call("listSessions", {}); expect(sessions).toMatchObject({ ok: true, value: { sessions: [{ id: session.value.id }] } });
    }
  } finally {
    for (const terminal of terminals) if (!terminal.exited) { terminal.pty.kill("SIGKILL"); await until(() => terminal.exited, "forced test cleanup"); }
    await core.close(); rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
