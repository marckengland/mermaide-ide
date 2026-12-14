import { z } from "zod";
import { createHash } from "node:crypto";

export const ARCHIVE_CHUNK_BYTES = 64 * 1024;
export const ARCHIVE_RECORD_BYTES = 128 * 1024;
const root = z.enum(["data", "config"]), size = z.number().int().nonnegative().safe();
const path = z.string().min(1).max(4096).refine(value => !value.includes("\\") && !value.includes(":") && !value.includes("\0") && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)), "Invalid archive path");
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const ArchiveRecord = z.discriminatedUnion("type", [
  z.object({ type: z.literal("header"), version: z.literal(1), createdAt: z.string().max(100) }).strict(),
  z.object({ type: z.literal("file"), root, path, size, mode: z.union([z.literal(0o600), z.literal(0o700)]), databaseVersion: size.optional() }).strict(),
  z.object({ type: z.literal("chunk"), data: z.string().min(4).max(4 * Math.ceil(ARCHIVE_CHUNK_BYTES / 3)).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/) }).strict(),
  z.object({ type: z.literal("end-file"), sha256: digest }).strict(),
  z.object({ type: z.literal("omit"), root, path, reason: z.string().min(1).max(200) }).strict(),
  z.object({ type: z.literal("complete"), manifestSha256: digest, files: size, bytes: size, omissions: size }).strict(),
]);
export type ArchiveRecord = z.infer<typeof ArchiveRecord>;
export interface ArchiveFile { readonly root: "data" | "config"; readonly path: string; readonly size: number; readonly mode: number; readonly sha256: string }
export interface ArchiveManifest {
  readonly version: 1; readonly createdAt: string;
  readonly files: ArchiveFile[];
  readonly omissions: { root: "data" | "config"; path: string; reason: string }[];
  readonly databases: { root: "data" | "config"; path: string; version: number }[];
}
export const manifestDigest = (manifest: ArchiveManifest) => createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
export const portableArchiveIdentity = (root: string, path: string) => (root + "/" + path).normalize("NFC").toLowerCase();
export function validateManagedArchivePath(root: "data" | "config", path: string): void {
  if (root !== "data") return;
  const folded = path.normalize("NFC").toLowerCase(), first = path.split("/")[0]!, lowerFirst = folded.split("/")[0]!;
  if (["workspaces","snapshot","tool-output","graph","docs","agents","specs","worktrees","lifecycle","run","project","config-safety","exclusion","companion"].includes(lowerFirst) && first !== lowerFirst || managedDatabase(root, folded) && path !== folded) throw new Error("Noncanonical managed archive path alias");
  const parts=path.split("/");
  if (["workspaces","snapshot","tool-output","graph","specs","worktrees"].includes(first) && /^[a-f0-9]{32}$/i.test(parts[1] ?? "") && parts[1] !== parts[1]!.toLowerCase()) throw new Error("Noncanonical workspace namespace alias");
}

export function omission(root: "data" | "config", path: string): string | null {
  if (root !== "data") return null;
  path = path.normalize("NFC").toLowerCase();
  if (/^memory\/index\.db(?:[.-].*)?$/.test(path)) return "Local memory approval and pending-proposal state; sources require renewed review after import";
  if (/^worktrees(?:\/|$)/.test(path)) return "Machine-local task worktrees, project files, and Git execution state";
  if (/^snapshot\/[a-f0-9]{32}\/(?:config(?:\.worktree)?|commondir|gitdir|hooks(?:\/.*)?|objects\/info\/(?:alternates|http-alternates)|info\/(?:attributes|grafts|exclude))$/.test(path)) return "Machine-local Git execution controls and external object sources";
  if (/^lifecycle\/(?:restore|cleanup)(?:\/|$)/.test(path)) return "Machine-local restore recovery history";
  if (/^(?:run|config-safety|project|exclusion|companion)(?:\/|$)/.test(path)) return "Runtime connection or approval state";
  if (/^lifecycle\/(?:maintenance|retention)\.lock\.db(?:-(?:wal|shm|journal))?$/.test(path) || /^workspaces\/[0-9a-f]{32}\/core\.lock(?:-(?:wal|shm|journal))?$/.test(path)) return "Runtime ownership lock";
  if (/\.db-(?:wal|shm)$/.test(path) && managedDatabase(root, path.slice(0, -4))) return "Included in its consistent database image";
  return null;
}
export const managedDatabase = (root: string, path: string) => root === "data" && (/^(?:telemetry|dogfood)\.db$/.test(path) || /^workspaces\/[0-9a-f]{32}\/core\.db$/.test(path));
