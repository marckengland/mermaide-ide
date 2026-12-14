// Path helpers: the one place Mermaide canonicalizes a path and decides whether it's inside a
// folder. Every containment check (the policy's workspace and worktree roots, the tools,
// steering, specs, the sandbox profile, exclusion, checkpoints, project setup) goes through these,
// so both sides of a comparison are always canonicalized the same way.
//
// One file has many spellings: `/var/…` is `/private/var/…` on macOS, `C:\Users\RUNNER~1\…` (an
// 8.3 short name) is `C:\Users\runneradmin\…` on Windows, `/Users/Me` is `/users/me` on a
// case-insensitive volume, and a symlink names its target. `fs.realpathSync` (the JS version)
// keeps short names; `fs.realpathSync.native` expands them, so it's the canonical form here.
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

/** Whether paths compare case-insensitively: macOS and Windows, whose default file systems ignore case (git's `core.ignorecase`). */
export const FOLD_CASE = process.platform === "darwin" || process.platform === "win32";

export interface PathOptions {
  /** The path flavor (`path.win32` in tests on another OS). Defaults to the platform's. */
  readonly path?: path.PlatformPath;
  /** Resolves an existing path. Defaults to `fs.realpathSync.native`. */
  readonly realpath?: (target: string) => string;
  /** Whether to compare case-insensitively. Defaults to `FOLD_CASE`. */
  readonly foldCase?: boolean;
}

const nativeRealpath = (target: string): string => realpathSync.native(target);

/**
 * `target` canonicalized: absolute, symlinks and 8.3 short names resolved, in the on-disk case.
 * A path that doesn't exist yet resolves through its nearest existing ancestor, with the rest
 * appended, so a new file resolves through the folders it will land in. `..` after a symlink
 * goes up from where the link points, as the OS would; nothing is normalized away first.
 */
export function canonicalPath(target: string, options: PathOptions = {}): string {
  const p = options.path ?? path;
  const realpath = options.realpath ?? nativeRealpath;
  let current = p.isAbsolute(target) ? target : `${p.resolve()}${p.sep}${target}`;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpath(current);
      return tail.length === 0 ? real : p.join(real, ...tail.reverse());
    } catch {
      const parent = p.dirname(current);
      if (parent === current) return p.resolve(target);
      tail.push(p.basename(current));
      current = parent;
    }
  }
}

/**
 * `target` relative to `root` ("/"-separated, "" for the root itself) when it's the root or
 * inside it, compared as written (no file system access), else undefined. Separator-safe
 * (`/ws-other` isn't in `/ws`, and a file named `..x` is), case-insensitive where the file
 * system is, and a different drive or UNC share is never inside.
 */
export function lexicalRelative(root: string, target: string, options: PathOptions = {}): string | undefined {
  const p = options.path ?? path;
  const fold = options.foldCase ?? FOLD_CASE;
  const r = p.resolve(root);
  const t = p.resolve(target);
  const rel = fold ? p.relative(r.toLowerCase(), t.toLowerCase()) : p.relative(r, t);
  if (rel === "") return "";
  if (p.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${p.sep}`)) return undefined;
  // The target's own spelling of the part below the root (folding may change string lengths).
  const depth = rel.split(p.sep).length;
  return t.split(p.sep).slice(-depth).join("/");
}

/** Whether `child` is `parent` or inside it, compared as written (see `lexicalRelative`). For paths that are already canonical. */
export function isSubpath(parent: string, child: string, options: PathOptions = {}): boolean {
  return lexicalRelative(parent, child, options) !== undefined;
}

/**
 * Where `target` lands relative to `root` ("/"-separated, "" for the root itself), both
 * canonicalized, or undefined when it lands outside. A symlink inside the root that leads out is
 * outside; a spelling of the root through an alias (`/var`, `RUNNER~1`, another case) is inside.
 */
export function relativeInside(root: string, target: string, options: PathOptions = {}): string | undefined {
  return lexicalRelative(canonicalPath(root, options), canonicalPath(target, options), options);
}

/** Whether `target` is `root` or lands inside it, both canonicalized (see `relativeInside`). */
export function isInside(root: string, target: string, options: PathOptions = {}): boolean {
  return relativeInside(root, target, options) !== undefined;
}

/**
 * `target` as written below `root` ("/"-separated, "" for the root itself), or undefined: the
 * root may be spelled any way (an alias, a short name, another case), but symlinks below it are
 * kept as written, so `link/.env` stays `link/.env`. Use `relativeInside` for where it lands.
 */
export function pathBelow(root: string, target: string, options: PathOptions = {}): string | undefined {
  const direct = lexicalRelative(root, target, options);
  if (direct !== undefined) return direct;
  const canonicalRoot = canonicalPath(root, options);
  const viaRoot = lexicalRelative(canonicalRoot, target, options);
  if (viaRoot !== undefined) return viaRoot;
  // The target names the root through an alias: find the ancestor that is the root.
  const p = options.path ?? path;
  const realpath = options.realpath ?? nativeRealpath;
  let current = p.resolve(target);
  const tail: string[] = [];
  for (;;) {
    let real: string | undefined;
    try {
      real = realpath(current);
    } catch {
      // A missing folder isn't the root (unless the root is missing too, handled above).
    }
    if (real !== undefined && lexicalRelative(canonicalRoot, real, options) === "") return tail.reverse().join("/");
    const parent = p.dirname(current);
    if (parent === current) return undefined;
    tail.push(p.basename(current));
    current = parent;
  }
}

/** Whether a path exists, without following a final symlink. */
export function lexists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}
