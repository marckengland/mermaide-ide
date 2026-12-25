import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, type RunFile } from "@mermaide/protocol";
import { afterEach, expect, it } from "vitest";
import { ensureWindowsPrivateDirectory, verifyWindowsPrivatePath, windowsPrivacy, writeWindowsPrivateFile } from "../../storage/src/windows-privacy.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "../../storage/test/support/windows-acl.ts";
import { attachLocation, requestAttachCredentials, startAttachBroker, type AttachBroker } from "../src/attach-broker.ts";
import { readAttachRunFile } from "../src/discovery.ts";
import { runFilePath, workspaceHash, writeRunFile } from "../src/runfile.ts";

const roots: string[] = [], brokers: AttachBroker[] = [];
afterEach(async () => {
  await Promise.all(brokers.splice(0).map(broker => broker.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mermaide-win-private-"))); roots.push(root);
  const workspace = join(root, "workspace"), dataDir = join(root, "private", "data");
  mkdirSync(workspace); ensureWindowsPrivateDirectory(dataDir);
  const token = randomBytes(32).toString("base64url");
  const run: RunFile = { workspace, workspaceHash: workspaceHash(workspace), port: 12345, pid: process.pid, protocol: PROTOCOL_VERSION, version: "fixture", startedAt: new Date().toISOString(), tokenSha256: createHash("sha256").update(token).digest("hex") };
  return { root, workspace, dataDir, token, run };
}
const windows = process.platform === "win32";
it.skipIf(!windows)("verifies inherited private storage, rejects foreign ACL grants and linked entries before reading a Core launch", () => {
  const input = fixture(), file = runFilePath(input.dataDir, input.run.workspaceHash);
  writeRunFile(file, input.run);
  expect(() => verifyWindowsPrivatePath(input.dataDir, true)).not.toThrow();
  expect(() => verifyWindowsPrivatePath(file, false)).not.toThrow();
  expect(readAttachRunFile(input)).toEqual(input.run);
  expect(readFileSync(file, "utf8")).not.toContain(input.token);
  const original = readFileSync(file);
  grantWindowsReadToEveryone(file);
  try {
    expect(() => readAttachRunFile(input)).toThrow(/ACL|private/);
    expect(() => writeRunFile(file, { ...input.run, port: 23456 })).toThrow(/ACL|private/);
    expect(readFileSync(file)).toEqual(original);
  } finally { revokeWindowsReadFromEveryone(file); }
  expect(readAttachRunFile(input)).toEqual(input.run);
  linkSync(file, join(input.root, "linked-run.json"));
  expect(() => readAttachRunFile(input)).toThrow(/unlinked/);
  rmSync(join(input.root, "linked-run.json"));
  const alias = join(input.root, "alias"); symlinkSync(input.dataDir, alias, "junction");
  expect(() => readAttachRunFile({ ...input, dataDir: alias })).toThrow(/private|unlinked/);
});
it.skipIf(!windows)("refuses an unsafe storage directory before creating private descendants", async () => {
  const input = fixture(), target = join(input.dataDir, "nested");
  grantWindowsReadToEveryone(input.dataDir);
  try {
    expect(() => verifyWindowsPrivatePath(input.dataDir, true)).toThrow(/ACL|private/);
    // The root is not acceptable for private data, and the verifier will never repair its ACL silently.
    expect(() => ensureWindowsPrivateDirectory(input.dataDir)).toThrow(/ACL|private/);
    await expect(startAttachBroker(input)).rejects.toThrow(/ACL|private/);
  } finally { revokeWindowsReadFromEveryone(input.dataDir); }
  ensureWindowsPrivateDirectory(target);
  const secret = join(target, "entry"); writeWindowsPrivateFile(secret, "fixture");
  expect(() => verifyWindowsPrivatePath(secret, false)).not.toThrow();
});
it.skipIf(!windows)("authenticates only this launch on a private local named pipe and closes cleanly", async () => {
  const input = fixture(), broker = await startAttachBroker(input); brokers.push(broker);
  expect(broker.socketPath).toMatch(/^\\\\\.\\pipe\\mermaide-attach-[a-f0-9]{32}$/);
  expect(await requestAttachCredentials(input)).toEqual({ token: input.token, run: input.run });
  await expect(startAttachBroker(input)).rejects.toThrow(/already in use|ACL/);
  await expect(requestAttachCredentials({ ...input, run: { ...input.run, port: 23456 } })).rejects.toThrow(/identity|credential/);
  await expect(requestAttachCredentials({ ...input, run: { ...input.run, pid: process.pid + 1 } })).rejects.toThrow(/identity|credential/);
  await expect(requestAttachCredentials({ ...input, run: { ...input.run, tokenSha256: "0".repeat(64) } })).rejects.toThrow(/identity|credential/);
  const abort = new AbortController(); abort.abort();
  await expect(requestAttachCredentials({ ...input, signal: abort.signal })).rejects.toThrow(/abort|cancel/i);
  await broker.close(); await broker.close();
  await expect(requestAttachCredentials(input)).rejects.toThrow(/identity|attachment|credential/);
});
it.skipIf(!windows)("rejects malformed and oversized frames without returning the credential", async () => {
  const input = fixture(), broker = await startAttachBroker(input); brokers.push(broker);
  const raw = (frame: string) => windowsPrivacy().request(broker.socketPath, input.run.pid, frame);
  await expect(raw('{"nonce":"not-a-nonce"}\n')).rejects.toThrow(/identity|credential/);
  expect(() => raw("x".repeat(4097))).toThrow(/request/);
  const received = await new Promise<number>((resolve, reject) => {
    const socket = createConnection(broker.socketPath);
    let bytes = 0, connected = false;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("Oversized frame was not refused within the attachment deadline.")); }, 2000);
    socket.on("data", chunk => { bytes += chunk.length; });
    socket.once("connect", () => { connected = true; socket.write("x".repeat(4097)); });
    socket.once("error", error => { if (!connected) reject(error); });
    socket.once("close", () => { clearTimeout(timer); resolve(bytes); });
  });
  expect(received).toBe(0);
  await expect(raw(JSON.stringify({ nonce: "a".repeat(32), run: input.run }) + "\n{}\n")).rejects.toThrow(/identity|credential/);
  expect(await requestAttachCredentials(input)).toEqual({ token: input.token, run: input.run });
});
it.skipIf(!windows)("refuses a default-security spoofed named pipe before sending launch metadata", async () => {
  const input = fixture(), { socketPath } = attachLocation({ dataDir: input.dataDir, workspaceHash: input.run.workspaceHash });
  let bytes = 0;
  const server = createServer(socket => { socket.on("data", chunk => { bytes += chunk.length; }); socket.on("error", () => {}); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  try {
    await expect(requestAttachCredentials(input)).rejects.toThrow(/ACL|identity|credential/);
    expect(bytes).toBe(0);
    await expect(startAttachBroker(input)).rejects.toThrow(/already in use|ACL/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});


// Only a disposable GitHub Windows worker creates an independent local account.
// The password exists in the fixture's anonymous input, never arguments or logs.
it.skipIf(!windows || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_OS !== "Windows")("denies a separate Windows account access to the actual attachment pipe", async () => {
  const input = fixture(), broker = await startAttachBroker(input); brokers.push(broker);
  const probe = `
$ErrorActionPreference = 'Stop'
try {
  $pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', '${broker.socketPath.split("\\").at(-1)}', [System.IO.Pipes.PipeDirection]::InOut)
  try { $pipe.Connect(1500); exit 9 } finally { $pipe.Dispose() }
} catch [System.UnauthorizedAccessException] { exit 0 }
catch { exit 8 }
`;
  const script = `
$ErrorActionPreference = 'Stop'
$fixture = [Console]::In.ReadToEnd() | ConvertFrom-Json
$created = $false
try {
  $password = ConvertTo-SecureString $fixture.password -AsPlainText -Force
  New-LocalUser -Name $fixture.account -Password $password -AccountNeverExpires | Out-Null
  $created = $true
  $credential = [PSCredential]::new("$env:COMPUTERNAME\\$($fixture.account)", $password)
  $process = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe') -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${Buffer.from(probe, "utf16le").toString("base64")}' -Credential $credential -WorkingDirectory $env:SystemRoot -WindowStyle Hidden -PassThru
  if (-not $process.WaitForExit(10000)) { $process.Kill(); throw "The independent account probe did not finish." }
  exit $process.ExitCode
} finally {
  if ($created) { Remove-LocalUser -Name $fixture.account }
}
`;
  const result = await new Promise<number | null>((resolve, reject) => {
    const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.once("error", reject); child.once("exit", resolve); child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify({ account: "mdacl" + randomBytes(5).toString("hex"), password: randomBytes(24).toString("base64url") + "!Aa9" }));
  });
  expect(result).toBe(0);
  expect(await requestAttachCredentials(input)).toEqual({ token: input.token, run: input.run });
}, 30_000);
