// Task 1.5 "done when": the Core makes no outbound request while idle, with the network blocked.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
// A file URL: `--import` takes a module specifier, and a Windows path (`D:\...`) reads as a URL scheme.
const preload = pathToFileURL(join(here, "fixtures", "block-network.mjs")).href;
const main = join(here, "..", "src", "main.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const exited = (child: ChildProcessByStdio<null, Readable, Readable>) => new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

describe("idle network", () => {
  it("the blocker catches outbound attempts (control)", async () => {
    const child = spawn(process.execPath, ["--import", preload, "-e", "fetch('http://example.invalid/').catch(() => {})"], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    await exited(child);
    expect(stderr).toContain("MERMAIDE_OUTBOUND");
  });

  it("an idle Core makes no outbound request", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "mermaide-idle-"));
    dirs.push(dataDir);
    const token = randomBytes(32).toString("base64url");
    const child = spawn(process.execPath, ["--import", preload, main, "serve", "--port", "0", "--workspace", dataDir, "--data-dir", dataDir, "--log-level", "info"], {
      stdio: ["ignore", "pipe", "pipe"],
      // A home of its own: the user's real `~/.mermaide` and `~/.kiro` may configure remote MCP
      // servers, which the Core connects to when it starts (task 4.7); an idle Core with none makes no request.
      env: { ...process.env, MERMAIDE_CORE_TOKEN: token, HOME: dataDir, USERPROFILE: dataDir, MERMAIDE_CONFIG_DIR: join(dataDir, ".mermaide"), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" },
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const done = exited(child);
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Core didn't start:\n${stderr}`)), 20_000);
      child.stderr.on("data", () => {
        const match = /"port":(\d+),"runFile":"[^"]*","msg":"listening"/.exec(stderr);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });
    const base = `http://127.0.0.1:${port}`;
    const authorization = `Bearer ${token}`;
    expect((await fetch(`${base}/v1/health`, { headers: { authorization } })).status).toBe(200);
    expect((await fetch(`${base}/v1/sessions`, { method: "POST", headers: { authorization, "content-type": "application/json" }, body: "{}" })).status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    child.kill("SIGTERM");
    const code = await done;
    // Windows has no SIGTERM handler to run; the process is terminated instead of exiting 0.
    if (process.platform !== "win32") expect(code).toBe(0);
    expect(stderr).not.toContain("MERMAIDE_OUTBOUND");
  }, 30_000);
});
