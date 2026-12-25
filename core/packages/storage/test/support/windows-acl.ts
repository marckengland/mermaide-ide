import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** Apply a disposable, deliberately unsafe ACL using the locale-independent Everyone SID. */
export function grantWindowsReadToEveryone(path: string): void {
  if (process.platform !== "win32" || !process.env.SystemRoot) throw new Error("Windows ACL fixture requires Windows.");
  execFileSync(join(process.env.SystemRoot, "System32", "icacls.exe"), [path, "/grant:r", "*S-1-1-0:(R)"], { stdio: "pipe", timeout: 2000, windowsHide: true });
}
export function revokeWindowsReadFromEveryone(path: string): void {
  if (process.platform !== "win32" || !process.env.SystemRoot) throw new Error("Windows ACL fixture requires Windows.");
  execFileSync(join(process.env.SystemRoot, "System32", "icacls.exe"), [path, "/remove:g", "*S-1-1-0"], { stdio: "pipe", timeout: 2000, windowsHide: true });
}
