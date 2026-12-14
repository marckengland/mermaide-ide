// Landlock, the Linux sandbox's second filesystem layer (design: "Sandbox", Linux row:
// bubblewrap namespaces + Landlock for the filesystem + seccomp). bubblewrap's mounts decide what
// the process sees; Landlock decides, in the kernel, what it may do with it, so a mistake in the
// mounts (or a way around them) still meets read-only everywhere but the writable roots, and no
// reads of credential stores. The rules are applied by native/landlock-helper.c, which bubblewrap
// starts inside the sandbox (Landlock forbids mounting, so it has to come after bubblewrap's
// setup) and which then execs the command.
//
// The helper is found once per Core and read into memory. Each sandboxed process gets its own
// copy in its private per-process folder, bound read-only into the sandbox, so a process that
// can write where the helper lives (Mermaide developing itself, with the helper in the
// workspace's core/dist) can't swap in another one for the next command.
// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalPath } from "@mermaide/policy";
import { expandStorePattern } from "./bwrap.ts";
import type { SandboxProfile } from "./profile.ts";

/** The helper's file name, next to mermaide.mjs in a built app. */
export const LANDLOCK_HELPER_NAME = "landlock-helper";
/** The oldest ABI used: ABI 1 denies every move of a file between folders, which breaks `mv` and git. */
export const LANDLOCK_MIN_ABI = 2;

export type LandlockOffReason = "disabled" | "helper_missing" | "kernel_unsupported" | "abi_too_old" | "helper_failed";

export type Landlock =
  | { readonly state: "on"; readonly abi: number; readonly helper: string; readonly bytes: Uint8Array }
  | { readonly state: "off"; readonly reason: LandlockOffReason; readonly detail: string | null };

/**
 * Where the helper may be, in order: MERMAIDE_LANDLOCK_HELPER when set (and then only there);
 * next to the running module (the bundled Core: <app>/core/landlock-helper); and, when running
 * from source, `core/dist/native/linux-<arch>/landlock-helper`, where `npm run build:core` puts it.
 */
export function landlockHelperCandidates(env: Readonly<Record<string, string | undefined>>, arch: string, moduleFile: string = fileURLToPath(import.meta.url)): string[] {
  if (env.MERMAIDE_LANDLOCK_HELPER) return [env.MERMAIDE_LANDLOCK_HELPER];
  const here = path.dirname(moduleFile);
  const candidates = [path.join(here, LANDLOCK_HELPER_NAME)];
  if (here.endsWith(path.join("packages", "sandbox", "src"))) candidates.push(path.resolve(here, "..", "..", "..", "dist", "native", `linux-${arch}`, LANDLOCK_HELPER_NAME));
  return candidates;
}

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

type Ran = { readonly ok: true; readonly stdout: string; readonly stderr: string } | { readonly ok: false; readonly detail: string };
function runProbe(file: string, args: readonly string[]): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, env: { PATH: "/usr/bin:/bin" } }, (error, stdout, stderr) => {
      if (!error) return resolve({ ok: true, stdout: String(stdout), stderr: String(stderr) });
      const first = String(stderr).trim().split("\n")[0] ?? "";
      resolve({ ok: false, detail: (first || error.message).slice(0, 300) });
    });
  });
}

/** What `landlock-helper --abi` printed, as a state (the helper and bytes are filled in later). */
export function classifyAbi(stdout: string, stderr: string): { readonly state: "abi"; readonly abi: number } | Extract<Landlock, { state: "off" }> {
  const abi = /^\s*(\d+)\s*$/.exec(stdout)?.[1];
  if (abi === undefined) return { state: "off", reason: "helper_failed", detail: `unexpected --abi output: ${JSON.stringify(stdout.slice(0, 80))}` };
  const version = Number(abi);
  const why = stderr.trim().split("\n")[0]?.replace(/^landlock-helper: /, "") || null;
  if (version === 0) return { state: "off", reason: "kernel_unsupported", detail: why };
  if (version < LANDLOCK_MIN_ABI) return { state: "off", reason: "abi_too_old", detail: `the kernel's Landlock ABI is ${version}; moving files between folders needs ABI ${LANDLOCK_MIN_ABI} (Linux 5.19)` };
  return { state: "abi", abi: version };
}

export interface DetectLandlockInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly arch: string;
  readonly bwrap: string;
  /** bubblewrap's namespace probe arguments, up to (not including) `--`. */
  readonly bwrapProbe: readonly string[];
}

/**
 * Whether Landlock can be applied here: the helper exists, the kernel has an ABI new enough,
 * and the helper really restricts itself inside bubblewrap's namespaces.
 */
export async function detectLandlock(input: DetectLandlockInput): Promise<Landlock> {
  if (input.env.MERMAIDE_LANDLOCK === "off") return { state: "off", reason: "disabled", detail: "MERMAIDE_LANDLOCK=off" };
  const candidates = landlockHelperCandidates(input.env, input.arch);
  const helper = candidates.find((file) => isExecutable(file));
  if (!helper) return { state: "off", reason: "helper_missing", detail: `not found: ${candidates.join(", ")}` };
  const abi = await runProbe(helper, ["--abi"]);
  if (!abi.ok) return { state: "off", reason: "helper_failed", detail: abi.detail };
  const classified = classifyAbi(abi.stdout, abi.stderr);
  if (classified.state === "off") return classified;
  const inside = await runProbe(input.bwrap, [...input.bwrapProbe, "--", helper, "--rw", "/tmp", "--", "/bin/true"]);
  if (!inside.ok) return { state: "off", reason: "helper_failed", detail: inside.detail };
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(helper);
  } catch (error) {
    return { state: "off", reason: "helper_failed", detail: error instanceof Error ? error.message : String(error) };
  }
  return { state: "on", abi: classified.abi, helper, bytes };
}

/** An existing path canonicalized; a missing one as given. */
const realOrSelf = (file: string): string => (existsSync(file) ? canonicalPath(file) : file);

/**
 * The helper's arguments for a profile, as the sandbox sees the filesystem: `--rw` for /tmp,
 * /var/tmp, the temp folders (all the private /tmp inside), and the writable roots bubblewrap
 * binds; `--deny` for the credential stores that exist and the excluded paths. The helper leaves
 * out a deny path inside a writable root (bubblewrap's masks cover those).
 */
export function landlockArgs(profile: SandboxProfile): string[] {
  const rw = new Set(["/tmp"]);
  if (existsSync("/var/tmp")) rw.add("/var/tmp");
  for (const root of profile.writable) if (existsSync(root.path)) rw.add(root.path);
  const deny = new Set<string>();
  for (const pattern of profile.denyRead.patterns) for (const store of expandStorePattern(profile.denyRead.home, pattern)) deny.add(realOrSelf(store));
  for (const excluded of profile.denyRead.paths) if (existsSync(excluded)) deny.add(realOrSelf(excluded));
  return [...[...rw].flatMap((root) => ["--rw", root]), ...[...deny].flatMap((file) => ["--deny", file])];
}
