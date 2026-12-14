import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { readBytes, smallFile } from "./files.ts";
import { WorktreeError } from "./types.ts";

export const digest = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
export class IndexLease {
  readonly original: Buffer;
  readonly #index: string;
  readonly #nonce: string;
  #released = false;
  private constructor(index: string, nonce: string, original: Buffer) { this.#index = index; this.#nonce = nonce; this.original = original; }

  static async acquire(index: string, expectedHash: string): Promise<IndexLease> {
    if (await realpath(path.dirname(index)) !== path.dirname(index)) throw new WorktreeError("unsafe", "The Git index directory is linked.");
    const nonce = randomBytes(16).toString("hex"), lock = `${index}.lock`;
    let handle;
    try { handle = await open(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
    catch { throw new WorktreeError("conflict", "Another Git operation owns the index; retry after it finishes."); }
    try {
      await handle.writeFile(nonce); await handle.sync();
      const original = await readBytes(index);
      if (digest(original) !== expectedHash) throw new WorktreeError("conflict", "The Git index changed since review.");
      return new IndexLease(index, nonce, original);
    } catch (error: unknown) {
      if (await smallFile(lock, 4096).catch(() => null) === nonce) await unlink(lock);
      throw error;
    } finally { await handle.close(); }
  }

  async #assert(): Promise<void> {
    if (this.#released || (await smallFile(`${this.#index}.lock`, 4096)) !== this.#nonce || await realpath(path.dirname(this.#index)) !== path.dirname(this.#index)) throw new WorktreeError("unsafe", "The Git index lock ownership changed.");
  }
  async publish(bytes: Buffer): Promise<void> {
    await this.#assert();
    const stat = await lstat(this.#index);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new WorktreeError("unsafe", "The Git index path changed.");
    const file = path.join(path.dirname(this.#index), `.mermaide-index-${randomBytes(16).toString("hex")}.tmp`);
    const handle = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, stat.mode & 0o777);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    try { await this.#assert(); await rename(file, this.#index); }
    finally { await unlink(file).catch((error: unknown) => { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }); }
  }
  async release(): Promise<void> { if (this.#released) return; await this.#assert(); await unlink(`${this.#index}.lock`); this.#released = true; }
}
