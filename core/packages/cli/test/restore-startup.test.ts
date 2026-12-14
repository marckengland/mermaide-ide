import { afterEach, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { exportData } from "../../storage/src/lifecycle/archive.ts";
import { Handshake } from "@mermaide/protocol";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("recovers an interrupted import before opening the actual Core databases", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-restore-startup-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const source = { dataDir: join(root, "source", "data"), configDir: join(root, "source") };
  const target = { dataDir: join(root, "target", "data"), configDir: join(root, "target") };
  for (const [label, roots] of [["source", source], ["target", target]] as const) {
    mkdirSync(join(roots.dataDir, "memory"), { recursive: true });
    writeFileSync(join(roots.dataDir, "memory", "notes.json"), JSON.stringify({ version: 1, note: label }));
  }
  const archive = join(root, "backup.mermaide-backup"), receipt = await exportData(source, archive);
  const worker = fileURLToPath(new URL("../../storage/test/support/restore-worker.mjs", import.meta.url));
  const crashed = spawnSync(process.execPath, [worker, target.dataDir, target.configDir, archive, receipt.manifestSha256], { encoding: "utf8", timeout: 10000 });
  expect(crashed.status, crashed.stderr).toBe(19);
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("source");
  const workspace = join(root, "workspace"), home = join(root, "home"), models = join(root, "models.yaml"); mkdirSync(workspace); mkdirSync(home);
  writeFileSync(models, 'version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:1/v1", env: [FAKE_API_KEY] }\nmodels:\n  fake/model: {}\nroles:\n  default: [fake/model]\n');
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "serve", "--workspace", workspace, "--data-dir", target.dataDir, "--port", "0", "--handshake"], { env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, MERMAIDE_CORE_TOKEN: "z".repeat(43), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_CONFIG_DIR: target.configDir, MERMAIDE_MODELS_FILE: models, FAKE_API_KEY: "isolated-fixture" }, stdio: ["pipe", "pipe", "pipe"] });
  const ended = new Promise<void>(resolve => child.once("exit", () => resolve()));
  cleanups.push(async () => { child.stdin.end(); await ended; });
  let stderr = "", stdout = "";
  const ready = new Promise<unknown>((resolve, reject) => {
    child.stderr.on("data", data => { stderr += String(data); });
    child.stdout.on("data", data => { stdout += String(data); if (stdout.includes("\n")) { try { resolve(JSON.parse(stdout.split("\n")[0]!)); } catch (error) { reject(error); } } });
    child.once("error", reject); child.once("exit", () => reject(new Error(stderr || "Core exited before handshake")));
  });
  expect(Handshake.parse(await ready).port).toBeGreaterThan(0);
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("target");
}, 20000);
