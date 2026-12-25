import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CompanionDevice, CompanionPushRegistration, PairingKeys, SessionId, hex32 } from "@mermaide/protocol";
import { validateRelayUrl } from "@mermaide/companion";
import type { Keychain } from "@mermaide/keychain";
import { ensureWindowsPrivateDirectory, verifyExistingWindowsPrivateFile, verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";

const keyId = z.string().regex(/^[a-f0-9]{32}$/);
export const CompanionMetadata = z.object({ version: z.literal(1), workspaceHash: keyId, keyId, state: z.enum(["offered", "scanned", "pending", "paired"]), relayUrl: z.string().max(2048), routeId: hex32, device: CompanionDevice.nullable(), expiresAt: z.number().int().nonnegative().nullable(), handoff: SessionId.nullable() }).strict().refine(value => value.state === "paired" ? value.device !== null && value.expiresAt === null : value.expiresAt !== null && (value.state === "offered" || value.state === "scanned" ? value.device === null : value.device !== null));
export type CompanionMetadata = z.infer<typeof CompanionMetadata>;
export interface StoredCompanion { metadata: CompanionMetadata; keys: PairingKeys; coreToken: string; push?: CompanionPushRegistration }
const credential = z.object({ version: z.literal(1), keyId, keys: PairingKeys, coreToken: hex32, push: CompanionPushRegistration.optional() }).strict();
const unavailable = () => new Error("Companion pairing storage is unavailable.");

export class CompanionStore {
  #root: string;
  #path: string;
  #hash: string;
  #name: string;
  #keychain: Pick<Keychain, "get" | "set" | "delete">;
  #cached: string | undefined;
  #loopback: boolean;

  constructor(options: { dataDir: string; workspaceHash: string; keychain: Pick<Keychain, "get" | "set" | "delete">; allowLoopback?: boolean }) {
    this.#hash = keyId.parse(options.workspaceHash); this.#root = join(options.dataDir, "companion"); this.#path = join(this.#root, this.#hash + ".json");
    this.#name = "companion:" + this.#hash; this.#keychain = options.keychain; this.#loopback = options.allowLoopback ?? false;
  }

  async load(): Promise<StoredCompanion | undefined> {
    try {
      if (!this.#directory(false)) return undefined;
      if (process.platform === "win32" && !verifyExistingWindowsPrivateFile(this.#path)) return undefined;
      let fd: number;
      try { fd = openSync(this.#path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
      let metadata: CompanionMetadata;
      try {
        const stat = fstatSync(fd); if (!stat.isFile() || stat.size > 8192 || process.getuid && stat.uid !== process.getuid()) throw unavailable();
        if (process.platform === "win32") {
          verifyWindowsPrivatePath(this.#path, false);
          const named = lstatSync(this.#path);
          if (named.ino !== stat.ino || named.dev !== stat.dev) throw unavailable();
        }
        const bytes = Buffer.alloc(8193), length = readSync(fd, bytes, 0, bytes.length, 0); if (length > 8192) throw unavailable();
        metadata = CompanionMetadata.parse(JSON.parse(bytes.subarray(0, length).toString("utf8")));
      } finally { closeSync(fd); }
      if (metadata.workspaceHash !== this.#hash) return undefined;
      const result = await this.#keychain.get(this.#name);
      if (!result.ok) throw unavailable(); if (result.value === undefined) return undefined;
      const keys = credential.parse(JSON.parse(result.value));
      if (keys.keyId !== metadata.keyId || keys.keys.routeId !== metadata.routeId || keys.keys.relayUrl !== metadata.relayUrl) return undefined;
      this.#validate({ metadata, keys: keys.keys, coreToken: keys.coreToken, ...(keys.push ? { push: keys.push } : {}) }); this.#cached = result.value;
      return { metadata, keys: keys.keys, coreToken: keys.coreToken, ...(keys.push ? { push: keys.push } : {}) };
    } catch { throw unavailable(); }
  }

  async save(input: StoredCompanion): Promise<void> {
    try {
      const value = this.#validate(input), serialized = JSON.stringify({ version: 1, keyId: value.metadata.keyId, keys: value.keys, coreToken: value.coreToken, ...(value.push ? { push: value.push } : {}) });
      this.#directory(true);
      if (process.platform === "win32") verifyExistingWindowsPrivateFile(this.#path);
      if (serialized !== this.#cached) { const saved = await this.#keychain.set(this.#name, serialized); if (!saved.ok) throw unavailable(); this.#cached = serialized; }
      this.#directory(false);
      if (process.platform === "win32") verifyExistingWindowsPrivateFile(this.#path);
      const temporary = join(this.#root, ".pending-" + randomUUID());
      try {
        const fd = openSync(temporary, "wx", 0o600);
        try {
          if (process.platform === "win32") verifyWindowsPrivatePath(temporary, false);
          writeFileSync(fd, JSON.stringify(value.metadata) + "\n");
          fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(temporary, this.#path); this.#syncDirectory();
      } finally { rmSync(temporary, { force: true }); }
    } catch { throw unavailable(); }
  }

  async clear(): Promise<void> {
    try {
      if (this.#directory(false)) {
        if (process.platform === "win32") verifyExistingWindowsPrivateFile(this.#path);
        try { unlinkSync(this.#path); this.#syncDirectory(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      this.#cached = undefined;
      const removed = await this.#keychain.delete(this.#name); if (!removed.ok) throw unavailable();
    } catch { throw unavailable(); }
  }

  #validate(input: StoredCompanion): StoredCompanion {
    const metadata = CompanionMetadata.parse(input.metadata), keys = PairingKeys.parse(input.keys), coreToken = hex32.parse(input.coreToken);
    if (metadata.workspaceHash !== this.#hash || keys.routeId !== metadata.routeId || keys.relayUrl !== metadata.relayUrl || validateRelayUrl(keys.relayUrl, this.#loopback) !== keys.relayUrl) throw unavailable();
    return { metadata, keys, coreToken, ...(input.push ? { push: CompanionPushRegistration.parse(input.push) } : {}) };
  }
  #directory(create: boolean): boolean {
    if (create) {
      if (process.platform === "win32") ensureWindowsPrivateDirectory(this.#root);
      else mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    }
    let stat;
    try { stat = lstatSync(this.#root); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid()) throw unavailable();
    if (process.platform === "win32") verifyWindowsPrivatePath(this.#root, true);
    return true;
  }
  #syncDirectory(): void {
    if (process.platform === "win32") return;
    const fd = openSync(this.#root, constants.O_RDONLY); try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}
