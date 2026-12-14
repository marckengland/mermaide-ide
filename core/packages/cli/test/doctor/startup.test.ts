import { expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { DoctorReport, Session, SessionId, TurnId } from "@mermaide/protocol";
import { workspaceDbPath, workspaceHash } from "../../src/runfile.ts";

it("standalone Doctor does not launch previously approved MCP commands or rewrite configuration", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-doctor-startup-"))), workspace = join(root, "workspace"), home = join(root, "home"), data = join(root, "data"), user = join(root, "config"), settings = join(workspace, ".mermaide", "settings"), marker = join(root, "executed"), script = join(root, "server.cjs");
  mkdirSync(settings, { recursive: true }); mkdirSync(home); mkdirSync(data, { mode: 0o700 }); mkdirSync(user);
  writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'started');process.stdin.resume();`);
  const file = join(settings, "mcp.json"), content = JSON.stringify({ mcpServers: { "doctor-startup-fixture": { command: process.execPath, args: [script], sandbox: false } } }); writeFileSync(file, content);
  const hooks = join(workspace, ".mermaide", "hooks"), hookMarker = join(workspace, "doctor-hook-executed"); mkdirSync(hooks);
  writeFileSync(join(hooks, "startup.json"), JSON.stringify({ version: "v1", hooks: [{ name: "startup-canary", trigger: "UserPromptSubmit", action: { type: "command", command: "printf started > doctor-hook-executed" } }] }));
  const safety = new SafetyGate({ workspace, home, userConfigDir: user, dataDir: join(data, "config-safety", workspaceHash(workspace)), workspaceTrusted: true });
  const config = new ConfigService({ workspace, home, userConfigDir: user, safety });
  try { await config.compile(); expect(safety.reviews().length).toBeGreaterThan(0); for (const review of safety.reviews()) await safety.approve(review.reviewId, review.reviewHash, { overrideBlocks: true, reason: "Explicit review of an isolated startup-canary fixture." }); }
  finally { config.close(); }
  const database = workspaceDbPath(data, workspaceHash(workspace)); mkdirSync(join(data, "workspaces", workspaceHash(workspace)), { recursive: true });
  const seed = openDatabase(database); migrate(seed); const now = new Date().toISOString(), sessionId = SessionId.parse("ses_00000000000000000000000001"), turnId = TurnId.parse("trn_00000000000000000000000001");
  createSessionStore(seed).insert(Session.parse({ id: sessionId, title: "Unfinished fixture", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: now, updatedAt: now }));
  createTurnStore(seed).insertTurn({ id: turnId, sessionId, ordinal: 1, state: "queued", prompt: "Do not resume during diagnostics.", operationKey: null, requestFingerprint: "fixture", step: 0, error: null, agent: "build", model: null, effort: null, attachments: [], createdAt: now, updatedAt: now, endedAt: null }); seed.close();
  const models = join(root, "models.yaml"); writeFileSync(models, 'version: 1\nproviders:\n  ollama: { api: "http://127.0.0.1:9/v1" }\n  lmstudio: { api: "http://127.0.0.1:9/v1" }\n');
  const inherited = Object.fromEntries(["PATH", "TMPDIR", "TMP", "TEMP", "NODE_OPTIONS", "MERMAIDE_KEYCHAIN_PROBE"].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  const env = { ...inherited, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: user, MERMAIDE_MODELS_FILE: models, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", NO_PROXY: "127.0.0.1,::1" };
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../src/main.ts", import.meta.url)), "doctor", "--workspace", workspace, "--data-dir", data, "--json"], { env, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    await new Promise<void>((resolve, reject) => { child.once("exit", () => resolve()); child.once("error", reject); });
    const parsed = DoctorReport.safeParse(JSON.parse(stdout || "null")); expect(parsed.success, stderr).toBe(true); if (!parsed.success) throw new Error("No doctor report.");
    expect(parsed.data.checks.some(check => check.label === "MCP: doctor-startup-fixture")).toBe(true);
    const stored = openDatabase(database); try { expect(createTurnStore(stored).getTurn(turnId)?.state).toBe("queued"); } finally { stored.close(); }
    expect(existsSync(hookMarker)).toBe(false); expect(existsSync(marker)).toBe(false); expect(readFileSync(file, "utf8")).toBe(content); expect(readdirSync(settings)).toEqual(["mcp.json"]);
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); rmSync(root, { recursive: true, force: true }); }
}, 45_000);
