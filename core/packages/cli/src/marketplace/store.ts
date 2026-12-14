import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync, renameSync, unlinkSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PackageCapabilities, MarketplaceId } from "@mermaide/protocol";
import { privateDirectory } from "../plugins/package.ts";
import { readRegistryFile } from "../registry/files.ts";
import { sha256 } from "../packages/signatures.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const InstalledPackage = z.object({ id: MarketplaceId, version: z.string().max(128), archiveDigest: digest, enabled: z.boolean(), reason: z.string().max(2000).nullable(), capabilities: PackageCapabilities }).strict();
export type InstalledPackage = z.infer<typeof InstalledPackage>;
const State = z.object({ format: z.literal(1), registry: z.string().max(256), key: digest, minimumSequence: z.number().int().nonnegative(), snapshot: z.object({ index: z.unknown(), revocations: z.unknown() }).strict().nullable(), installed: z.array(InstalledPackage).max(1000) }).strict();
export type MarketplaceState = z.infer<typeof State>;
export class MarketplaceStore {
  readonly root: string;
  constructor(root: string) { this.root = root; privateDirectory(root); privateDirectory(join(root, "archives")); }
  updating(): boolean { if (!existsSync(join(this.root, "pending-update"))) return false; if (readRegistryFile(this.root, "pending-update", 16).toString() !== "pending\n") throw Error("Invalid Marketplace recovery marker."); return true; }
  beginUpdate(): void { if (!this.updating()) this.#atomic("pending-update", Buffer.from("pending\n")); }
  finishUpdate(): void { if (this.updating()) unlinkSync(join(this.root, "pending-update")); }
  read(): MarketplaceState | undefined {
    if (!existsSync(join(this.root, "state.json"))) return undefined;
    const value = State.parse(JSON.parse(readRegistryFile(this.root, "state.json", 32 * 1024 * 1024).toString()));
    if (new Set(value.installed.map(item => item.id)).size !== value.installed.length) throw Error("Duplicate installed package identity.");
    return value;
  }
  write(input: MarketplaceState): void {
    const state = State.parse(input), bytes = Buffer.from(JSON.stringify(state));
    if (bytes.length > 32 * 1024 * 1024) throw Error("Marketplace state exceeds its storage bound.");
    this.#atomic("state.json", bytes);
  }
  #atomic(name: string, bytes: Buffer): void {
    privateDirectory(this.root);
    const temporary = join(this.root, ".pending-" + randomBytes(16).toString("hex"));
    try { writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 }); renameSync(temporary, join(this.root, name)); }
    catch (error) { if (existsSync(temporary)) unlinkSync(temporary); throw error; }
  }
  archive(digest_: string): Buffer | undefined {
    digest.parse(digest_); const name = "archives/" + digest_ + ".mpkg";
    if (!existsSync(join(this.root, name))) return undefined;
    const bytes = readRegistryFile(this.root, name, 32 * 1024 * 1024);
    if (sha256(bytes) !== digest_) throw Error("Installed archive changed.");
    return bytes;
  }
  cache(digest_: string, bytes: Buffer): void {
    digest.parse(digest_); if (bytes.length > 32 * 1024 * 1024 || sha256(bytes) !== digest_) throw Error("Invalid package archive.");
    if (this.archive(digest_)) return;
    const directory = join(this.root, "archives"); privateDirectory(directory); let size = bytes.length;
    for (const name of readdirSync(directory)) { const info = lstatSync(join(directory, name)); if (!/^[a-f0-9]{64}\.mpkg$/.test(name) || !info.isFile() || info.isSymbolicLink()) throw Error("Invalid archive cache entry."); size += info.size; }
    if (size > 128 * 1024 * 1024) throw Error("Marketplace archive cache is full; installed packages and unexpired reviews retain its contents.");
    writeFileSync(join(directory, digest_ + ".mpkg"), bytes, { mode: 0o600, flag: "wx" });
  }
  retainArchives(keep: ReadonlySet<string>): void {
    const directory = join(this.root, "archives"); privateDirectory(directory);
    for (const name of readdirSync(directory)) {
      const info = lstatSync(join(directory, name));
      if (!/^[a-f0-9]{64}\.mpkg$/.test(name) || !info.isFile() || info.isSymbolicLink()) throw Error("Invalid archive cache entry.");
      const digest = name.slice(0, -5); if (!keep.has(digest)) this.removeArchive(digest);
    }
  }
  removeArchive(digest_: string): void { if (this.archive(digest_)) unlinkSync(join(this.root, "archives", digest_ + ".mpkg")); }
}
