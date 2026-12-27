import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { canonicalPath, isSubpath } from "@mermaide/policy";
import type { SandboxProfile } from "@mermaide/sandbox";
import { ensureWindowsPrivateDirectory, verifyWindowsPrivatePath, windowsPrivacy, windowsPrivacyBindingPath, writeWindowsPrivateFile } from "../../../storage/src/windows-privacy.ts";
import { stagedNodeIdentity } from "./command-identity.ts";

interface Selection {
  command: string; args: readonly string[]; hosts: readonly string[]; localServers: boolean;
}
const localFile = (path: string) => /^[a-z]:\\[^:*?"<>|/]+$/i.test(path) && win32.normalize(path) === path;
export function requireOfflineCommand(selected: Selection, executable: string): string {
  const [script] = selected.args;
  if (selected.hosts.length || selected.localServers || !localFile(selected.command) ||
      selected.command.toLowerCase() !== executable.toLowerCase() || selected.args.length !== 1 ||
      !script || !localFile(script) || !/\.mjs$/i.test(script)) {
    throw new Error("Windows ACP requires Core's exact node.exe and one absolute local .mjs file, without network or local servers.");
  }
  return script;
}

const device = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
export function offlineCallback(method: string, params: Readonly<Record<string, unknown>>, cwd: string, workspace: string) {
  if (method === "session/request_permission") return params;
  if (method !== "fs/read_text_file" && method !== "fs/write_text_file") throw new Error("Windows ACP terminals are unavailable.");
  const file = params.path;
  if (typeof file !== "string" || !file.startsWith(cwd + "\\")) throw new Error("ACP path outside the private workspace.");
  const parts = file.slice(cwd.length + 1).split("\\");
  if (parts.some(part => !part || /[<>:"/|?*~\x00-\x1f]|[. ]$/.test(part) || device.test(part) || /^\.(?:git|mermaide|kiro)$/i.test(part)))
    throw new Error("Unsupported Windows ACP path.");
  const target = win32.join(workspace, ...parts);
  if (process.platform === "win32" && canonicalPath(target) !== target) throw new Error("Aliased Windows ACP path.");
  return { ...params, path: target };
}

// No IPC handle or launcher configuration reaches the container. Native code blocks
// in this separate guardian until the peer exits or its Core owner disappears.
const guardian = String.raw`
process.once("message", ({ binding, root, owner }) => {
  try {
    if (process.ppid !== owner) throw Error();
    require(binding).runOfflineAcp(root, owner);
    process.exit(0);
  } catch (error) {
    const detail = /^ACP [a-z ]+(?: \(Windows error \d+\))?$/i.test(error.message) ? error.message : "ACP launch refused";
    process.send({ detail }, () => process.exit(1));
  }
});
process.once("disconnect", () => process.exit(1));
`;

export function startOfflineGuardian(root: string, beforeStart: (pid: number) => void) {
  const binding = windowsPrivacyBindingPath();
  const child = spawn(process.execPath, ["--input-type=commonjs", "-e", guardian], {
    cwd: root, env: {}, stdio: ["pipe", "pipe", "pipe", "ipc"], windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  child.on("error", () => { child.stdin.destroy(); });
  child.stdin.on("error", () => { /* The ACP writer observes the failure. */ });
  let problem: string | undefined;
  child.once("message", message => {
    if (message && typeof message === "object" && "detail" in message && typeof message.detail === "string") problem = message.detail;
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  try {
    if (!child.pid) throw new Error("Offline guardian could not start.");
    beforeStart(child.pid);
    child.send({ binding, root, owner: process.pid }, error => { if (error) child.kill(); });
  } catch (error) { child.kill(); throw error; }
  return { child, closed, problem: () => problem };
}

function readAddition(file: string): Buffer {
  const info = lstatSync(file, { bigint: true });
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n || info.size > 65_536n || realpathSync.native(file) !== file)
    throw new Error("Unsupported staged ACP file.");
  const fd = openSync(file, "r");
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1n) throw new Error("Staged ACP identity changed.");
    const bytes = Buffer.alloc(Number(info.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== Number(info.size) || bytes.subarray(0, count).includes(0)) throw new Error("Invalid staged ACP text.");
    const body = bytes.subarray(0, count);
    new TextDecoder("utf-8", { fatal: true }).decode(body);
    return body;
  } finally { closeSync(fd); }
}

/** Only fresh, bounded, top-level text additions. Existing files and nested edits
 * require the normal mediated write tool, with its read proof and permission card. */
export async function importAdditions(cwd: string, workspace: string, admitted: (file: string) => boolean,
  checkVisible: (names: string[]) => Promise<void>) {
  const files = new Map<string, { name: string; target: string; bytes: Buffer }>();
  const directory = opendirSync(cwd);
  try {
    for (let entry; (entry = directory.readSync());) {
      const name = entry.name, key = name.toLowerCase(), target = join(workspace, name);
      if (files.size >= 16 || files.has(key) || !/^[a-z0-9_-]{1,96}\.(?:txt|md)$/i.test(name) || device.test(name) ||
          !entry.isFile() || !admitted(target) || existsSync(target)) throw new Error("Unsafe or conflicting staged ACP addition.");
      files.set(key, { name, target, bytes: readAddition(join(cwd, name)) });
    }
  } finally { directory.closeSync(); }
  if (!files.size) return;
  await checkVisible([...files.values()].map(file => file.name));
  for (const { target } of files.values()) {
    if (canonicalPath(target) !== target || existsSync(target) || !admitted(target)) throw new Error("Staged ACP admission changed.");
  }
  for (const { target, bytes } of files.values()) writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
}

export async function stageOfflinePeer(selected: Selection, profile: SandboxProfile, directory: string) {
  const script = requireOfflineCommand(selected, process.execPath);
  if (process.platform !== "win32" || profile.network.kind !== "none" || profile.localIPC || profile.gitHookSocket || profile.restricted || profile.browserIPC)
    throw new Error("Unsupported Windows ACP sandbox profile.");
  verifyWindowsPrivatePath(script, false, false);
  if (lstatSync(script).size > 4_194_304) throw new Error("Offline ACP script exceeds inspection bounds.");
  const base = join(directory, "offline-acp");
  ensureWindowsPrivateDirectory(base);
  const root = join(realpathSync.native(base), randomUUID()), cwd = join(root, "work");
  const node = join(root, "node.exe"), peer = join(root, "peer.mjs");
  const binding = windowsPrivacy();
  let container: unknown;
  const release = async () => {
    try { if (container) binding.closeAcpProfile(container); }
    finally { rmSync(root, { recursive: true, force: true }); }
  };
  try {
    ensureWindowsPrivateDirectory(cwd);
    const runtime = join(dirname(windowsPrivacyBindingPath()), "offline-node.exe.zst");
    const info = lstatSync(runtime);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !info.size || info.size > 64 * 1024 * 1024)
      throw new Error("Invalid offline Windows ACP runtime.");
    const compressed = readFileSync(runtime);
    if (createHash("sha256").update(compressed).digest("hex") !== binding.offlineArchiveSha256)
      throw new Error("Offline Windows ACP archive changed.");
    writeWindowsPrivateFile(node, zstdDecompressSync(compressed, { maxOutputLength: 128 * 1024 * 1024 }));
    writeWindowsPrivateFile(peer, readFileSync(script));
    const identity = await stagedNodeIdentity(selected.command, script, node, peer);
    container = binding.createAcpProfile(root);
    const writable = (path: string) => profile.writable.some(item => item.kind === "workspace" && isSubpath(item.path, path)) &&
      ![...profile.readOnly, ...profile.denyRead.paths].some(item => isSubpath(item, path));
    return { root, cwd, identity, release, writable };
  } catch (error) { await release(); throw error; }
}
