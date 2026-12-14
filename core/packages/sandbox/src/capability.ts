// Whether this machine can sandbox (R10.10), and why not when it can't. Probed once per Core:
// macOS needs /usr/bin/sandbox-exec and the right to apply a profile (a Core that's already
// sandboxed can't); Linux needs bubblewrap, unprivileged user namespaces (Ubuntu 24.04's
// AppArmor restriction or a container without them fails the probe), and an architecture the
// seccomp program is written for. On Linux, Landlock is probed too (landlock.ts): without it
// the sandbox still runs on bubblewrap and seccomp, and the status says which layer is off.
// SPDX-License-Identifier: Apache-2.0
import { execFile, spawn } from "node:child_process";
import { accessSync, closeSync, constants, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectLandlock, type Landlock } from "./landlock.ts";
import { SEATBELT_EXECUTABLE } from "./seatbelt.ts";
import { seccompBytes, type SeccompArch } from "./seccomp.ts";

export type SandboxMechanism = "seatbelt" | "bubblewrap";
export type SandboxOffReason = "disabled" | "windows" | "platform_unsupported" | "arch_unsupported" | "sandbox_exec_missing" | "sandbox_exec_failed" | "bwrap_missing" | "bwrap_failed";

export type Capability =
  | { readonly available: true; readonly mechanism: "seatbelt"; readonly executable: string }
  | { readonly available: true; readonly mechanism: "bubblewrap"; readonly executable: string; readonly arch: SeccompArch; readonly landlock: Landlock }
  | { readonly available: false; readonly reason: SandboxOffReason; readonly detail: string | null };

export interface DetectOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  /** Reads MERMAIDE_SANDBOX (`off` disables it), MERMAIDE_BWRAP, MERMAIDE_LANDLOCK (`off`), MERMAIDE_LANDLOCK_HELPER, and PATH. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** bubblewrap: MERMAIDE_BWRAP, then the usual system locations, then PATH. */
export function findBwrap(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const candidates = [env.MERMAIDE_BWRAP, "/usr/bin/bwrap", "/usr/local/bin/bwrap", ...(env.PATH ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, "bwrap"))];
  return candidates.find((file): file is string => file !== undefined && file !== "" && isExecutable(file));
}

function probe(file: string, args: readonly string[]): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, env: { PATH: "/usr/bin:/bin" } }, (error, _stdout, stderr) => {
      if (!error) return resolve({ ok: true });
      const first = String(stderr).trim().split("\n")[0] ?? "";
      resolve({ ok: false, detail: (first || error.message).slice(0, 300) });
    });
  });
}

/**
 * bubblewrap with the seccomp filter every sandboxed process gets, on fd 3 as in Sandbox.wrap.
 * Where no filter can be installed (Docker Desktop's Rosetta for x86_64 on Apple silicon answers
 * PR_SET_SECCOMP with EINVAL), every sandboxed command would fail, so the sandbox is off instead.
 */
function probeWithSeccomp(file: string, args: readonly string[], arch: SeccompArch): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  return new Promise((resolve) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mermaide-probe-"));
    const filter = path.join(dir, "seccomp.bpf");
    let fd: number | undefined;
    const done = (result: { readonly ok: true } | { readonly ok: false; readonly detail: string }) => {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
      rmSync(dir, { recursive: true, force: true });
      resolve(result);
    };
    try {
      writeFileSync(filter, seccompBytes(arch), { mode: 0o400 });
      fd = openSync(filter, "r");
    } catch (error) {
      done({ ok: false, detail: `the seccomp filter couldn't be written: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) });
      return;
    }
    const child = spawn(file, [...args, "--seccomp", "3", "--", "/bin/true"], { stdio: ["ignore", "ignore", "pipe", fd], timeout: 10_000, env: { PATH: "/usr/bin:/bin" } });
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => done({ ok: false, detail: error.message.slice(0, 300) }));
    child.on("close", (code, signal) => {
      if (code === 0) return done({ ok: true });
      const first = stderr.trim().split("\n")[0] ?? "";
      done({ ok: false, detail: (first || `bwrap with the seccomp filter exited with ${code ?? signal}`).slice(0, 300) });
    });
  });
}
/** The namespaces every sandboxed process gets, as bubblewrap's probe checks them. */
const BWRAP_PROBE = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--unshare-net", "--proc", "/proc", "--cap-drop", "ALL"];

export async function detectCapability(options: DetectOptions = {}): Promise<Capability> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (env.MERMAIDE_SANDBOX === "off") return { available: false, reason: "disabled", detail: "MERMAIDE_SANDBOX=off" };
  if (platform === "win32") return { available: false, reason: "windows", detail: null };
  if (platform === "darwin") {
    if (!isExecutable(SEATBELT_EXECUTABLE)) return { available: false, reason: "sandbox_exec_missing", detail: null };
    const tried = await probe(SEATBELT_EXECUTABLE, ["-p", "(version 1)(allow default)", "/usr/bin/true"]);
    return tried.ok ? { available: true, mechanism: "seatbelt", executable: SEATBELT_EXECUTABLE } : { available: false, reason: "sandbox_exec_failed", detail: tried.detail };
  }
  if (platform === "linux") {
    const arch = options.arch ?? process.arch;
    if (arch !== "x64" && arch !== "arm64") return { available: false, reason: "arch_unsupported", detail: arch };
    const bwrap = findBwrap(env);
    if (!bwrap) return { available: false, reason: "bwrap_missing", detail: null };
    const tried = await probe(bwrap, [...BWRAP_PROBE, "--", "/bin/true"]);
    if (!tried.ok) return { available: false, reason: "bwrap_failed", detail: tried.detail };
    const filtered = await probeWithSeccomp(bwrap, BWRAP_PROBE, arch);
    if (!filtered.ok) return { available: false, reason: "bwrap_failed", detail: filtered.detail };
    const landlock = await detectLandlock({ env, arch, bwrap, bwrapProbe: BWRAP_PROBE });
    return { available: true, mechanism: "bubblewrap", executable: bwrap, arch, landlock };
  }
  return { available: false, reason: "platform_unsupported", detail: platform };
}
