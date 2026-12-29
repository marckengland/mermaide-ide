import { execFileSync, spawn } from "node:child_process";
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
import { WindowsDirectoryAcl } from "../../snapshot/src/worktree/windows-acl.ts";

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
it.skipIf(!windows)("rechecks the native worktree ACL after access changes and refuses junctions", async () => {
  const { root, dataDir } = fixture();
  const acl = new WindowsDirectoryAcl(), native = windowsPrivacy();
  const alias = join(root, "redirected");
  symlinkSync(dataDir, alias, "junction");
  try {
    expect(native.worktreeDirectory(dataDir)).toBe("ok");
    await expect(acl.verify([dataDir])).resolves.toBeUndefined();
    expect(native.worktreeDirectory(alias)).not.toBe("ok");
    await expect(acl.verify([alias])).rejects.toMatchObject({ code: "unsafe" });
    execFileSync(join(process.env.SystemRoot!, "System32", "icacls.exe"), [dataDir, "/grant", "*S-1-1-0:(OI)(CI)(IO)W"], { stdio: "pipe", timeout: 2000, windowsHide: true });
    try {
      expect(native.worktreeDirectory(dataDir)).toBe("access");
      await expect(acl.verify([dataDir])).rejects.toMatchObject({ code: "unsafe", message: expect.stringContaining("grants access to another Windows principal") });
    } finally { revokeWindowsReadFromEveryone(dataDir); }
    await expect(acl.verify([dataDir])).resolves.toBeUndefined();
  } finally { acl.close(); }
});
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
// Authenticate that account and impersonate its real token for the Win32 access
// check. This avoids depending on interactive process launch or a desktop profile.
// The random password is supplied through anonymous stdin and never logged.
it.skipIf(!windows || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_OS !== "Windows")("denies a separate Windows account access to the actual attachment pipe", async () => {
  const input = fixture(), broker = await startAttachBroker(input); brokers.push(broker);
  const script = `
$ErrorActionPreference = 'Stop'
$fixture = [Console]::In.ReadToEnd() | ConvertFrom-Json
$stage = 'compile'
$result = 'not-run'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class MermaidePipeAccountProbe {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct UserInfo {
    public string name, password;
    public uint passwordAge, privilege;
    public string home, comment;
    public uint flags;
    public string script;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct LocalMember { public string domainAndName; }
  [DllImport("netapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern uint NetUserAdd(string server, uint level, ref UserInfo user, out uint parameterError);
  [DllImport("netapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern uint NetUserDel(string server, string account);
  [DllImport("netapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern uint NetLocalGroupAddMembers(string server, string group, uint level, ref LocalMember member, uint count);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern bool LogonUserW(string account, string domain, string password, int logonType, int provider, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool ImpersonateLoggedOnUser(IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool RevertToSelf();
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  public static string Run(string account, string password, string pipe) {
    // USER_PRIV_USER, UF_SCRIPT | UF_NORMAL_ACCOUNT | UF_DONT_EXPIRE_PASSWD.
    var user = new UserInfo { name = account, password = password, privilege = 1, flags = 0x10201 };
    uint parameterError;
    uint error = NetUserAdd(null, 1, ref user, out parameterError);
    if (error != 0) return "create-account-error:" + error + ":" + parameterError;
    string result;
    try {
      var principal = new NTAccount(Environment.MachineName, account);
      var sid = (SecurityIdentifier)principal.Translate(typeof(SecurityIdentifier));
      var members = new LocalMember { domainAndName = principal.Value };
      var users = (NTAccount)new SecurityIdentifier("S-1-5-32-545").Translate(typeof(NTAccount));
      string group = users.Value.Substring(users.Value.LastIndexOf('\\\\') + 1);
      error = NetLocalGroupAddMembers(null, group, 3, ref members, 1);
      if (error != 0 && error != 1378) result = "account-membership-error:" + error;
      else if (sid.Value == WindowsIdentity.GetCurrent().User.Value) result = "wrong-token-identity";
      else result = Check(account, password, sid.Value, pipe);
    } catch (Exception exception) {
      result = "fixture-error:account-probe:" + exception.GetType().Name;
    } finally {
      error = NetUserDel(null, account);
    }
    return error == 0 ? result : "cleanup-error:" + error;
  }

  static string Check(string account, string password, string expectedSid, string pipe) {
    IntPtr token;
    if (!LogonUserW(account, ".", password, 2, 0, out token)) {
      int error = Marshal.GetLastWin32Error();
      // A hosted machine can deny interactive logon while permitting network logon.
      if (error != 1385) return "logon-error:" + error;
      if (!LogonUserW(account, ".", password, 3, 0, out token)) return "logon-error:" + Marshal.GetLastWin32Error();
    }
    try {
      if (!ImpersonateLoggedOnUser(token)) return "impersonate-error:" + Marshal.GetLastWin32Error();
      try {
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent(true)) {
          if (identity == null || identity.User.Value != expectedSid) return "wrong-token-identity";
        }
        // Try read, write and the exact duplex access mask used by the client.
        foreach (uint access in new uint[] { 0x100001, 0x100002, 0x120183 }) {
          IntPtr handle = CreateFileW(pipe, access, 0, IntPtr.Zero, 3, 0x110000, IntPtr.Zero);
          int error = Marshal.GetLastWin32Error();
          if (handle != new IntPtr(-1)) { CloseHandle(handle); return "unexpected-pipe-access"; }
          if (error != 5) return "pipe-open-error:" + error;
        }
        return "access-denied";
      } finally {
        if (!RevertToSelf()) throw new InvalidOperationException("Could not revert the disposable probe token.");
      }
    } finally { CloseHandle(token); }
  }
}
'@
  $stage = 'probe'
  $result = [MermaidePipeAccountProbe]::Run($fixture.account, $fixture.password, $fixture.pipe)
} catch {
  $result = 'fixture-error:' + $stage + ':' + $_.Exception.GetType().Name
}
[Console]::WriteLine($result)
if ($result -eq 'access-denied') { exit 0 }
exit 1
`;
  const result = await new Promise<{ code: number | null; diagnostic: string }>((resolve, reject) => {
    const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let output = "";
    child.stdout.on("data", chunk => { if (output.length < 256) output += chunk.toString("utf8").slice(0, 256 - output.length); });
    child.once("error", reject);
    child.once("close", code => {
      const diagnostic = output.trim();
      resolve({ code, diagnostic: /^[a-zA-Z0-9:-]{1,120}$/.test(diagnostic) ? diagnostic : "no-fixture-diagnostic" });
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify({ account: "mdacl" + randomBytes(5).toString("hex"), password: randomBytes(24).toString("base64url") + "!Aa9", pipe: broker.socketPath }));
  });
  expect(result).toEqual({ code: 0, diagnostic: "access-denied" });
  expect(await requestAttachCredentials(input)).toEqual({ token: input.token, run: input.run });
}, 30_000);
