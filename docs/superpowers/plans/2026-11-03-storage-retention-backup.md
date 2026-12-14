# Storage, retention, and backup implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline, task by task. The user authorized continuous execution in prerequisite order and routine fixture corrections. Preserve the dirty checkout, take a phase snapshot, and do not commit, change dependencies, or spend provider credit.

**Goal:** Complete task 24.4 with category usage, reviewed cleanup, configurable retention, and portable archives whose contents are verified before import.

**Architecture:** Put filesystem inventory, maintenance, archive, and cleanup helpers in the existing storage package. Inject database migration and accounting adapters from the CLI to preserve package direction. The Storage panel reads through narrow Core routes; native host actions select archive paths and coordinate offline maintenance. Reuse the supervisor's stop/start lifecycle and existing SQLite exclusive-lock helper.

**Tech stack:** Existing Node 24, TypeScript, SQLite, Zod, React, and built-in streams, crypto, and gzip. No new package or dependency.

**Spec:** R52.3–5 and R52.9–11; `.kiro/specs/mermaide-ide/design.md`, Data lifecycle and migrations; task 24.4.

## Global constraints

- Defaults: sessions 180 days; telemetry kept with rollups retained forever; snapshots 50 per workspace, 7 days, and 2 GiB; tool output 14 days; docs cache 90 days since last use.
- Show sessions, telemetry, snapshots, stored tool output, code graph, docs cache, and installed agents separately. Missing owned directories count as empty. Unreadable directories are unavailable, never a fabricated zero.
- Prune oldest first. Preview the exact affected categories and restorable records before deletion. Changing a setting does not silently delete restorable data.
- Never delete workspace source files, follow symlinks outside managed roots, export OS keychain values, restore runtime connection tokens, or carry configuration trust across import.
- Preserve budget accounting, historical known/unknown cost, and normalized rollups when raw telemetry expires. Cleanup cannot turn an unresolved charge into free budget.
- All destructive execution and round-trip tests use isolated temporary roots. Do not clean or import the developer's actual data during this implementation.
- Existing requirement/task IDs stay unchanged. All source and public instructions work without the private docs checkout.

## Review focus

- A path or symlink changes between preview and execution: stop before touching an unreviewed target. Task 1 and Task 3 test this race.
- Another Core starts during import or cleanup: maintenance owns the gate and all relevant workspace locks first. Task 2 tests two real processes.
- A hostile archive has valid self-declared hashes: reject traversal, duplicate paths, links, oversized records, runtime credentials, and newer schemas before replacing data. Task 2 tests these cases.
- Raw usage expires while an old session or unresolved budget remains: compact accounting and all-time usage stay exact. Task 3 tests budget and receipt boundaries.
- Restore fails after replacing the first root: recover the exact previous roots and never activate imported executable configuration without review. Task 2 tests injected failure and a repeat recovery.

## Task 1: Category inventory and versioned retention policy

Files: `core/packages/storage/src/lifecycle/{types,inventory,settings}.ts`, protocol lifecycle schemas, and new storage tests.

Interfaces:

- `StorageCategory`: `sessions | telemetry | snapshots | tool_output | code_graph | docs_cache | agents`.
- `DataRoots`: canonical `dataDir` and `configDir`, with an explicit registry of managed category paths. Do not discover deletion targets by substring matching.
- `inspectStorage(roots): Promise<StorageReport>`: per-category allocated file bytes, entry count, availability, and separately identified protected/other bytes. Shared files count once; symlinks are reported without walking their targets.
- `readRetention(roots): RetentionPolicy` and `writeRetention(roots, patch, expectedRevision): RetentionPolicy`: schema version 1, explicit null for unlimited age, atomic private writes, and optimistic revision checks.

- [x] Write tests for all seven categories, missing and unreadable roots, nested roots without double counting, symlink escapes, byte changes, exact defaults, invalid limits, and stale policy revisions.
- [x] Observe missing-module failures, implement the bounded walk and policy store, and rerun the focused tests.
- [x] Run typecheck and the configured standard check before closing this task's implementation boundary.

## Task 2: Maintenance, hashed archives, and tested recovery

Files: `storage/src/lifecycle/{maintenance,archive,restore}.ts`, CLI `data.ts` and command parsing, bridge maintenance lifecycle, and new process/archive tests.

Interfaces:

- `withDataMaintenance(roots, operation)`: acquire a user-data maintenance SQLite lock, then all relevant workspace ownership locks. Core startup briefly takes the same gate while claiming a workspace. Any occupied lock refuses maintenance before mutation.
- `exportData(roots, destination, options): Promise<ArchiveReceipt>` and `inspectArchive(path): Promise<ArchiveManifest>`.
- `importData(roots, archive, options): Promise<RestoreReceipt>`: verify into private staging, run current database migrators there, create a recovery journal, replace only reviewed files inside the selected roots, and recover on failure. Keep the root directories and maintenance lock stable throughout replacement.
- `recoverDataRestore(roots): Promise<RecoveryResult>`: repeatable recovery of an interrupted root replacement, run before a Core opens its databases.
- CLI: `mermaide data export <archive>`, `mermaide data import <archive>`, and inspection/recovery commands with explicit roots and JSON receipts for native host use.

- [x] Add a complete temporary-data round trip covering config, sessions, telemetry, memory-bearing data, and snapshots. Assert exact original data after recovery and unchanged unrelated files.
- [x] Add real competing-process maintenance/startup tests; reject an active Core without killing it.
- [x] Use a versioned, gzip-compressed record stream with bounded chunks and a hashed manifest. Stream large files; do not buffer an archive in memory. Validate canonical relative paths, uniqueness, file type, sizes, hashes, and complete termination before installation.
- [x] Exclude transient run files, ownership locks, attach tokens, and configuration approval caches explicitly in the manifest. Include an inventory of omitted runtime data. Imported config must enter the existing review/quarantine flow.
- [x] Back up databases consistently, including WAL contents. A newer database/schema is refused while the destination remains unchanged. Preserve workspace namespaces; expose explicit workspace remapping rather than silently assigning another workspace's history.
- [x] Test truncation, hash mismatch, duplicate/traversal/platform paths, symlinks, decompression/size limits, stale source files, newer schemas, failure between root replacements, and repeat recovery.
- [x] Run focused CLI/bridge/storage tests, typecheck, and standard checks. Record the tested restore procedure before adding destructive cleanup.

## Task 3: Reviewed cleanup and oldest-first retention

Files: `storage/src/lifecycle/{cleanup,retention}.ts`, session/checkpoint adapters, telemetry retention/rollup adapter and any additive migration, snapshot/output cleanup adapters, and new tests.

Interfaces:

- `prepareCleanup(roots, request): Promise<CleanupPlan>`: category, exact candidates, retained/protected records, ordered reasons, disk estimate, recovery options, and content identity.
- `applyCleanup(roots, { planId, approvalHash, confirmed }): Promise<CleanupReceipt>`: revalidate the plan under maintenance locks and remove only reviewed candidates.
- Retention applies the policy through the same preview/execution mechanism. Data still restorable requires the notice and an explicit user action. Preview and setting changes are read-only with respect to retained content.

- [x] Test every category independently, oldest-first selection, session age, all snapshot limits together, tool-output age, docs last-use age, unlimited telemetry, and missing future-feature directories.
- [x] Keep pinned/active or otherwise protected state explicit. Delete session relationships transactionally and preserve unrelated sessions, parents/children, pending receipts, and snapshot references.
- [x] Preserve compact accounting facts and permanent rollups when expiring raw call details. Use a common historical read source for usage, forecasts, receipts, and budget history. Test identical known spend, unknown counts, provider totals, and day/month/session/spec budget decisions before and after retention.
- [x] Recheck filesystem identity immediately before mutation. Test a source replaced by a symlink, growth, new candidates after preview, stale approval hashes, partial failure, cancellation, and successful recovery.
- [x] Native cleanup offers backup/recovery choices before permanent removal. Report actual reclaimed bytes separately from recoverable bytes; never claim a moved file has freed disk space.
- [x] Run focused retention, snapshot, output, usage, and budget regressions, then standard checks.

## Task 4: Storage page, native actions, and complete verification

Files: authenticated storage settings/inventory routes, extension panel/command and narrow grants, `webview/storage/`, native archive/cleanup handlers, guides, four-theme tests, and packaged smoke checks.

- [x] Add authenticated, strictly validated inventory/settings APIs. Only the owning native host chooses filesystem destinations and invokes offline operations; a webview cannot supply an arbitrary path for deletion or import.
- [x] Coordinate idle checking, supervisor stop, offline maintenance, recovery, and restart. Refuse maintenance when another Core still owns data. Surface errors without hiding the previous data or restarting into a partial restore.
- [x] Build the seven-category usage view, retention form, preview, and native cleanup/import/export actions using the existing theme. Show unavailable data and protected/recovery usage honestly.
- [x] Test stale replies, policy conflicts, per-category actions, exact plan approval, keyboard behavior, error/recovery states, and malicious host requests.
- [x] Verify production bundles under all four themes with axe and CSP, and exercise export/import/cleanup against an isolated packaged fixture with no provider request.
- [x] Document defaults, scopes, permanent deletion, recovery, portable namespaces, excluded credentials/runtime trust, and platform limits.
- [x] Run one fresh final review against the phase snapshot, fix material findings with observed regressions, and run `npm run check`, `npm run check:full -- --ide`, `npm run eval:spec -- --strict`, and `git diff --check`.
- [x] Mark 24.4 complete only after its acceptance evidence passes, then continue to the next ready task.

Offline maintenance makes multi-Core cleanup and import less convenient. It avoids a new shared online-write protocol, and its lock and recovery invariants can be tested with real processes before any user data is removed.
