// What a sandboxed process may touch (R10.4; design: "Sandbox"), built from the same hard-floor
// context the permission policy uses, so the policy and the sandbox agree on "outside":
//
// - read: the whole system, except the credential stores (policy/floors.ts CREDENTIAL_STORES)
//   and the workspace's excluded files (R38: `.mermaideignore` and connector exclusion files);
// - write: the workspace, its Mermaide worktrees, the temp folders, and a few content-addressed
//   package caches, but never Mermaide's own permissions.yaml and lock.json;
// - network: none, or only the listed hosts through the egress proxy.
// SPDX-License-Identifier: Apache-2.0
import path from "node:path";
import { canonicalPath, CREDENTIAL_STORES, type FloorContext, isSubpath } from "@mermaide/policy";

export type WritableKind = "workspace" | "worktree" | "temp" | "cache";

export interface WritableRoot {
  /** A real path (symlinks resolved as far as the path exists). */
  readonly path: string;
  readonly kind: WritableKind;
}

export type NetworkAccess = { readonly kind: "none" } | { readonly kind: "proxy"; readonly allow: readonly [string, ...string[]] };

export interface SandboxProfile {
  /** Narrow plugin profiles. Unsupported OS mechanisms must refuse them. */
  readonly restricted?: { readonly readable: readonly string[]; readonly executables: readonly string[] };
  /** Research-only Chromium startup IPC. The private launcher binds its exact PID before exec. */
  readonly browserIPC?: boolean;
  /** Host-only, trigger-scoped Git broker; never a bearer broker or a TCP grant. */
  readonly gitHookSocket?: string;
  /** Explicitly reviewed local agent servers. Unsupported mechanisms refuse this capability. */
  readonly localIPC?: boolean;
  readonly writable: readonly WritableRoot[];
  /** Paths inside writable roots that stay read-only, whether or not they exist yet. */
  readonly readOnly: readonly string[];
  /**
   * Credential stores: `patterns` are relative to `home` (`*` within a name, a trailing `/**` for
   * a folder; `.pub` files are exempt). `paths` are excluded files and folders (R38; absolute real
   * paths, a folder standing for everything in it): no reads or writes, and no renames that
   * would carry them out of their rule.
   */
  readonly denyRead: { readonly home: string; readonly patterns: readonly string[]; readonly paths: readonly string[] };
  readonly network: NetworkAccess;
}

/**
 * Package caches that verify what they hold by content hash (npm's cacache, pip's HTTP and wheel
 * caches, Yarn's and pnpm's stores). Caches that hold code which later runs unverified outside
 * the sandbox (`~/.npm/_npx`, Go's build cache, Cargo's extracted sources) stay read-only.
 */
export function toolCaches(home: string, platform: NodeJS.Platform = process.platform): string[] {
  const shared = [".npm/_cacache", ".npm/_logs"];
  const perOs = platform === "darwin" ? ["Library/Caches/pip", "Library/Caches/Yarn", "Library/pnpm/store"] : [".cache/pip", ".cache/yarn", ".local/share/pnpm/store"];
  return [...shared, ...perOs].map((relative) => path.join(home, relative));
}

export interface ProfileOptions {
  /** Hosts reachable through the egress proxy (`parseHostRules` syntax). Empty or absent: no network. */
  readonly network?: readonly string[];
  /** Include the package caches (default true). */
  readonly toolCaches?: boolean;
  readonly platform?: NodeJS.Platform;
  /** Excluded files and folders to deny (the policy's `Exclusion.excludedPaths()`). */
  readonly excluded?: readonly string[];
}

/** The sandbox profile for a workspace's floor context. */
export function profileFromFloors(floors: FloorContext, options: ProfileOptions = {}): SandboxProfile {
  const writable: WritableRoot[] = [];
  const seen = new Set<string>();
  const add = (target: string, kind: WritableKind) => {
    const real = canonicalPath(target);
    if (seen.has(real)) return;
    seen.add(real);
    writable.push({ path: real, kind });
  };
  add(floors.workspace, "workspace");
  for (const root of floors.worktreeRoots) add(root, "worktree");
  for (const dir of floors.tempDirs) add(dir, "temp");
  if (options.toolCaches !== false) for (const cache of toolCaches(floors.home, options.platform)) add(cache, "cache");
  const readOnly = [...new Set(floors.protectedFiles.map((file) => canonicalPath(file)))].filter((file) => writable.some((root) => isSubpath(root.path, file)));
  const [first, ...rest] = options.network ?? [];
  return {
    writable,
    readOnly,
    denyRead: { home: floors.home, patterns: CREDENTIAL_STORES, paths: [...new Set((options.excluded ?? []).map((file) => canonicalPath(file)))] },
    network: first === undefined ? { kind: "none" } : { kind: "proxy", allow: [first, ...rest] },
  };
}
