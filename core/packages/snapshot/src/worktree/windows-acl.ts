import { spawn, type ChildProcessByStdio } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { WorktreeError } from "./types.ts";
import { loadedWorktreeVerifier } from "../../../storage/src/windows-privacy.ts";

// Windows PowerShell ships with Windows. Use the .NET Framework ACL API directly so no
// provider, user profile, localized account name, or shell interpolation is involved.
const INSPECT = String.raw`
$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$user = $identity.User.Value
if (!$user) { exit 1 }
$administrators = 'S-1-5-32-544'
$principal = [System.Security.Principal.WindowsPrincipal]::new($identity)
$administrativeDefault = ($identity.Owner.Value -eq $administrators) -and $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
$fullControl = [int][System.Security.AccessControl.FileSystemRights]::FullControl
# SYSTEM, built-in Administrators, and OWNER RIGHTS have authority over the owning account.
$trusted = @($user, 'S-1-5-18', $administrators, 'S-1-3-4')
function Read-DirectoryStatus([string] $name) {
    $directory = [System.IO.DirectoryInfo]::new($name)
    if (!$directory.Exists -or ($directory.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { return 'path' }
    $acl = $directory.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Owner, Access')
    $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $administrativeOwner = $administrativeDefault -and ($descriptor.Owner.Value -eq $administrators)
    if (!$descriptor.Owner -or ($descriptor.Owner.Value -ne $user -and !$administrativeOwner)) { return 'owner' }
    $dacl = $descriptor.DiscretionaryAcl
    $daclPresent = [int]$descriptor.ControlFlags -band [int][System.Security.AccessControl.ControlFlags]::DiscretionaryAclPresent
    if ($null -eq $dacl -or !$daclPresent) { return 'descriptor' }
    $userControl = $false
    for ($index = 0; $index -lt $dacl.Count; $index++) {
        $ace = $dacl[$index]
        if ($ace.AceType -eq 'AccessDenied') { continue }
        if ($ace.AceType -ne 'AccessAllowed') { return 'descriptor' }
        $sid = $ace.SecurityIdentifier.Value
        $inheritOnly = [int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::InheritOnly
        # This placeholder is replaced by the new object's owner when inherited.
        if ($sid -eq 'S-1-3-0' -and $inheritOnly) { continue }
        if ($ace.AccessMask -ne 0 -and $sid -notin $trusted) { return 'access' }
        if ($sid -eq $user -and !$inheritOnly -and (($ace.AccessMask -band $fullControl) -eq $fullControl)) { $userControl = $true }
    }
    # An elevated token can create files owned by Administrators. Its user must still have a
    # full-control grant on the directory itself, independent of membership in that group.
    if ($administrativeOwner -and !$userControl) { return 'account' }
    return 'ok'
}
while ($null -ne ($line = [Console]::ReadLine())) {
    try {
        $status = 'ok'
        foreach ($item in $line.Split(',')) {
            $name = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($item))
            $status = Read-DirectoryStatus $name
            if ($status -ne 'ok') { break }
        }
        [Console]::WriteLine($status)
    } catch {
        [Console]::WriteLine('read:' + $_.InvocationInfo.ScriptLineNumber + ':' + $_.Exception.GetType().Name)
    }
}
`;

const failures = new Map([
  ["path", "is missing, linked or changed"],
  ["owner", "is not owned by the current Windows user"],
  ["account", "has an administrative owner without a full-control grant to the current Windows user"],
  ["descriptor", "has a missing or unsupported Windows ACL"],
  ["access", "grants access to another Windows principal"],
  ["read", "has a Windows ACL that could not be read"],
  ["helper", "could not be checked by the Windows ACL verifier"],
]);
const readFailure = /^read:(\d{1,3}):([A-Za-z]{1,48})$/;
const unsafe = (reason: string) => {
  const detail = readFailure.exec(reason);
  const message = detail ? `${failures.get("read")} (${detail[2]} at verifier line ${detail[1]})` : failures.get(reason) ?? failures.get("helper");
  return new WorktreeError("unsafe", `The managed Windows directory ${message}.`);
};

async function identity(file: string) {
  try {
    const stat = await lstat(file, { bigint: true });
    if (stat.isDirectory() && !stat.isSymbolicLink() && await realpath(file) === file) return { device: stat.dev, inode: stat.ino };
  } catch { /* Filesystem errors are reported without exposing paths. */ }
  throw unsafe("path");
}

/** Select the verifier once. Both read the owner and DACL on every request.
 * A native refusal or error never retries through PowerShell. */
export class WindowsDirectoryAcl {
  readonly #native = loadedWorktreeVerifier();
  #child: ChildProcessByStdio<Writable, Readable, null> | undefined;
  #reply: ((status: string) => void) | undefined;
  #tail: Promise<void> = Promise.resolve();

  /** Exercise the system ACL reader on the already claimed Core directory.
   * A refusal aborts preparation. A success never authorizes a later open. */
  async preload(directory: string): Promise<void> {
    const status = await this.#inspect([directory]).catch(() => "helper");
    if (status !== "ok") throw unsafe(status);
  }

  verify(files: readonly string[]): Promise<void> {
    const result = this.#tail.then(() => this.#verify(files));
    // A failed check cannot satisfy a later request. Each request reads its own current ACL.
    this.#tail = result.catch(() => {});
    return result;
  }

  async #verify(files: readonly string[]): Promise<void> {
    const before = await Promise.all(files.map(identity));
    const status = await this.#inspect(files).catch(() => "helper");
    if (status !== "ok") throw unsafe(status);
    const after = await Promise.all(files.map(identity));
    if (after.some(({ device, inode }, index) => device !== before[index]?.device || inode !== before[index]?.inode)) throw unsafe("path");
  }

  #start(): ChildProcessByStdio<Writable, Readable, null> {
    const root = process.env.SystemRoot;
    if (!root || !path.isAbsolute(root)) throw unsafe("helper");
    const system = path.join(root, "System32");
    const child = spawn(path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(INSPECT, "utf16le").toString("base64")], {
      cwd: system, env: { SystemRoot: root }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.#child = child;
    const failed = () => { if (this.#child === child) this.close(); };
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    lines.on("close", failed);
    lines.on("line", line => {
      if (this.#child !== child) return;
      if (!this.#reply || (line !== "ok" && !failures.has(line) && !readFailure.test(line))) this.close();
      else this.#reply(line);
    });
    return child;
  }

  async #inspect(files: readonly string[]): Promise<string> {
    // Even when Git reads overlap, the helper handles one request and reply at a time.
    if (this.#reply || files.length === 0) return "helper";
    if (this.#native) {
      const deadline = performance.now() + 5_000;
      for (const file of files) {
        const status = this.#native(file);
        if (performance.now() >= deadline) return "helper";
        if (status !== "ok") return status;
      }
      return "ok";
    }
    const child = this.#child ?? this.#start();
    return new Promise(resolve => {
      const timeout = setTimeout(() => this.close(), 5_000);
      this.#reply = status => {
        clearTimeout(timeout);
        this.#reply = undefined;
        resolve(status);
      };
      child.stdin.write(files.map(file => Buffer.from(file).toString("base64")).join(",") + "\n");
    });
  }

  close(): void {
    const child = this.#child;
    this.#child = undefined;
    this.#reply?.("helper");
    child?.stdin.destroy();
    child?.kill();
  }
}
