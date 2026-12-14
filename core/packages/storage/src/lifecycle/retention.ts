const DAY = 86_400_000;
export interface AgeLimit { readonly now: number; readonly days: number | null; readonly all: boolean }
interface Timed { readonly id: string; readonly atMs: number | null }
const older = (at: number | null, limit: AgeLimit) => at !== null && Number.isFinite(at) && at <= limit.now && (limit.all || (limit.days !== null && at < limit.now - limit.days * DAY));
const order = (a: Timed, b: Timed) => (a.atMs ?? Infinity) - (b.atMs ?? Infinity) || a.id.localeCompare(b.id);

export function selectFileRetention<T extends Timed>(rows: readonly T[], limit: AgeLimit): { remove: T[]; keep: T[] } {
  const sorted = [...rows].sort(order);
  return { remove: sorted.filter(x => older(x.atMs, limit)), keep: sorted.filter(x => !older(x.atMs, limit)) };
}

interface SessionAge { readonly id: string; readonly parentId: string | null; readonly updatedMs: number; readonly pinned: boolean; readonly active: boolean }
export function selectSessionRetention<T extends SessionAge>(rows: readonly T[], limit: AgeLimit): { remove: T[]; keep: T[] } {
  const byId = new Map(rows.map(row => [row.id, row]));
  const groups = new Map<string, { rows: T[]; safe: boolean; atMs: number }>();
  for (const row of rows) {
    let root = row, safe = true; const seen = new Set([row.id]);
    while (root.parentId) {
      const parent = byId.get(root.parentId);
      if (!parent || seen.has(parent.id)) { safe = false; break; }
      seen.add(parent.id); root = parent;
    }
    const group = groups.get(root.id) ?? { rows: [], safe: true, atMs: -Infinity };
    group.rows.push(row); group.safe &&= safe && !row.pinned && !row.active && Number.isFinite(row.updatedMs);
    group.atMs = Math.max(group.atMs, row.updatedMs); groups.set(root.id, group);
  }
  const remove: T[] = [], keep: T[] = [];
  for (const group of [...groups.entries()].sort((a,b) => a[1].atMs-b[1].atMs || a[0].localeCompare(b[0])).map(x => x[1])) {
    (group.safe && older(group.atMs, limit) ? remove : keep).push(...group.rows.sort((a,b) => a.updatedMs-b.updatedMs || a.id.localeCompare(b.id)));
  }
  return { remove, keep };
}

interface SnapshotAge { readonly id: string; readonly atMs: number; readonly bytes: number; readonly protected: boolean }
export function selectSnapshotRetention<T extends SnapshotAge>(rows: readonly T[], limit: AgeLimit & { readonly count: number; readonly maxBytes: number }): { remove: T[]; keep: T[] } {
  const sorted = [...rows].sort(order), remove: T[] = [], keep = new Set(sorted);
  let bytes = sorted.reduce((sum, x) => sum + x.bytes, 0);
  for (const row of sorted) {
    if (row.protected || (!older(row.atMs, limit) && !limit.all && keep.size <= limit.count && bytes <= limit.maxBytes)) continue;
    remove.push(row); keep.delete(row); bytes -= row.bytes;
  }
  return { remove, keep: sorted.filter(x => keep.has(x)) };
}
