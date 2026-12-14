import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Sandbox, type SandboxProfile } from "../src/index.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-plugin-profile-"))); roots.push(root);
  const pkg = join(root, "package"), workspace = join(root, "workspace"); mkdirSync(pkg); mkdirSync(workspace);
  writeFileSync(join(workspace, "private.txt"), "fixture-private-content");
  const restricted = { readable: [pkg, process.execPath, "/System/Library", "/System/Volumes/Preboot/Cryptexes/OS/System/Library", "/System/Volumes/Preboot/Cryptexes/OS/usr/lib", "/usr/lib", "/usr/share", "/usr/bin", "/Library/Apple", "/opt/homebrew/Cellar", "/opt/homebrew/opt", "/opt/homebrew/lib", "/dev/null", "/dev/urandom"], executables: [process.execPath] };
  const profile: SandboxProfile & { restricted: typeof restricted } = { writable: [], readOnly: [], denyRead: { home: root, patterns: [], paths: [] }, network: { kind: "none" }, restricted };
  return { pkg, workspace, profile };
}
async function run(code: string) {
  const f = fixture(); const main = join(f.pkg, "main.mjs"); writeFileSync(main, code.replaceAll("WORKSPACE_FILE", JSON.stringify(join(f.workspace, "private.txt"))));
  const sandbox = await Sandbox.detect({ detect: { env: {} } });
  const wrapped = await sandbox.wrap({ file: process.execPath, args: ["--no-warnings", main], cwd: f.pkg, env: { OPENSSL_CONF: "/dev/null" } }, f.profile, { label: "plugin-profile" });
  try {
    return await new Promise<{ status: number | null; text: string }>((resolve, reject) => {
      const child = spawn(wrapped.command, [...wrapped.args], { cwd: wrapped.cwd, env: { ...wrapped.env }, stdio: ["ignore", "pipe", "pipe"] });
      let text = ""; const timer = setTimeout(() => { child.kill("SIGKILL"); reject(Error("Restricted fixture timed out")); }, 5000);
      child.stdout.on("data", chunk => text += chunk); child.stderr.on("data", chunk => text += chunk); child.once("error", reject); child.once("exit", status => { clearTimeout(timer); resolve({ status, text }); });
    });
  } finally { await wrapped.release(); }
}
it("refuses restricted profiles when the OS mechanism is unavailable", async () => {
  const f = fixture(); const sandbox = await Sandbox.detect({ detect: { platform: "win32", env: {} } });
  await expect(sandbox.wrap({ file: process.execPath, args: [], cwd: f.pkg, env: { OPENSSL_CONF: "/dev/null" } }, f.profile, { label: "plugin-profile" })).rejects.toThrow(/restrict|plugin|supported/i);
});
it.skipIf(process.platform !== "darwin")("denies workspace reads at the OS boundary even without Node permission flags", async () => {
  const result = await run(`import { readFileSync } from 'node:fs'; try { console.log(readFileSync(WORKSPACE_FILE,'utf8')); } catch { console.log('READ_DENIED'); }`);
  expect(result.status, JSON.stringify(result)).toBe(0); expect(result.text).toContain("READ_DENIED"); expect(result.text).not.toContain("fixture-private-content");
});
it.skipIf(process.platform !== "darwin")("denies child execution at the OS boundary without relying on Node flags", async () => {
  const result = await run(`import { spawnSync } from 'node:child_process'; const result=spawnSync('/bin/echo',['CHILD_RAN']); console.log(result.error?'CHILD_DENIED':result.stdout.toString());`);
  expect(result.status, JSON.stringify(result)).toBe(0); expect(result.text).toContain("CHILD_DENIED"); expect(result.text).not.toContain("CHILD_RAN");
});

it.skipIf(process.platform !== "darwin")("keeps direct plugin TCP access denied", async () => {
  let hits = 0; const server = createServer(socket => { hits++; socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); const address=server.address(); if(!address || typeof address==="string") throw Error("No fixture listener");
  try {
    const result = await run(`import { connect } from 'node:net'; const socket=connect(${address.port},'127.0.0.1'); socket.on('connect',()=>{console.log('CONNECTED');socket.destroy();});socket.on('error',error=>console.log(error.code==='EPERM'||error.code==='EACCES'?'NETWORK_DENIED':error.code));`);
    expect(result.status,JSON.stringify(result)).toBe(0); expect(result.text).toContain("NETWORK_DENIED"); expect(hits).toBe(0);
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});
it("keeps a broker-only restricted worker entirely off TCP",async()=>{const {seatbeltArgs}=await import("../src/seatbelt.ts"),f=fixture();const args=seatbeltArgs({profile:f.profile,proxyPort:null,argv:[process.execPath]});const policy=args[args.indexOf("-p")+1]!;expect(policy).not.toContain('(allow network-outbound');expect(policy).not.toContain('localhost:');});
