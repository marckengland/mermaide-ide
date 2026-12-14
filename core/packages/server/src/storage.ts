import { inspectStorage, readRetention, writeRetention, type DataRoots } from "@mermaide/storage";
import { err, ok, PutRetention, StorageReport } from "@mermaide/protocol";

export async function getStorage(roots: DataRoots | undefined) {
  if (!roots) return err({ kind: "unavailable" as const, message: "Storage inspection is unavailable." });
  try { const { entries: _entries, ...summary } = await inspectStorage(roots); return ok(StorageReport.parse({ summary, retention: readRetention(roots) })); }
  catch { return err({ kind: "storage" as const, message: "Storage could not be inspected." }); }
}
export function putRetention(roots: DataRoots | undefined, raw: unknown) {
  const parsed = PutRetention.safeParse(raw);
  if (!parsed.success) return err({ kind: "invalid_input" as const, message: "Invalid retention settings." });
  if (!roots) return err({ kind: "unavailable" as const, message: "Retention settings are unavailable." });
  try { return ok(writeRetention(roots, parsed.data.patch, parsed.data.expectedRevision)); }
  catch (error) { return err({ kind: error instanceof Error && /revision/i.test(error.message) ? "conflict" as const : "storage" as const, message: "Retention settings could not be saved. Reload and review the current revision." }); }
}
