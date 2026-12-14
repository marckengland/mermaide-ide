import { StorageCategory as Category } from "@mermaide/protocol";
export const STORAGE_CATEGORIES = Category.options;
export type StorageCategory = typeof STORAGE_CATEGORIES[number];
export interface DataRoots { readonly dataDir: string; readonly configDir: string }
export interface StorageEntry {
  readonly root: "data" | "config";
  readonly relativePath: string;
  readonly category: StorageCategory | null;
  readonly kind: "file" | "directory" | "link" | "other";
  readonly size: number; readonly dev: number; readonly ino: number; readonly nlink: number;
  readonly mtimeMs: number; readonly ctimeMs: number;
}
export interface StorageBucket {
  readonly category: StorageCategory | null;
  readonly status: "ready" | "unavailable";
  readonly bytes: number | null;
  readonly logicalBytes: number | null;
  readonly knownBytes: number;
  readonly files: number;
  readonly links: number;
}
export interface StorageReport {
  readonly categories: readonly (StorageBucket & { readonly category: StorageCategory })[];
  readonly other: StorageBucket;
  readonly entries: readonly StorageEntry[];
  readonly complete: boolean;
  readonly totalBytes: number | null;
  readonly totalLogicalBytes: number | null;
  readonly allocation: "allocated-files" | "logical-estimate";
}
