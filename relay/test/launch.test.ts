import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { loadPushConfig } from "../src/config.ts";

it("launches a standalone relay on loopback and closes cleanly without provider credentials", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "--port", "0"], { env: { PATH: process.env.PATH ?? "", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<number | null>(resolve => child.once("exit", resolve));
  let stdout = "", stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Relay readiness timed out")), 10_000);
      child.once("exit", () => { clearTimeout(timeout); reject(new Error("Relay exited before readiness: " + stderr)); });
      child.stdout.on("data", chunk => { stdout += chunk.toString(); const match = /Relay listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout); if (match) { clearTimeout(timeout); resolve(match[1]!); } });
    });
    const response = await fetch(origin + "/v1/routes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ routeId: "a".repeat(64), coreToken: "b".repeat(64), phoneToken: "c".repeat(64) }) });
    expect(response.status).toBe(201);
    child.kill("SIGTERM"); expect(await exited).toBe(0);
    expect(stderr).toBe(""); expect(stdout).not.toContain("bbbbbbbb");
  } finally { if (child.exitCode === null) { child.kill("SIGKILL"); await exited; } }
});

it("loads explicit private-key files and refuses partial configuration without disclosing values", () => {
  const root = mkdtempSync(join(tmpdir(), "mermaide-relay-config-"));
  try {
    expect(loadPushConfig({})).toEqual({});
    expect(() => loadPushConfig({ MERMAIDE_RELAY_APNS_TEAM_ID: "private-unusable-value" })).toThrow(/^Invalid push delivery configuration\.$/);
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const path = join(root, "apns-key.pem"); writeFileSync(path, key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const config = loadPushConfig({ MERMAIDE_RELAY_APNS_TEAM_ID: "TEAM123456", MERMAIDE_RELAY_APNS_KEY_ID: "KEY1234567", MERMAIDE_RELAY_APNS_TOPIC: "org.mermaide.companion", MERMAIDE_RELAY_APNS_KEY_FILE: path });
    expect(config.apns?.privateKey.asymmetricKeyType).toBe("ec");
    expect(config.apns?.topic).toBe("org.mermaide.companion");
    writeFileSync(path, "invalid-private-key-material");
    expect(() => loadPushConfig({ MERMAIDE_RELAY_APNS_TEAM_ID: "TEAM123456", MERMAIDE_RELAY_APNS_KEY_ID: "KEY1234567", MERMAIDE_RELAY_APNS_TOPIC: "org.mermaide.companion", MERMAIDE_RELAY_APNS_KEY_FILE: path })).toThrow(/^Invalid push delivery configuration\.$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
