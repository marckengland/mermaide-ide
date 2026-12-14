// Paths as the file tools see them. The model names a file relative to the workspace root (or
// absolute); the permission policy decides whether a path outside the workspace may be read
// (`external_directory`), and the hard floors deny writes outside it. The tools check again
// themselves, through symlinks, so a write never lands outside the workspace.
import { lstat, readlink } from "node:fs/promises";
import path from "node:path";
import { canonicalPath, isInside, pathBelow } from "@mermaide/policy";

export class Workspace {
  /** The workspace root, canonical (`canonicalPath`: symlinks and short names resolved). */
  readonly root: string;

  constructor(root: string) {
    this.root = canonicalPath(root);
  }

  /** An absolute path for what the model wrote: relative paths are taken from the root. */
  resolve(target: string): string {
    return path.resolve(this.root, target);
  }

  /** Workspace-relative ("/"-separated, "" for the root) when an absolute path is below the root as written, however it spells the root. */
  relative(candidate: string): string | undefined {
    return pathBelow(this.root, candidate);
  }

  /** Whether an absolute path is the root or inside it (as written: see `relative`). */
  contains(candidate: string, options: { readonly allowRoot?: boolean } = {}): boolean {
    const rel = this.relative(candidate);
    return rel === undefined ? false : rel !== "" || options.allowRoot === true;
  }

  /** Workspace-relative with forward slashes, or the absolute path when it's outside. */
  display(absolute: string): string {
    const rel = this.relative(absolute);
    return rel === undefined ? absolute : rel || ".";
  }

  /**
   * Where a write to `target` would land, or null when that's outside the workspace: the target
   * itself, its folder (resolved through symlinks), and a symlink at the target must all be inside.
   */
  async writable(target: string): Promise<string | null> {
    const absolute = this.resolve(target);
    if (!this.contains(absolute) || !isInside(this.root, path.dirname(absolute))) return null;
    // A symlink is written through, even a dangling one: follow it, and its target must pass too.
    let current = absolute;
    for (let hops = 0; hops < 40; hops += 1) {
      const info = await lstat(current).catch(() => undefined);
      if (!info?.isSymbolicLink()) return absolute;
      current = path.resolve(path.dirname(current), await readlink(current));
      if (!this.contains(current) || !isInside(this.root, path.dirname(current))) return null;
    }
    return null;
  }
}

/** Clip text to `max` characters, marking the cut. */
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}… [${text.length - max} more characters]` : text);

/** Whether a buffer looks like binary data (a NUL byte in its first 8 KiB, as git decides). */
export const looksBinary = (data: Buffer): boolean => data.subarray(0, 8192).includes(0);
