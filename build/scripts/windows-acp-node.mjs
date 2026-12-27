// SPDX-License-Identifier: Apache-2.0
// Build only the Windows x64 ACP interpreter. The Core and CLI use stock Node.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { zstdCompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNativeArchitecture, sha256 } from "./native-record.mjs";

// https://nodejs.org/dist/v24.21.0/SHASUMS256.txt
export const offlineNode = {
  version: "24.21.0",
  url: "https://nodejs.org/dist/v24.21.0/node-v24.21.0.tar.gz",
  sha256: "622424efb5dc0c26c93fbb619ff10737ee289c605b837c88778e186925d82777",
  winsock: "f9621966b332d29926ac6471b0aa08ef4f46be0b58cde852155592dc4de88590",
  patched: "bb9edec6b6c37dc1385d8c6a6f3651ca20c0a206b69367f3f0287f8eaeadf9e2",
  archive: "windows-acp-node.tar.gz",
};

export function offlineLibuv(source) {
  if (sha256(source) !== offlineNode.winsock) throw new Error("Unreviewed libuv Winsock source.");
  // Keep libuv's address initialization. Always take its no-network safe-mode
  // path, removing the startup and socket probes from this build entirely.
  const patched = source.toString("utf8")
    .replace(/(void uv__winsock_init\(void\) \{\n)[^]*?(?=  \/\* Set implicit binding address)/, "$1")
    .replace(/  \/\* Skip initialization in safe mode[^]*?\n\}/, "  /* Mermaide offline ACP only: no Winsock. */\n}");
  if (sha256(patched) !== offlineNode.patched) throw new Error("Offline libuv patch did not apply.");
  return patched;
}

export function buildOfflineNode({ pin, archive, extract, env, output }) {
  if (process.platform !== "win32" || process.arch !== "x64" || pin.version !== offlineNode.version ||
      sha256(readFileSync(archive)) !== offlineNode.sha256) throw new Error("Offline ACP requires the pinned Windows x64 Node source.");
  const scratch = mkdtempSync(join(tmpdir(), "acp-node-"));
  try {
    const source = join(scratch, "src");
    extract(archive, source);
    if (sha256(readFileSync(join(source, "LICENSE"))) !== pin.license.sha256) throw new Error("Unreviewed offline Node license.");
    const file = join(source, "deps", "uv", "src", "win", "winsock.c");
    const patched = offlineLibuv(readFileSync(file));
    writeFileSync(file, patched);
    // vcbuild defaults to Release. Use only the bundled ICU data and OpenSSL sources.
    const flags = ["x64", "nonpm", "nocorepack", "no-NODE-OPTIONS", "openssl-no-asm", "small-icu"];
    console.log("Building pinned Windows x64 offline ACP Node " + pin.version);
    const buildEnv = { ...env, NUMBER_OF_PROCESSORS: String(Math.min(4, Number(process.env.NUMBER_OF_PROCESSORS) || 1)) };
    for (const name of ["SystemDrive", "WINDIR", "ProgramData", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)"])
      if (process.env[name]) buildEnv[name] = process.env[name];
    execFileSync(join(process.env.SystemRoot, "System32", "cmd.exe"), ["/d", "/c", "vcbuild.bat", ...flags], {
      cwd: source, env: buildEnv,
      stdio: "inherit",
    });
    const exe = join(source, "out", "Release", "node.exe");
    assertNativeArchitecture(exe, "x64");
    const version = execFileSync(exe, ["--version"], { env, encoding: "utf8" }).trim();
    if (version !== "v" + pin.version) throw new Error("Unexpected offline ACP Node version.");
    // Ship a compressed interpreter inside the native record's 64 MiB limit.
    const bytes = readFileSync(exe);
    if (bytes.length > 128 * 1024 * 1024) throw new Error("Offline interpreter exceeds its extraction limit.");
    const compressed = zstdCompressSync(bytes);
    writeFileSync(output, compressed);
    return { ...offlineNode, flags, executableSha256: sha256(bytes), archiveSha256: sha256(compressed) };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
