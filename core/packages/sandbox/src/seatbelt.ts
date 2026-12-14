// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openai/codex@e72da2b53805894878023d01949a25a082e0a5cb codex-rs/sandboxing/src/seatbelt.rs
//
// Modified by the Mermaide contributors: translated from Rust to TypeScript, for Mermaide's one
// profile shape (full reads, scoped writes, proxy-only network). Taken from seatbelt.rs:
// - `create_seatbelt_command_args_with_profile`: the section order (base policy, reads, writes,
//   network, preferences, the xpc deny, deny-read rules, protected-ancestor denies last), the
//   `-D` parameters for paths, the root-anchor unlink deny for each writable root, the
//   ancestor unlink denies that stop a rename from carrying a read-only file out of its
//   carve-out, and the `(deny system-fcntl (fcntl-command 80 110))` for F_MAKECOMPRESSED and
//   F_TRANSFEREXTENTS, which change files through read-only descriptors;
// - `build_seatbelt_access_policy`: a writable root with read-only subpaths as `require-all`
//   of the root and `require-not` of each subpath, both `literal` and `subpath`, so a missing
//   protected path can't be created either;
// - `build_seatbelt_unreadable_glob_policy` / `seatbelt_regex_for_glob`: unreadable globs as
//   anchored regexes denied for reads and writes;
// - `dynamic_network_policy_for_network`: with a proxy, outbound traffic only to
//   `localhost:<port>`, followed by the network policy. Unlike Codex, no `*:53`: the proxy
//   resolves names, so the process never needs DNS.
// - `MACOS_PATH_TO_SEATBELT_EXECUTABLE`: only /usr/bin/sandbox-exec, never one from PATH.
// Added for Mermaide: excluded paths (R38) denied for reads and writes as `subpath`s passed as
// `-D` parameters, with unlink denies on their folders inside writable roots (as for read-only
// carve-outs), so a rename can't carry one out from under its rule; a create deny on protected ancestors that don't exist yet (so `.mermaide`
// can't be created as a symlink to somewhere writable), `.pub` files exempt from the credential
// denies (like the read floor), and writes to /dev/stdout, /dev/stderr, and /dev/fd/N.
import path from "node:path";
import { existsSync } from "node:fs";
import { canonicalPath, isSubpath } from "@mermaide/policy";
import type { SandboxProfile } from "./profile.ts";
import { SEATBELT_BASE_POLICY, SEATBELT_NETWORK_POLICY, SEATBELT_PREFERENCES_POLICY } from "./seatbelt-policies.ts";

export const SEATBELT_EXECUTABLE = "/usr/bin/sandbox-exec";

/** A path as a Seatbelt regex, anchored at the start (the caller adds the end). */
function escapeRegex(text: string): string {
  return text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
}

/** A glob relative to `root` as an anchored Seatbelt regex: `*` stays in one name, a trailing `/**` covers a folder and everything in it. */
export function seatbeltRegexForGlob(root: string, glob: string): string {
  const folder = glob.endsWith("/**");
  const body = (folder ? glob.slice(0, -3) : glob)
    .split("*")
    .map(escapeRegex)
    .join("[^/]*");
  return `^${escapeRegex(root.replace(/\/+$/, ""))}/${body}${folder ? "(/.*)?" : ""}$`;
}

const quote = (regex: string) => `#"${regex.replace(/"/g, '\\"')}"`;

export interface SeatbeltInput {
  readonly profile: SandboxProfile;
  /** The egress proxy's loopback port, when the profile has network access. */
  readonly proxyPort: number | null;
  readonly argv: readonly string[];
}

/** The arguments for `/usr/bin/sandbox-exec`: `-p <policy>`, `-D` parameters, `--`, then the command. */
export function seatbeltArgs(input: SeatbeltInput): string[] {
  const { profile } = input;
  const params: [string, string][] = [];
  const writeParts: string[] = [];
  const anchorDenies: string[] = [];
  const ancestors = new Map<string, boolean>();
  profile.writable.forEach((root, index) => {
    const key = `WRITABLE_ROOT_${index}`;
    params.push([key, root.path]);
    anchorDenies.push(`(deny file-write-unlink (require-all (literal (param "${key}")) (vnode-type DIRECTORY)))`);
    const inside = profile.readOnly.filter((file) => isSubpath(root.path, file) && file !== root.path);
    if (inside.length === 0) {
      writeParts.push(`(subpath (param "${key}"))`);
      return;
    }
    const parts = [`(subpath (param "${key}"))`];
    inside.forEach((file, excluded) => {
      const excludedKey = `${key}_RO_${excluded}`;
      params.push([excludedKey, file]);
      parts.push(`(require-not (literal (param "${excludedKey}")))`, `(require-not (subpath (param "${excludedKey}")))`);
      for (let ancestor = path.dirname(file); ancestor !== root.path && isSubpath(root.path, ancestor); ancestor = path.dirname(ancestor)) {
        ancestors.set(ancestor, existsSync(ancestor));
      }
    });
    writeParts.push(`(require-all ${parts.join(" ")})`);
  });

  const network =
    profile.network.kind === "proxy"
      ? input.proxyPort === null
        ? "" // No proxy to reach: fail closed.
        : `(allow network-outbound (remote ip "localhost:${input.proxyPort}"))\n${SEATBELT_NETWORK_POLICY}`
      : "";

  const homes = [...new Set([profile.denyRead.home, canonicalPath(profile.denyRead.home)])];
  const denyRead: string[] = [];
  for (const home of homes) {
    for (const pattern of profile.denyRead.patterns) {
      const filter = `(require-all (regex ${quote(seatbeltRegexForGlob(home, pattern))}) (require-not (regex #"\\.pub$")))`;
      denyRead.push(`(deny file-read* ${filter})`, `(deny file-write* ${filter})`);
      // Renaming a folder on the way to a store would move the store past its pattern.
      for (let ancestor = path.dirname(path.join(home, pattern.replace(/\/\*\*$/, ""))); ancestor !== home && isSubpath(home, ancestor); ancestor = path.dirname(ancestor)) {
        denyRead.push(`(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal ${JSON.stringify(ancestor)})))`);
      }
    }
  }

  profile.denyRead.paths.forEach((excluded, index) => {
    const key = `EXCLUDED_${index}`;
    params.push([key, excluded]);
    if (profile.gitHookSocket && excluded === path.dirname(profile.gitHookSocket)) {
      const socket = JSON.stringify(profile.gitHookSocket), parent = `(literal (param "${key}"))`;
      // Git hooks can inspect only their broker and its directory metadata, not enumerate peers.
      denyRead.push(`(deny file-read* (require-all (subpath (param "${key}")) (require-not (literal ${socket})) (require-not ${parent})))`, `(deny file-read-data ${parent})`, `(deny file-write* (subpath (param "${key}")))`);
    } else denyRead.push(`(deny file-read* (subpath (param "${key}")))`, `(deny file-write* (subpath (param "${key}")))`);
    const root = profile.writable.find((candidate) => isSubpath(candidate.path, excluded) && candidate.path !== excluded);
    if (!root) return;
    for (let ancestor = path.dirname(excluded); ancestor !== root.path && isSubpath(root.path, ancestor); ancestor = path.dirname(ancestor)) {
      if (!ancestors.has(ancestor)) ancestors.set(ancestor, true);
    }
  });

  const ancestorDenies: string[] = [];
  [...ancestors].forEach(([ancestor, exists], index) => {
    const key = `PROTECTED_ANCESTOR_${index}`;
    params.push([key, ancestor]);
    ancestorDenies.push(`(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal (param "${key}"))))`);
    if (!exists) ancestorDenies.push(`(deny file-write-create (literal (param "${key}")))`);
  });

  const restricted = profile.restricted;
  const readable = restricted?.readable.map((file, index) => {
    if (!path.isAbsolute(file) || /[\x00-\x1f\x7f]/.test(file)) throw new Error("Invalid restricted read path.");
    const key = `READABLE_${index}`; params.push([key, file]); return `(subpath (param "${key}"))`;
  }) ?? [];
  const metadata = new Set<string>();
  for (const file of restricted?.readable ?? []) for (let dir = path.dirname(file); ; dir = path.dirname(dir)) { metadata.add(dir); if (path.dirname(dir) === dir) break; }
  const executable = restricted?.executables.map((file, index) => {
    if (!path.isAbsolute(file) || /[\x00-\x1f\x7f]/.test(file)) throw new Error("Invalid restricted executable path.");
    const key = `EXECUTABLE_${index}`; params.push([key, file]); return `(literal (param "${key}"))`;
  }) ?? [];
  const sections = [
    restricted ? SEATBELT_BASE_POLICY.replace("(allow process-exec)", "").replace("(allow process-fork)", "") : SEATBELT_BASE_POLICY,
    restricted ? readable.length ? `(allow file-read* ${readable.join(" ")})` : "" : "; allow read-only file operations\n(allow file-read*)",
    restricted && metadata.size ? `(allow file-read-metadata ${[...metadata].map(file => `(literal ${JSON.stringify(file)})`).join(" ")})` : "",
    // Node/dyld reads the root directory during startup. This grants no descendants.
    restricted ? '(allow file-read-data (literal "/"))' : "",
    restricted && executable.length ? `(allow process-exec ${executable.join(" ")})` : "",
    writeParts.length > 0 ? `(allow file-write*\n${writeParts.join(" ")}\n)` : "",
    ...anchorDenies,
    '(allow file-write-data (literal "/dev/stdout") (literal "/dev/stderr") (regex #"^/dev/fd/[0-9]+$"))',
    network,
    ...(profile.gitHookSocket === undefined ? [] : [`(allow network-outbound (remote unix-socket (path-literal ${JSON.stringify(profile.gitHookSocket)})))`]),
    // macOS "localhost" includes this machine's interface addresses. The explicit grant discloses LAN listeners.
    ...(profile.localIPC ? ['(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))'] : []),
    restricted ? "" : SEATBELT_PREFERENCES_POLICY,
    '(deny mach-lookup (xpc-service-name-prefix ""))',
    ...(profile.browserIPC ? [
      '(allow mach-register (global-name (param "MERMAIDE_BROWSER_SERVICE")))',
      '(allow mach-lookup (global-name (param "MERMAIDE_BROWSER_SERVICE")))',
    ] : []),
    ...[...new Set(denyRead)],
    ...ancestorDenies,
    "(deny system-fcntl (fcntl-command 80 110))",
  ].filter((section) => section !== "");
  if (profile.browserIPC) params.push(["MERMAIDE_BROWSER_SERVICE", "__MERMAIDE_BROWSER_SERVICE__"]);
  return ["-p", sections.join("\n"), ...params.map(([key, value]) => `-D${key}=${value}`), "--", ...input.argv];
}
