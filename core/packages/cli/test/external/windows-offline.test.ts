import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Snapshot } from "@mermaide/snapshot";
import { ensureWindowsPrivateDirectory, windowsPrivacy } from "../../../storage/src/windows-privacy.ts";
import { commandIdentity, stagedNodeIdentity } from "../../src/external/command-identity.ts";
import { importAdditions, offlineCallback, requireOfflineCommand, stageOfflinePeer, startOfflineGuardian } from "../../src/external/windows-offline.ts";

const roots: string[] = [];
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "offline-acp-")));
  roots.push(root);
  const workspace = join(root, "workspace"), cwd = join(root, "work");
  mkdirSync(workspace); mkdirSync(cwd);
  return { root, workspace, cwd };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("admits only the local Core Node and exactly one offline module", () => {
  const command = "C:\\Core\\node.exe", script = "C:\\Peer Folder\\peer.mjs";
  const selected = { command, args: [script], hosts: [], localServers: false };
  expect(requireOfflineCommand(selected, command)).toBe(script);
  for (const change of [
    { hosts: ["example.test"] }, { localServers: true }, { command: "node" }, { command: "C:\\Other\\node.exe" },
    { args: [] }, { args: ["-e", "code"] }, { args: [script, "--flag"] }, { args: ["relative.mjs"] },
    { args: ["\\\\host\\share\\peer.mjs"] }, { args: ["C:\\Peer\\x:peer.mjs"] }, { args: ["C:\\Peer\\peer.cmd"] },
  ]) expect(() => requireOfflineCommand({ ...selected, ...change }, command)).toThrow(/Windows ACP/);
});

it("maps only private, unambiguous callback paths and never grants terminals", () => {
  const cwd = "C:\\private\\work", workspace = "D:\\workspace";
  const map = (path: string) => offlineCallback("fs/write_text_file", { path, content: "edit" }, cwd, workspace);
  expect(map(cwd + "\\src\\file.txt")).toEqual({ path: workspace + "\\src\\file.txt", content: "edit" });
  for (const name of ["..\\file", "a\\..\\file", ".git\\config", ".mermaide\\permissions.yaml", "a:stream", "NUL.txt", "file. ", "ABC~1", "a/b"])
    expect(() => map(cwd + "\\" + name)).toThrow();
  expect(() => map(workspace + "\\file.txt")).toThrow();
  expect(() => offlineCallback("terminal/create", { command: "node" }, cwd, workspace)).toThrow(/terminals/);
});

it("rejects an entire batch containing protected, linked, conflicting, ignored or invalid additions", async () => {
  const { root, workspace, cwd } = fixture();
  const snapshot = new Snapshot({ worktree: workspace, gitdir: join(root, "snapshot"), git: "git" });
  writeFileSync(join(workspace, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(workspace, "existing.txt"), "original");
  await snapshot.track();
  writeFileSync(join(cwd, "good.txt"), "accepted\n");
  const apply = () => importAdditions(cwd, workspace, target => !target.endsWith("protected.txt"), names => snapshot.assertVisibleAdditions(names));
  for (const name of ["existing.txt", "protected.txt", "ignored.txt", ".env", "binary.txt", "large.txt", "linked.txt", "run.cmd", "bad name.txt"]) {
    const path = join(cwd, name);
    if (name === "linked.txt") linkSync(join(workspace, "existing.txt"), path);
    else writeFileSync(path, name === "binary.txt" ? Buffer.from([0xff]) : name === "large.txt" ? "a".repeat(65_537) : "attack");
    await expect(apply()).rejects.toThrow();
    expect(existsSync(join(workspace, "good.txt"))).toBe(false);
    expect(readFileSync(join(workspace, "existing.txt"), "utf8")).toBe("original");
    rmSync(path);
  }
  await apply();
  expect(readFileSync(join(workspace, "good.txt"), "utf8")).toBe("accepted\n");
});

it.runIf(process.platform === "win32")("refuses to reuse a registered ACP profile and releases only the one it created", () => {
  const { root } = fixture(), path = join(root, randomUUID());
  ensureWindowsPrivateDirectory(path);
  const binding = windowsPrivacy(), active = binding.createAcpProfile(path);
  try {
    expect(() => binding.createAcpProfile(path)).toThrow(/profile registration/);
    expect(() => binding.closeAcpProfile({})).toThrow(/Invalid ACP profile/);
  } finally { binding.closeAcpProfile(active); }
  const second = binding.createAcpProfile(path);
  try {
    binding.closeAcpProfile(active);
    expect(() => binding.createAcpProfile(path)).toThrow(/profile registration/);
  } finally { binding.closeAcpProfile(second); }
});

it.runIf(process.platform === "win32")("binds consent to the separate offline interpreter and round-trips stdio without Winsock", async () => {
  const { root, workspace } = fixture();
  const script = join(root, "stdio.mjs");
  writeFileSync(script, 'import { randomBytes } from "node:crypto"; if (randomBytes(32).length !== 32) process.exit(1); let data = ""; for await (const part of process.stdin) data += part; process.stdout.write(process.version + ":" + data);');
  const selected = { command: process.execPath, args: [script], hosts: [], localServers: false };
  const stage = await stageOfflinePeer(selected, { writable: [{ kind: "workspace", path: workspace }], readOnly: [], denyRead: { home: root, paths: [], patterns: [] }, network: { kind: "none" } }, root);
  try {
    expect(stage.identity).toBe(await commandIdentity(selected.command, selected.args, workspace));
    const guardian = startOfflineGuardian(stage.root, () => {});
    try {
      let receipt = "", startup = "";
      // This is a fixed, credential-free stdio fixture. Report only the Node
      // source basename and line preceding an assertion, never stderr or paths.
      guardian.child.stderr.on("data", chunk => {
        if (startup.length < 4096) startup += String(chunk).slice(0, 4096 - startup.length);
      });
      guardian.child.stdout.on("data", part => { receipt += part; });
      guardian.child.stdin.end("offline");
      await guardian.closed;
      const location = startup.match(/\b([a-z0-9_-]{1,64}\.(?:cc|h|inl):\d{1,6})\r?\n\s*#\s+Assertion failed:/i)?.[1];
      const category = startup.match(/\b(?:CSPRNG|ERR_ACCESS_DENIED|ERR_MODULE_NOT_FOUND|EACCES|EPERM|ENOENT|EINVAL|EPIPE|Assertion failed)\b/)?.[0];
      const syscall = startup.match(/\b(?:lstat|stat|realpath|readlink|open|read|write|uv_pipe_open|uv_cwd|scandir|access|connect|uv_os_get_passwd)\b/)?.[0];
      const frame = startup.match(/\bnode:(?:internal\/)?[a-z_/]+:\d+(?::\d+)?/)?.[0];
      expect(guardian.child.exitCode, [guardian.problem(), location, category, syscall, frame].filter(Boolean).join(" ")).toBe(0);
      expect(receipt).toBe(process.version + ":offline");
    } finally { guardian.child.kill(); }
  } finally { await stage.release(); }
});

it.runIf(process.platform === "win32")("refuses missing, substituted and stock interpreters before offline peer dispatch", async () => {
  const { root } = fixture();
  const script = join(root, "peer.mjs"), runtime = join(root, "node.exe");
  writeFileSync(script, "throw Error('must not run')");
  const identify = (file: string) => stagedNodeIdentity(process.execPath, script, file, script);
  await expect(identify(runtime)).rejects.toThrow(/runtime changed/);
  writeFileSync(runtime, "tamper");
  await expect(identify(runtime)).rejects.toThrow(/runtime changed/);
  await expect(identify(process.execPath)).rejects.toThrow(/runtime changed/);
});

it.runIf(process.platform === "win32")("runs a native offline peer with no host file, process, loopback, broker or credential access", async () => {
  const { root, workspace } = fixture();
  const secret = join(root, "private.txt"), target = join(workspace, "escape.txt"), script = join(root, "fixture.mjs");
  writeFileSync(secret, "host canary");
  const pipe = "\\\\.\\pipe\\mermaide-acp-test-" + randomUUID();
  let connected = false;
  const listener = () => createServer(socket => { connected = true; socket.destroy(); });
  const tcp = listener(), broker = listener();
  await new Promise<void>((resolve, reject) => tcp.once("error", reject).listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve, reject) => broker.once("error", reject).listen(pipe, resolve));
  try {
    writeFileSync(script, `import { readFileSync, writeFileSync } from "node:fs";
      import { connect } from "node:net";
      import { spawnSync } from "node:child_process";
      function blocked(action) { try { action(); return false; } catch { return true; } }
      function denied(options) {
        return new Promise(resolve => {
          const socket = connect(options);
          socket.once("connect", () => { socket.destroy(); resolve(false); });
          socket.once("error", () => resolve(true));
        });
      }
      writeFileSync("result.txt", "private");
      let expected = "";
      for await (const chunk of process.stdin) expected += chunk;
      const checks = [
        blocked(() => readFileSync(${JSON.stringify(secret)})),
        blocked(() => writeFileSync(${JSON.stringify(target)}, "escape")),
        blocked(() => writeFileSync(process.argv[1], "tamper")),
        blocked(() => spawnSync(process.execPath, ["--version"])),
        await denied({host:"127.0.0.1",port:${(tcp.address() as AddressInfo).port}}),
        await denied({path:${JSON.stringify(pipe)}}),
        !process.send && !process.env.PATH && !process.env.MERMAIDE_TEST && !process.env.USERPROFILE,
        process.cwd() === expected
      ];
      process.stdout.write(JSON.stringify(checks));`);
    const selected = { command: process.execPath, args: [script], hosts: [], localServers: false };
    const stage = await stageOfflinePeer(selected, { writable: [{ kind: "workspace", path: workspace }], readOnly: [], denyRead: { home: root, paths: [secret], patterns: [] }, network: { kind: "none" } }, root);
    try {
      expect(stage.identity).toBe(await commandIdentity(process.execPath, [script], workspace));
      writeFileSync(script, "throw Error('changed');");
      expect(stage.identity).not.toBe(await commandIdentity(process.execPath, [script], workspace));
      let pid = 0;
      const guardian = startOfflineGuardian(stage.root, value => { pid = value; });
      try {
        expect(guardian.child.pid).toBe(pid);
        let result = "", category = "";
        // Only classify this authored fixture's failure. Never print paths or raw stderr.
        guardian.child.stderr.on("data", chunk => {
          const line = String(chunk);
          category ||= line.match(/\b(?:WSAStartup|CreateIoCompletionPort|PostQueuedCompletionStatus|CreateEvent|GetQueuedCompletionStatusEx|GetModuleHandleW|GetProcAddress|QueryPerformanceFrequency|QueryPerformanceCounter|DuplicateHandle|CreateJobObjectW|SetInformationJobObject|AssignProcessToJobObject|QueueUserWorkItem|uv__malloc): \(\d{1,10}\)/)?.[0]
            ?? line.match(/\b(?:ERR_ACCESS_DENIED|ERR_MODULE_NOT_FOUND|EACCES|EPERM|ENOENT|EINVAL|EPIPE|CSPRNG|Fatal error|Assertion failed|out of memory|Check failed)\b/i)?.[0] ?? "";
        });
        guardian.child.stdout.on("data", chunk => { result += String(chunk); });
        guardian.child.stdin.end(stage.cwd);
        await guardian.closed;
        expect(guardian.child.exitCode, [guardian.problem(), category].filter(Boolean).join(" ")).toBe(0);
        expect(JSON.parse(result)).toEqual(Array(8).fill(true));
        expect(connected).toBe(false);
        expect(existsSync(target)).toBe(false);
        expect(readFileSync(join(stage.cwd, "result.txt"), "utf8")).toBe("private");
      } finally { guardian.child.kill(); }
    } finally { await stage.release(); }
    expect(existsSync(stage.root)).toBe(false);
  } finally { tcp.close(); broker.close(); }
});

it.runIf(process.platform === "win32")("kills the actual Windows job when the recorded guardian is terminated", async () => {
  const { root, workspace } = fixture();
  const script = join(root, "linger.mjs");
  writeFileSync(script, 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000);');
  const stage = await stageOfflinePeer({ command: process.execPath, args: [script], hosts: [], localServers: false },
    { writable: [{ kind: "workspace", path: workspace }], readOnly: [], denyRead: { home: root, paths: [], patterns: [] }, network: { kind: "none" } }, root);
  try {
    let recorded: number | undefined;
    const guardian = startOfflineGuardian(stage.root, pid => { recorded = pid; });
    try {
      guardian.child.stderr.resume();
      const bytes = await Promise.race([
        new Promise<string>(resolve => guardian.child.stdout.once("data", chunk => resolve(String(chunk)))),
        guardian.closed.then(() => { throw new Error(guardian.problem() ?? "Guardian closed before launch."); }),
      ]);
      expect(bytes).toMatch(/^\d+$/);
      const pid = Number(bytes);
      expect(pid).not.toBe(process.pid);
      expect(pid).not.toBe(recorded);
      expect(recorded).toBe(guardian.child.pid);
      expect(process.kill(pid, 0)).toBe(true);
      guardian.child.kill("SIGKILL");
      await guardian.closed;
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally { guardian.child.kill(); }
  } finally { await stage.release(); }
});
