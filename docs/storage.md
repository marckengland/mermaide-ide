# Storage, retention, and backups

Open **Mermaide: Open Storage** to inspect seven categories: sessions, telemetry, snapshots, stored tool output, code graph, docs cache, and installed agents. The page also shows protected configuration, runtime files, and recovery copies.

Space means allocated file blocks on macOS. Shared files count once. Directory metadata and shared filesystem extents are not apportioned. Platforms without allocated-block information show logical estimates. An unreadable category is unavailable, rather than zero.

## Retention

| Category | Default |
| --- | --- |
| Sessions | 180 days |
| Telemetry | Keep indefinitely |
| Snapshots | 50 per workspace, 7 days, 2 GiB |
| Stored tool output | 14 days |
| Docs cache | 90 days since last use |
| Code graph and installed agents | Explicit cleanup |

An empty age field means keep indefinitely. Saving settings changes the policy without deleting retained data. Use a category's **Clean** button, then choose **Apply retention limits** to apply it. Alternatively, clean all unprotected records in that category.

The native host stops its idle Core and opens a read-only plan. Review the exact records, reasons, protected count, and recovery notice. Choose to keep a recovery copy, permanently remove the reviewed data, or cancel. Another Core owning the same data prevents maintenance; it is never killed. Finish or stop pending turns and reviews first.

Removal runs oldest first. Pinned sessions, nonterminal turns, pending attention, and active rewinds protect their session families. Session deletion removes related database records transactionally. Snapshots are a separate category: protected checkpoint and rewind trees survive Git garbage collection. Snapshot size selection measures a privately compacted repository, so shared compressed objects are not charged repeatedly. Protected trees and minimum Git metadata can prevent reaching a very small limit.

Docs-cache age uses the later of modification and filesystem last-access time. Filesystems that do not update access times can provide less precise last-use evidence. Tool-output age uses modification time. Missing future-feature directories are empty.

Telemetry cleanup removes raw provider usage, touched-file detail, and router alternatives. It retains exact financial facts, timestamps, normalized tokens, price snapshots, provider totals, known/unknown status, and budget receipts. Historical usage and calendar, session, and spec budgets continue to use the same ledger. Cleanup never releases an unresolved charge.

Keeping a recovery copy does not free that copy's space. The result distinguishes recoverable bytes from actual net space reclaimed, including maintenance overhead. Small deletions can reclaim zero bytes. Migration backups and local recovery copies are protected from category cleanup. Migration backups remain in their category’s usage totals; local recovery history appears with protected data. Export the data and keep a separate backup before choosing permanent removal.

## Export and import

Use **Export backup** to choose one .mermaide-backup file. Export stops the owning Core while taking consistent database copies, including WAL contents. The archive contains a versioned manifest, per-file SHA-256 hashes, configuration, session and telemetry databases, and other retained data beneath the selected user-data and configuration roots.

Use **Import backup** to inspect the manifest before replacement. Keep its workspace namespaces, or explicitly move one stored namespace to the current workspace. The native host verifies the archive again, migrates supported databases in private staging, and journals replacements before installing them. A failed or interrupted operation recovers before Core opens its databases.

Import replaces matching files and preserves unrelated local files. It does not replace the user-data root or move its maintenance lock. A newer database version is refused before local data changes. After verified installation, Core stays stopped while you choose **Keep imported data** or **Undo import**. Closing that final dialog rolls the import back. Keeping the data restarts Core; later writes can make the retained recovery receipt stale.

The archive excludes OS keychain values, run files, attach tokens, ownership locks, prior configuration approvals, local cleanup/recovery history, and machine-local Git hooks, executable Git configuration, and external object sources. Its manifest lists omissions, including links that were not followed. Imported configuration needs a fresh review. Workspace source files and configuration stored in the project checkout remain with that checkout; this archive covers Mermaide's selected user roots.

Managed task worktrees are also omitted, including their project files, Git pointers, registry, and execution state. Their size remains visible in ordinary storage inventory. Use [task worktree commands](worktrees.md) for reviewed cleanup and keep a separate project backup for unmerged work.

Preserving namespaces keeps history associated with its original workspace identity. Explicit mapping updates owned namespace paths and known accounting/decision workspace references. It does not rewrite historical source text or file provenance. Stored attachments or outputs can need fresh admission at the new location.

## Offline CLI

The same operations are available without the IDE:

~~~sh
mermaide data summary --json
mermaide data export /backup/work.mermaide-backup --json
mermaide data inspect /backup/work.mermaide-backup --json
mermaide data import /backup/work.mermaide-backup --approve MANIFEST_SHA256 --overwrite --json
mermaide data clean-plan tool_output --mode retention --json
mermaide data clean-apply PLAN_ID --approve PLAN_SHA256 --confirm --recovery keep --json
mermaide data undo RECOVERY_ID --json
mermaide data recover --json
~~~

Copy the manifest hash returned by **inspect**; copy the cleanup hash returned by **clean-plan**. A cleanup plan expires after 30 minutes. Content, identity, or policy changes require a fresh preview. Added files are not silently added to a reviewed cleanup.

Every command accepts **--data-dir DIRECTORY** and **--config-dir DIRECTORY**. Use the same roots for inspection, application, and recovery. Close all Cores using those roots. To map a workspace during import, add **--map-workspace OLD_32_HEX_HASH=/existing/workspace** for each distinct source. The destination directory must exist.

**undo** validates all recovery copies and current targets before changing any file. It refuses to overwrite newer edits. Restarted Core services can also change a database or recreate local approval state, making an old recovery receipt inapplicable. Keep a separate exported archive for long-term recovery. **recover** rolls back interrupted installation; repeating it is safe.

## Restore telemetry for a version 5 Core

Telemetry migration 6 adds decision rejection receipts and saves the prior database as `telemetry.db.bak-5` beside `telemetry.db` in the Core data directory. A version 5 Core refuses a version 6 file. If you need to run the older Core, recover the named version 5 copy before starting it.

1. Quit the IDE and all Cores that use the data directory. Wait for them to close their SQLite connections. If `telemetry.db-wal` or `telemetry.db-shm` remains, reopen and cleanly close the current Core before continuing.
2. Locate `telemetry.db.bak-5`. If it is missing, keep the current database in place and use the current Core or a known version 5 backup.
3. Copy `telemetry.db` to a private archive outside the data directory. Keep that archive for the current Core. It contains decisions and receipts written since migration.
4. Copy `telemetry.db.bak-5` to an unused temporary name beside `telemetry.db`. Rename the temporary copy over `telemetry.db`, leaving the named backup and archive in place.
5. Start the version 5 Core. The restored copy contains telemetry up to the migration. A subsequent version 5 startup opens the same schema without applying a migration.

This procedure replaces only `telemetry.db`. Keep the workspace databases, including session history, in place. Preserve the schema version recorded inside each copy. See [Decisions](decisions.md).

## Boundaries

Archive processing streams bounded chunks. Current limits are 50 GiB of uncompressed file data, 100,000 files, two million records, and 128 KiB per record. Inventory is bounded at 100,000 entries and 64 directory levels. The native host also bounds each JSON receipt or preview at 64 MiB. An incomplete inventory refuses destructive execution. Archives reject case and Unicode aliases, noncanonical managed database names, and platform-reserved path names. Offline maintenance safely initializes a missing owned configuration root; metadata-only inspection does not.

Operations require enough temporary space for verified staging and recovery copies. They are offline, so another workspace using the same user data can delay them. File identity and hash checks detect reviewed-target changes; these controls do not isolate data from another malicious process running as the same operating-system user.

No provider request is needed for inspection, retention settings, cleanup, export, import, or recovery. Local macOS checks do not establish Linux, Windows, live-provider, or manual assistive-technology coverage.
