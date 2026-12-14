import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { Sandbox } from "@mermaide/sandbox";
import { tempDir, cleanup } from "./support.ts";

it.runIf(process.platform === "darwin")("permits only the launched PID's Mach service, denies real TCP and home reads", async () => {
  const root = tempDir("research-sandbox-"), home = mkdtempSync(join(homedir(), ".research-fixture-")), canary = join(home, "canary.txt"), binary = join(root, "probe");
  writeFileSync(canary, "local non-secret fixture");
  const server = createServer(socket => socket.end()); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No listener address");
  let release: (() => Promise<void>) | undefined;
  try {
    execFileSync("/usr/bin/clang", [fileURLToPath(new URL("./fixtures/browser-ipc.c", import.meta.url)), "-o", binary], { stdio: "pipe" });
    const sandbox = await Sandbox.detect(), wrapped = await sandbox.wrap({ file: binary, args: [canary, String(address.port)], env: { PATH: "/usr/bin:/bin" }, cwd: root }, {
      browserIPC: true, writable: [{ path: root, kind: "temp" }], readOnly: [], network: { kind: "none" }, denyRead: { home: homedir(), patterns: [], paths: [homedir()] },
    }, { label: "research-scope-test" }); release = wrapped.release;
    expect(wrapped.sandboxed).toBe(true);
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const command = [wrapped.command, ...wrapped.args].map(value => value === "-DMERMAIDE_BROWSER_SERVICE=__MERMAIDE_BROWSER_SERVICE__" ? '"-DMERMAIDE_BROWSER_SERVICE=org.chromium.Chromium.MachPortRendezvousServer.$$"' : quote(value)).join(" ");
    const output = execFileSync("/bin/sh", ["-c", "exec " + command], { encoding: "utf8", env: wrapped.env, cwd: root, timeout: 5000 });
    const [own, other, network, networkError, file, fileError] = output.trim().split(/\s+/).map(Number);
    expect(own).toBe(0); expect(other).not.toBe(0); expect(network).toBe(-1); expect([1, 13]).toContain(networkError); expect(file).toBe(-1); expect([1, 13]).toContain(fileError);
  } finally { await release?.(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(home, { recursive: true, force: true }); cleanup(); }
}, 15_000);
