import { randomUUID } from "node:crypto";
import { accessSync, constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { privateEntry, readPrivate } from "../daemon/service.ts";
import { sha256 } from "./signatures.ts";
export const Registry = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9][a-z0-9_.-]{0,99}$/);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Receipt = z.object({ id: Digest, owner: z.uuid(), registry: Registry, digest: Digest, state: z.enum(["sending", "submitted", "uncertain"]), url: z.string().max(2048).nullable() }).strict();
export type PublicationReceipt = z.infer<typeof Receipt>;
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function syncDirectory(path:string){if(process.platform==="win32")return;const fd=openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(fd);}finally{closeSync(fd);}}
/** Flush created ancestry too, including entries from an interrupted earlier initialization. */
function syncAncestry(directory:string){if(process.platform==="win32")return;for(let current=directory;;current=dirname(current)){const info=lstatSync(current);if(!info.isDirectory()||info.isSymbolicLink())throw Error("Unsafe publication ancestry.");const owned=typeof process.getuid==="function"&&info.uid===process.getuid();if(!owned){try{accessSync(current,constants.W_OK);}catch{break;}}syncDirectory(current);if(!owned||dirname(current)===current)break;}}
/** A write claim is durable before network mutation. Never reclaim a sending/uncertain receipt. */
export class PublishReceipts {
  readonly directory: string;readonly #root:string;readonly #identity:{dev:bigint;ino:bigint};
  constructor(dataDir: string) { mkdirSync(dataDir, { recursive: true, mode: 0o700 }); this.#root=realpathSync(dataDir);privateEntry(this.#root,true);this.#identity=lstatSync(this.#root,{bigint:true});syncAncestry(this.#root);this.directory = join(this.#root, "packages", "publications"); }
  #directory() {privateEntry(this.#root,true);const current=lstatSync(this.#root,{bigint:true});if(current.dev!==this.#identity.dev||current.ino!==this.#identity.ino)throw Error("Publication data directory changed."); for (const path of [dirname(this.directory), this.directory]) { mkdirSync(path, { recursive: true, mode: 0o700 }); privateEntry(path, true); if (realpathSync(path) !== resolve(path)) throw Error("Unsafe publication receipt directory.");syncDirectory(dirname(path));syncDirectory(path); } }
  #file(id: string) { return join(this.directory, Digest.parse(id) + ".json"); }
  #sync() {syncDirectory(this.directory);}
  #read(id: string): PublicationReceipt | undefined {
    this.#directory(); const file = this.#file(id); try { privateEntry(file, false); if (lstatSync(file).nlink !== 1) throw Error("Linked publication receipt."); const record = Receipt.parse(JSON.parse(readPrivate(file))); if (record.id !== id || record.id !== sha256(record.registry + "\0" + record.digest) || record.url && !/^https:\/\/github\.com\//.test(record.url)) throw Error("Invalid publication receipt."); if (record.url) { const url = new URL(record.url); if (url.origin !== "https://github.com" || url.search || url.hash || !new RegExp("^/" + record.registry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/pull/[1-9][0-9]*$").test(url.pathname)) throw Error("Invalid publication receipt URL."); } return record; } catch (error) { if (absent(error)) return undefined; throw Error("Publication receipt is unavailable or unsafe; reconcile with the registry."); }
  }
  claim(registry: string, digest: string): { kind: "claimed" | "existing"; record: PublicationReceipt } {
    Registry.parse(registry); Digest.parse(digest); const id = sha256(registry + "\0" + digest), previous = this.#read(id); if (previous) return { kind: "existing", record: previous };
    const record: PublicationReceipt = { id, owner: randomUUID(), registry, digest, state: "sending", url: null }; const file = this.#file(id); let fd: number;
    try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") { const existing = this.#read(id); if (existing) return { kind: "existing", record: existing }; } throw Error("Publication could not claim a receipt; no remote write was started."); }
    try { writeFileSync(fd, JSON.stringify(record) + "\n"); fsyncSync(fd); } finally { closeSync(fd); } this.#sync(); return { kind: "claimed", record };
  }
  lookup(registry: string, digest: string) { Registry.parse(registry); Digest.parse(digest); return this.#read(sha256(registry + "\0" + digest)); }
  settle(claim: PublicationReceipt, state: "submitted" | "uncertain", url: string | null): PublicationReceipt {
    const current = this.#read(claim.id); if (!current || current.owner !== claim.owner) throw Error("Publication receipt ownership changed."); if (current.state !== "sending") return current;
    const record = Receipt.parse({ ...current, state, url }), temporary = this.#file(claim.id) + ".tmp-" + randomUUID();
    try { writeFileSync(temporary, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600, flush: true }); this.#directory(); renameSync(temporary, this.#file(claim.id)); this.#sync(); } finally { try { unlinkSync(temporary); } catch (error) { if (!absent(error)) throw error; } } return record;
  }
}
