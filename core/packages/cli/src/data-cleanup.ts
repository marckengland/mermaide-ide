import { tmpdir } from "node:os";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { z } from "zod";
import type { RetentionPolicy } from "@mermaide/protocol";
import { coreMigrations, inspectStorage, type DataRoots } from "@mermaide/storage";
import { telemetryMigrations } from "@mermaide/telemetry";
import type { CleanupAdapter, CleanupCandidate, CleanupRequest, CleanupSelection, CleanupReplacement } from "../../storage/src/lifecycle/cleanup.ts";
import { selectSessionRetention, selectSnapshotRetention } from "../../storage/src/lifecycle/retention.ts";
import { archiveDatabaseVersion } from "../../storage/src/lifecycle/database-version.ts";
import { restoreTarget } from "../../storage/src/lifecycle/restore-journal.ts";

const sessionRow = z.object({ id: z.string(), parentId: z.string().nullable(), updated: z.string(), pinned: z.number(), active: z.number() });
const checkpointRow = z.object({ id: z.string(), tree: z.string().regex(/^[a-f0-9]{40}$/), at: z.string(), protected: z.number() });
const payloadSchema = z.array(z.object({ path: z.string(), ids: z.array(z.string()), gitPath: z.string().optional(), removeFiles: z.array(z.string()).optional(), keepTrees: z.array(z.string()).optional() }).strict()).max(10000);
function readDatabase(roots: DataRoots, path: string): Database.Database {
  const target = restoreTarget(roots, "data", path).path;
  const stat = lstatSync(target); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Linked cleanup database refused");
  const db = new Database(target, { readonly: true, fileMustExist: true });
  const latest = path === "telemetry.db" ? telemetryMigrations.at(-1)!.version : coreMigrations.at(-1)!.version;
  try { if (archiveDatabaseVersion(db) !== latest) throw new Error("Cleanup requires the current database schema; migrate or upgrade first"); return db; } catch (error) { db.close(); throw error; }
}
const sessionSql = `SELECT s.id,s.parent_session_id AS parentId,s.updated_at AS updated,s.pinned,
  (s.status IN ('working','awaiting_user','awaiting_review') OR
   EXISTS(SELECT 1 FROM turns t WHERE t.session_id=s.id AND t.state NOT IN ('completed','failed','interrupted')) OR
   EXISTS(SELECT 1 FROM attention a WHERE a.session_id=s.id AND a.status='pending') OR
   EXISTS(SELECT 1 FROM session_reverts r WHERE r.session_id=s.id) OR
   EXISTS(SELECT 1 FROM monitors m WHERE json_extract(m.record,'$.sessionId')=s.id)) AS active FROM sessions s ORDER BY s.id`;
const checkpointSql = `SELECT c.turn_id AS id,c.tree,c.created_at AS at,
  (s.pinned OR s.status IN ('working','awaiting_user','awaiting_review') OR
   EXISTS(SELECT 1 FROM turns t WHERE t.session_id=s.id AND t.state NOT IN ('completed','failed','interrupted')) OR
   EXISTS(SELECT 1 FROM attention a WHERE a.session_id=s.id AND a.status='pending') OR
   EXISTS(SELECT 1 FROM session_reverts r WHERE r.session_id=s.id)) AS protected
   FROM checkpoints c JOIN sessions s ON c.session_id=s.id ORDER BY c.created_at,c.turn_id`;
function git(directory: string, args: string[], input?: string): string {
  const env = { PATH: process.env.PATH ?? "", HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  const result = spawnSync("git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), "-c", "core.fsmonitor=false", "--git-dir", directory, ...args], { encoding: "utf8", env, input, timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0 || result.error) throw new Error(`Snapshot maintenance failed (${args[0]}): ${result.stderr.slice(0, 1000) || result.error?.message || "Git refused the operation"}`);
  return result.stdout.trim();
}
function treeBytes(directory: string, tree: string): number {
  const objects = git(directory, ["rev-list", "--objects", "--no-object-names", tree]).split("\n").filter(Boolean);
  if (objects.some(x => !/^[a-f0-9]{40}$/.test(x))) throw new Error("Invalid snapshot object identity");
  const sizes = git(directory, ["cat-file", "--batch-check=%(objectsize)"], objects.join("\n") + "\n").split("\n");
  if (sizes.length !== objects.length || sizes.some(x => !/^\d+$/.test(x))) throw new Error("Snapshot size is unavailable");
  const total = sizes.reduce((sum,x) => sum + Number(x), 0); if (!Number.isSafeInteger(total)) throw new Error("Snapshot size exceeds safe bounds"); return total;
}
function filesBelow(directory: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...filesBelow(join(directory, entry.name), path));
    else if (entry.isFile()) files.push(path); else throw new Error("Linked snapshot file refused");
    if (files.length > 100000) throw new Error("Snapshot file inventory exceeds its bound");
  }
  return files;
}

function compactSnapshot(directory: string, keepTrees: readonly string[]): void {
  mkdirSync(join(directory, "refs", "heads"), { recursive: true, mode: 0o700 }); mkdirSync(join(directory, "objects", "pack"), { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "config"), "[core]\nrepositoryformatversion = 0\nbare = true\n", { mode: 0o600 });
  rmSync(join(directory, "index"), { force: true });
  for (const ref of git(directory, ["for-each-ref", "--format=%(refname)", "refs/mermaide/retention/"]).split("\n").filter(Boolean)) git(directory, ["update-ref", "-d", ref]);
  for (const tree of keepTrees) git(directory, ["update-ref", `refs/mermaide/retention/${tree}`, tree]);
  git(directory, ["reflog", "expire", "--expire=now", "--all"]); git(directory, ["repack", "-a", "-d"]); git(directory, ["prune", "--expire=now"]);
}
function copySnapshot(roots: DataRoots, inputs: readonly string[], gitPath: string, directory: string): string {
  const gitdir = join(directory, "data", gitPath); mkdirSync(gitdir, { recursive: true, mode: 0o700 });
  for (const path of inputs.filter(x => x.startsWith(gitPath + "/"))) { const target = join(directory, "data", path); mkdirSync(dirname(target), { recursive: true, mode: 0o700 }); copyFileSync(restoreTarget(roots, "data", path).path, target); }
  return gitdir;
}
const allocatedSnapshot = (directory: string) => filesBelow(directory).reduce((sum, file) => { const stat = lstatSync(join(directory, file)); return sum + (process.platform === "win32" ? stat.size : stat.blocks * 512); }, 0);

async function prepare(roots: DataRoots, request: CleanupRequest, policy: RetentionPolicy, now: number): Promise<CleanupSelection> {
  const report = await inspectStorage(roots), inputs = new Set<string>(), candidates: CleanupCandidate[] = [], payload: z.infer<typeof payloadSchema> = []; let protectedRecords = 0;
  const referencedSnapshots = new Set<string>();
  const addDb = (path: string) => { for (const suffix of ["", "-wal", "-shm"]) if (report.entries.some(x => x.root === "data" && x.relativePath === path + suffix && x.kind === "file")) inputs.add(path + suffix); };
  if (request.category === "telemetry") {
    if (!report.entries.some(x => x.relativePath === "telemetry.db" && x.root === "data")) return { candidates, protectedRecords, inputs: [], payload };
    const db = readDatabase(roots, "telemetry.db");
    try {
      const cutoff = request.mode === "all" ? now : policy.telemetryDays === null ? -1 : now - policy.telemetryDays * 86_400_000;
      const rows = z.array(z.object({ id: z.string(), bytes: z.number() })).parse(db.prepare(`SELECT id,COALESCE(length(raw_usage),0)+COALESCE(length(files_touched),0) AS bytes FROM llm_call WHERE ts_ms < ? AND (raw_usage IS NOT NULL OR files_touched IS NOT NULL OR EXISTS(SELECT 1 FROM router_decision r WHERE r.llm_call_id=llm_call.id AND r.alternatives_json IS NOT NULL)) ORDER BY ts_ms,id`).all(cutoff));
      candidates.push(...rows.map(x => ({ ...x, path: "telemetry.db", reason: "Expire raw call details; exact accounting and rollups remain" })));
      protectedRecords = Number((db.prepare("SELECT count(*) AS n FROM llm_call").get() as { n: number }).n);
      if (rows.length) { addDb("telemetry.db"); payload.push({ path: "telemetry.db", ids: rows.map(x => x.id) }); }
    } finally { db.close(); }
  } else {
    for (const entry of report.entries.filter(x => x.root === "data" && /^workspaces\/[a-f0-9]{32}\/core\.db$/.test(x.relativePath))) {
      const hash = entry.relativePath.split("/")[1]!, db = readDatabase(roots, entry.relativePath);
      try {
        if (request.category === "sessions") {
          const rows = z.array(sessionRow).parse(db.prepare(sessionSql).all()).map(x => ({ id: x.id, parentId: x.parentId, updatedMs: Date.parse(x.updated), pinned: !!x.pinned, active: !!x.active }));
          const selected = selectSessionRetention(rows, { now, days: policy.sessionsDays, all: request.mode === "all" }); protectedRecords += selected.keep.length;
          candidates.push(...selected.remove.map(x => ({ id: `${hash}:${x.id}`, path: entry.relativePath, bytes: 0, reason: "Expired session family; pinned, active and pending records are retained" })));
          if (selected.remove.length) { addDb(entry.relativePath); payload.push({ path: entry.relativePath, ids: selected.remove.map(x => x.id) }); }
        } else {
          const rows = z.array(checkpointRow).parse(db.prepare(checkpointSql).all()), gitPath = `snapshot/${hash}`, directory = join(roots.dataDir, gitPath);
          if (rows.length || Number((db.prepare("SELECT count(*) AS n FROM session_reverts").get() as { n: number }).n)) referencedSnapshots.add(hash);
          if (!rows.length) continue;
          if (report.entries.some(x => x.root === "data" && x.relativePath.startsWith(gitPath + "/") && x.kind === "link") || existsSync(join(directory, "objects", "info", "alternates"))) throw new Error("Linked snapshot object storage refused");
          const sizes = new Map<string, number>();
          const snapshots = rows.map(x => { if (!sizes.has(x.tree)) sizes.set(x.tree, treeBytes(directory, x.tree)); return { id: x.id, atMs: Date.parse(x.at), protected: !!x.protected, bytes: sizes.get(x.tree)! }; });
          const selected = selectSnapshotRetention(snapshots, { now, ...policy.snapshots, maxBytes: Infinity, all: request.mode === "all" });
          const safety = z.array(z.object({ tree: z.string().regex(/^[a-f0-9]{40}$/) })).parse(db.prepare("SELECT safety_tree AS tree FROM session_reverts").all());
          const keepTrees = () => [...new Set([...rows.filter(x => selected.keep.some(kept => kept.id === x.id)).map(x => x.tree), ...safety.map(x => x.tree)])];
          const snapshotInputs = report.entries.filter(x => x.root === "data" && x.relativePath.startsWith(gitPath + "/") && x.kind === "file").map(x => x.relativePath);
          const actualBytes = allocatedSnapshot(directory);
          let collectGarbage = false;
          if (actualBytes > policy.snapshots.maxBytes) {
            const scratch = mkdtempSync(join(tmpdir(), "mermaide-snapshot-preview-"));
            try {
              const staged = copySnapshot(roots, snapshotInputs, gitPath, scratch); compactSnapshot(staged, keepTrees());
              collectGarbage = allocatedSnapshot(staged) < actualBytes;
              for (const row of [...selected.keep]) {
                if (allocatedSnapshot(staged) <= policy.snapshots.maxBytes) break;
                if (row.protected) continue;
                selected.keep.splice(selected.keep.indexOf(row), 1); selected.remove.push(row);
                compactSnapshot(staged, keepTrees());
              }
            } finally { rmSync(scratch, { recursive: true, force: true }); }
          }
          selected.remove.sort((a,b) => a.atMs-b.atMs || a.id.localeCompare(b.id));
          protectedRecords += selected.keep.length;
          candidates.push(...selected.remove.map(x => ({ id: `${hash}:${x.id}`, path: gitPath, bytes: x.bytes, reason: "Snapshot count, age or allocated size exceeded; tree byte estimates may share objects" })));
          if (collectGarbage) candidates.push({ id: `${hash}:unreferenced`, path: gitPath, bytes: actualBytes, reason: "Compact unreferenced snapshot objects. Protected trees and minimum Git metadata can keep usage above the requested size." });
          if (selected.remove.length || collectGarbage) {
            addDb(entry.relativePath); for (const file of snapshotInputs) inputs.add(file);
            payload.push({ path: entry.relativePath, ids: selected.remove.map(x => x.id), gitPath, keepTrees: keepTrees() });
          }
        }
      } finally { db.close(); }
    }
  }
  if (request.category === "snapshots") {
    const groups = new Map<string, typeof report.entries[number][]>();
    for (const file of report.entries.filter(x => x.root === "data" && x.category === "snapshots" && x.kind === "file")) {
      const hash = file.relativePath.split("/")[1]!;
      if (!/^[a-f0-9]{32}$/.test(hash) || referencedSnapshots.has(hash)) continue;
      const group = groups.get(hash) ?? []; group.push(file); groups.set(hash, group);
    }
    for (const [hash, files] of groups) {
      const latest = Math.max(...files.map(x => x.mtimeMs)), allocated = files.reduce((sum,x) => sum + (process.platform === "win32" ? x.size : lstatSync(join(roots.dataDir,x.relativePath)).blocks*512),0);
      const expired = request.mode === "all" || allocated > policy.snapshots.maxBytes || policy.snapshots.days !== null && latest < now-policy.snapshots.days*86400000;
      if (!expired) { protectedRecords += files.length; continue; }
      const paths=files.sort((a,b)=>a.mtimeMs-b.mtimeMs||a.relativePath.localeCompare(b.relativePath)).map(x=>x.relativePath);
      candidates.push(...files.map(x=>({id:x.relativePath,path:x.relativePath,bytes:x.size,reason:"Snapshot namespace has no remaining checkpoint or rewind references"}))); for(const path of paths) inputs.add(path);
      payload.push({path:"",ids:[],gitPath:`snapshot/${hash}`,removeFiles:paths});
    }
  }
  return { candidates, protectedRecords, inputs: [...inputs], payload };
}

function deleteSessions(db: Database.Database, ids: readonly string[]): void {
  db.pragma("foreign_keys = ON");
  db.transaction(() => {
    db.pragma("defer_foreign_keys = ON");
    for (const id of ids) {
      const turnIds = "SELECT id FROM turns WHERE session_id=?";
      for (const table of ["permission_review_receipts", "permission_review_state", "compaction_receipts", "compaction_heads", "routing_state", "routing_decisions", "session_reverts", "session_todos", "attention", "steers", "checkpoints", "messages"]) db.prepare(`DELETE FROM ${table} WHERE session_id=?`).run(id);
      for (const table of ["approvals", "hunk_decisions", "review_bases", "tool_calls", "turn_transitions"]) db.prepare(`DELETE FROM ${table} WHERE turn_id IN (${turnIds})`).run(id);
      db.prepare("DELETE FROM message_search WHERE session_id=?").run(id); db.prepare("DELETE FROM turns WHERE session_id=?").run(id); db.prepare("DELETE FROM sessions WHERE id=?").run(id);
    }
    const violations: unknown = db.pragma("foreign_key_check");
    if (!Array.isArray(violations) || violations.length) throw new Error("Session cleanup would break references");
  })();
}

async function stage(roots: DataRoots, request: CleanupRequest, selection: CleanupSelection, directory: string): Promise<readonly CleanupReplacement[]> {
  const payload = payloadSchema.parse(selection.payload), actions: CleanupReplacement[] = [];
  for (const item of payload) {
    if (item.removeFiles) { for (const path of item.removeFiles) actions.push({ path, source: null }); continue; }
    const destination = join(directory, "data", item.path); mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    const rawPath = join(directory, "raw", item.path); mkdirSync(dirname(rawPath), { recursive: true, mode: 0o700 });
    for (const suffix of ["", "-wal"]) if (selection.inputs.includes(item.path + suffix)) copyFileSync(restoreTarget(roots, "data", item.path + suffix).path, rawPath + suffix);
    const source = new Database(rawPath);
    try { source.prepare("VACUUM INTO ?").run(destination); } finally { source.close(); }
    const db = new Database(destination);
    try {
      db.pragma("foreign_keys=ON");
      if (request.category === "sessions") deleteSessions(db, item.ids);
      else if (request.category === "telemetry") db.transaction(() => { for (const id of item.ids) { db.prepare("UPDATE llm_call SET raw_usage=NULL,files_touched=NULL WHERE id=?").run(id); db.prepare("UPDATE router_decision SET alternatives_json=NULL WHERE llm_call_id=?").run(id); } })();
      else db.transaction(() => { for (const id of item.ids) db.prepare("DELETE FROM checkpoints WHERE turn_id=?").run(id); })();
      db.exec("VACUUM");
    } finally { db.close(); }
    for (const suffix of ["-wal", "-shm"]) if (selection.inputs.includes(item.path + suffix)) actions.push({ path: item.path + suffix, source: null });
    actions.push({ path: item.path, source: destination });
    if (item.gitPath) {
      const gitdir = copySnapshot(roots, selection.inputs, item.gitPath, directory);
      compactSnapshot(gitdir, item.keepTrees ?? []);
      const after = filesBelow(gitdir).map(x => `${item.gitPath}/${x}`), before = selection.inputs.filter(x => x.startsWith(item.gitPath + "/"));
      for (const path of before) if (!after.includes(path)) actions.push({ path, source: null });
      for (const path of after) actions.push({ path, source: join(directory, "data", path) });
    }
  }
  return actions;
}
export const dataCleanupAdapter: CleanupAdapter = { prepare, stage };
