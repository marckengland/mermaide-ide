// SPDX-License-Identifier: Apache-2.0
// Native Windows CI only. This probe uses the production guardian, job, token,
// ACLs and private desktop. It never runs a user command or changes Core's launcher.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOfflineGuardian } from "../core/packages/cli/src/external/windows-offline.ts";
import { ensureWindowsPrivateDirectory, windowsPrivacy, writeWindowsPrivateFile } from "../core/packages/storage/src/windows-privacy.ts";

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Expected Windows x64.");
const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "acp-loader-")));
try {
  const source = new URL("./test/fixtures/windows-acp-loader.c", import.meta.url);
  copyFileSync(source, join(directory, "loader.c"));
  const compiler = [
    "$ErrorActionPreference = 'Stop'",
    "$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\\Installer\\vswhere.exe'",
    "$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath",
    "& (Join-Path $vs 'Common7\\Tools\\Launch-VsDevShell.ps1') -Arch amd64 -HostArch amd64 -SkipAutomaticLocation",
    "& cl.exe /nologo /O1 /W4 /TC /c loader.c",
    "if ($LASTEXITCODE) { exit $LASTEXITCODE }",
    "& link.exe /nologo /NODEFAULTLIB /ENTRY:entry /SUBSYSTEM:CONSOLE /out:console.exe loader.obj kernel32.lib",
    "if ($LASTEXITCODE) { exit $LASTEXITCODE }",
    "& link.exe /nologo /NODEFAULTLIB /ENTRY:entry /SUBSYSTEM:WINDOWS /out:windows.exe loader.obj kernel32.lib",
    "exit $LASTEXITCODE",
  ].join("\n");
  execFileSync("powershell.exe", ["-NonInteractive", "-NoProfile", "-Command", compiler], { cwd: directory, stdio: "inherit" });
  // Same code and isolation, different Windows console initialization.
  for (const subsystem of ["console", "windows"]) {
    try {
      await probe(subsystem, source);
      console.log(subsystem + " ACP DLL initialization, scratch write, Winsock refusal (10107) and system RNG passed.");
    } catch (error) {
      console.error(subsystem + " ACP loader failed", error.message);
      process.exitCode = 1;
    }
  }
} finally { rmSync(directory, { recursive: true, force: true }); }

async function probe(subsystem, source) {
  const root = join(directory, randomUUID());
  ensureWindowsPrivateDirectory(join(root, "work"));
  writeWindowsPrivateFile(join(root, "node.exe"), readFileSync(join(directory, subsystem + ".exe")));
  writeWindowsPrivateFile(join(root, "peer.mjs"), "");
  const binding = windowsPrivacy(), profile = binding.createAcpProfile(root);
  try {
    const guardian = startOfflineGuardian(root, () => {});
    guardian.child.stdin.end();
    guardian.child.stdout.resume();
    guardian.child.stderr.resume();
    await guardian.closed;
    if (guardian.child.exitCode !== 0) {
      const detail = guardian.problem() ?? "ACP guardian exited";
      const code = Number(detail.match(/^ACP process exit \(Windows error (\d+)\)$/)?.[1]);
      const stages = [...readFileSync(source, "utf8").matchAll(/L"([a-z0-9_]+\.dll)"/g)].map(match => match[1]);
      stages.push("scratch creation", "scratch write", "unexpected console attachment", "Winsock export", "WSAStartup", "BCrypt export", "BCryptGenRandom");
      const stage = stages[(code >>> 16) - 1];
      if (!stage) throw new Error(detail);
      throw new Error("Offline ACP loader failed at " + stage + " (Windows error " + (code & 65535) + ")");
    }
    if (readFileSync(join(root, "work", "loader.txt"), "utf8") !== "ok") throw new Error("Offline ACP loader has no write receipt.");
  } finally { binding.closeAcpProfile(profile); }
}
