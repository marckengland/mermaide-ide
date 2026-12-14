// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openai/codex@e72da2b53805894878023d01949a25a082e0a5cb codex-rs/linux-sandbox/src/bwrap.rs
//
// Modified by the Mermaide contributors: translated from Rust to TypeScript for Mermaide's one
// profile shape. Taken from bwrap.rs (`create_bwrap_flags`, `create_filesystem_args`, and the
// read-only subpath helpers): `--ro-bind / /` then `--dev /dev`, writable roots re-bound with
// `--bind`, read-only subpaths inside them re-bound with `--ro-bind`, a missing protected path
// blocked at its first missing component (an empty read-only file, or `--perms 555 --tmpfs`
// then `--remount-ro` for a folder) and recorded so it can be removed afterwards, an explicit
// `--unshare-user` (so root in a container still gets a user namespace), `--unshare-pid` with a
// fresh `--proc /proc`, `--unshare-ipc`, `--unshare-net`, `--chdir`, and `--cap-drop ALL`.
// Codex's current Linux pipeline (linux_run_main.rs) is bubblewrap for the filesystem and
// seccomp inside, with Landlock only as a legacy fallback; Mermaide adds Landlock back as a
// second filesystem layer (design.md's Linux row): the command runs under native/landlock-helper
// (landlock.ts), bound read-only into the private /tmp.
// Changed for Mermaide: no --new-session (the seccomp filter denies TIOCSTI and TIOCLINUX
// instead, so a shell under a PTY keeps its controlling terminal), UTS and cgroup namespaces
// unshared too, the seccomp program loaded with `--seccomp 3`, and a private /tmp.
// Added for Mermaide: the folders between a writable root and a read-only path are bound onto
// themselves (a folder holding a mount can be renamed, a mount point can't); credential stores
// that exist are masked (an empty file, or an empty read-only folder); /tmp and the temp
// folders become one private folder, and the user's runtime folder and container-engine
// sockets are masked, because seccomp can't filter connect() by path and a unix socket (tmux,
// D-Bus, Docker) is a way out of any sandbox; and the proxy's socket is bound read-only at a
// fixed path inside the private /tmp. Excluded paths (R38) are masked like credential stores,
// and their folders inside writable roots bound onto themselves so they can't be renamed away.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { canonicalPath, isSubpath } from "@mermaide/policy";
import type { SandboxProfile } from "./profile.ts";

/** Where each sandboxed process finds its copy of the Landlock helper (landlock.ts re-exports it). */
export const SANDBOX_LANDLOCK_HELPER = "/tmp/.mermaide-landlock-helper";

/** Where the egress proxy's socket appears inside the sandbox. */
export const SANDBOX_PROXY_SOCKET = "/tmp/.mermaide-proxy.sock";

/** Unix sockets that let a process act outside any sandbox. */
export const CONTAINER_SOCKETS = ["/var/run/docker.sock", "/run/docker.sock", "/run/podman/podman.sock", "/run/containerd/containerd.sock", "/run/buildkit/buildkitd.sock"];

/** A mount target bwrap creates on the host for a missing protected path; removed after the process ends if still empty. */
export interface SyntheticTarget {
  readonly path: string;
  readonly kind: "file" | "directory";
}

export interface BwrapInput {
  readonly profile: SandboxProfile;
  readonly argv: readonly string[];
  readonly cwd: string;
  /** A private folder on the host that becomes /tmp and every temp folder inside. */
  readonly privateTmp: string;
  /** An empty file on the host, bound over what must look empty. */
  readonly emptyFile: string;
  /** An unreadable file on the host, bound over an explicitly denied file. */
  readonly deniedFile: string;
  /** The egress proxy's unix socket on the host, when the profile has network access. */
  readonly proxySocket: string | null;
  /** The user's runtime folder (XDG_RUNTIME_DIR, or /run/user/<uid>). */
  readonly runtimeDir: string | null;
  /** This process's copy of the Landlock helper on the host, bound read-only at SANDBOX_LANDLOCK_HELPER; null when Landlock is off. */
  readonly landlockHelper: string | null;
}

/** Existing paths under `home` that a pattern names (`*` within a name, a trailing `/**` for the folder itself). */
export function expandStorePattern(home: string, pattern: string): string[] {
  const parts = pattern.replace(/\/\*\*$/, "").split("/");
  let current = [home];
  for (const part of parts) {
    const next: string[] = [];
    for (const dir of current) {
      if (!part.includes("*")) {
        const candidate = path.join(dir, part);
        if (lexists(candidate)) next.push(candidate);
        continue;
      }
      const regex = new RegExp(`^${part.split("*").map((piece) => piece.replace(/[\\^$.|?+()[\]{}]/g, "\\$&")).join("[^/]*")}$`);
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) if (regex.test(name)) next.push(path.join(dir, name));
    }
    current = next;
  }
  return current.filter((file) => !file.endsWith(".pub"));
}

function lexists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

const isDirectory = (target: string): boolean => {
  try {
    return lstatSync(target).isDirectory();
  } catch {
    return false;
  }
};

/** The first component of `target` below `root` that doesn't exist. */
function firstMissing(root: string, target: string): string | undefined {
  const parts = path.relative(root, target).split(path.sep);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (!lexists(current)) return current;
  }
  return undefined;
}

/** bwrap's arguments (after the executable), and the mount targets it will create on the host. */
export function bwrapArgs(input: BwrapInput): { readonly args: string[]; readonly synthetic: SyntheticTarget[] } {
  const { profile } = input;
  const args = ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev"];
  const synthetic: SyntheticTarget[] = [];
  // One private temp folder, wherever the process looks for temp.
  const temps = new Set(["/tmp", "/var/tmp", ...profile.writable.filter((root) => root.kind === "temp").map((root) => root.path)]);
  for (const temp of temps) if (temp === "/tmp" || existsSync(temp)) args.push("--bind", input.privateTmp, temp);
  for (const root of profile.writable) {
    if (root.kind === "temp" || !existsSync(root.path)) continue;
    args.push("--bind", root.path, root.path);
  }
  const rootOf = (file: string) => profile.writable.find((candidate) => candidate.kind !== "temp" && existsSync(candidate.path) && isSubpath(candidate.path, file));
  // A folder holding a read-only mount can still be renamed, taking the mount with it. Binding
  // each existing folder on the way onto itself makes it a mount point, which can't be renamed.
  const ancestors = new Set<string>();
  for (const file of [...profile.readOnly, ...profile.denyRead.paths]) {
    const root = rootOf(file);
    if (!root) continue;
    for (let dir = path.dirname(file); dir !== root.path && isSubpath(root.path, dir); dir = path.dirname(dir)) if (isDirectory(dir)) ancestors.add(dir);
  }
  for (const dir of [...ancestors].sort((a, b) => a.length - b.length)) args.push("--bind", dir, dir);
  for (const file of profile.readOnly) {
    const root = rootOf(file);
    if (!root) continue;
    const missing = firstMissing(root.path, file);
    if (missing !== undefined && synthetic.some((target) => target.path === missing)) continue;
    if (missing === undefined) {
      args.push("--ro-bind", file, file);
    } else if (missing === file) {
      args.push("--ro-bind", input.emptyFile, missing);
      synthetic.push({ path: missing, kind: "file" });
    } else {
      args.push("--perms", "555", "--tmpfs", missing, "--remount-ro", missing);
      synthetic.push({ path: missing, kind: "directory" });
    }
  }
  const masked = new Set<string>();
  const mask = (target: string, replacement = input.emptyFile) => {
    // Only what exists (a dangling link has nothing to mask).
    if (!existsSync(target)) return;
    const real = canonicalPath(target);
    if (masked.has(real)) return;
    masked.add(real);
    if (isDirectory(real)) args.push("--perms", "000", "--tmpfs", real, "--remount-ro", real);
    else args.push("--ro-bind", replacement, real);
  };
  for (const excluded of profile.denyRead.paths) mask(excluded, input.deniedFile);
  for (const pattern of profile.denyRead.patterns) for (const store of expandStorePattern(profile.denyRead.home, pattern)) mask(store);
  if (input.runtimeDir) mask(input.runtimeDir);
  for (const socket of CONTAINER_SOCKETS) mask(socket);
  if (input.proxySocket) args.push("--ro-bind", input.proxySocket, SANDBOX_PROXY_SOCKET);
  if (input.landlockHelper) args.push("--ro-bind", input.landlockHelper, SANDBOX_LANDLOCK_HELPER);
  args.push("--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--unshare-net", "--proc", "/proc", "--chdir", input.cwd, "--seccomp", "3", "--cap-drop", "ALL", "--", ...input.argv);
  return { args, synthetic };
}
