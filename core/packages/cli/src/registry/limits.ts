import { canonical } from "../packages/signatures.ts";
export const MAX_METADATA_BYTES = 4 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
export function validateDeploymentBounds(snapshot: { index: unknown; revocations: unknown }, archives: ReadonlyMap<string, Buffer>) {
  if (Buffer.byteLength(canonical(snapshot.index)) > MAX_METADATA_BYTES || Buffer.byteLength(canonical(snapshot.revocations)) > MAX_METADATA_BYTES) throw Error("Registry metadata byte bound exceeded.");
  let size = 0; for (const bytes of archives.values()) { size += bytes.length; if (size > MAX_ARCHIVE_BYTES) throw Error("Registry archive byte bound exceeded."); }
}
