# Action audit log

Mermaide records action metadata in `<data directory>/audit/actions.jsonl` (R44.7, task 19.6). All workspace Cores using that data directory share one ordered chain. The Core protects this directory from agent file tools and sandboxed processes.

## Inspect actions

Run **Mermaide: Inspect Action Audit Log** to open a read-only snapshot of the latest 50 entries for the current workspace. The snapshot includes the chain health and an older-entry cursor. Use the CLI to read older pages:

```sh
mermaide audit --verify --json
mermaide audit --before 123 --limit 50 --json
mermaide doctor --json
```

`audit --verify` and Doctor check the shared chain, including other workspaces, against the retained local receipts. Action pages contain only the attached workspace's records. Shared sequence numbers, total counts and the shared head remain visible. A normal page checks the current head and any changed file prefix; its `verification` is `head`, not proof of a fresh full scan. `--verify` reports `full`.

Inspection can attach to an existing Core or start a temporary diagnostics-only Core. The temporary Core does not recover jobs, start agents, append audit records or perform model inference. Inspection never repairs a pending line. Doctor's support bundle includes only the audit check's status and suggested fix; it excludes action records and the receipt database.

The authenticated API is `GET /mermaide/v1/audit`, with optional `limit` (1–100), `before` (exclusive sequence cursor), and `verify=true`. It has no write or repair operation. Requests cannot choose another workspace or a file path. Failed or incomplete integrity checks return no action entries.

## What a record means

Each JSONL line has a version, global sequence number, workspace hash, UTC timestamp, previous hash and its own SHA-256 hash. Records use a fixed schema and JSON field order. Version 1 hashes the UTF-8 bytes of `mermaide.actions.v1\n` followed by the JSON object without its final `hash` field. The first `prev` value is 64 zeros. The terminating newline separates records and is not part of the hash.

The log records Core lifecycle and state events, tool lifecycle and execution intents, approval and review intents, model-call and usage observations, durable job intents, and monitor check/trigger intents. High-volume text and reasoning deltas are omitted. Entries marked `intent` prove admission was recorded before the operation; they do not prove that a later transaction committed or that the operation succeeded. Completion/state observations provide additional evidence when available. A crash can leave an intent with no observed result.

Only closed metadata is retained. The log excludes prompts, model text, tool arguments and output, file paths, monitor names, job payloads, free-text answers, provider names and credentials. Core-generated session, turn and attention IDs support correlation. Provider-controlled call identifiers and job/run identifiers are hashed; unknown tool names become `other`. Hashes support correlation, not secrecy for guessable identifiers. Audit metadata is still private operational information.

## Integrity and interrupted publication

Three private files are involved:

| File | Purpose |
| --- | --- |
| `actions.jsonl` | Append-only, inspectable chain |
| `actions.db` | Durable receipts and saved publication head/byte count |
| `actions.lock.db` | SQLite coordination between workspace processes |

Files use private owner permissions on POSIX; directory, link and file-identity checks reject unsafe paths. Windows permission bits do not express ACL protection; use an owner-private data directory. Windows runtime behavior requires its platform verification gate.

A writer takes the existing SQLite exclusive lock, commits one receipt, appends and flushes its exact JSONL bytes, then advances the saved publication watermark. SQLite releases the lock if a writer dies. A subsequent writer can finish an interrupted committed receipt only when the bytes after the published watermark are an exact prefix of that receipt. It appends the missing suffix; it never truncates or rewrites existing bytes. Foreign trailing bytes, altered records, reordering, removed published entries and missing published tails block new work.

Health states are `healthy`, `absent`, `pending`, `invalid`, `unavailable`, `busy` and `limited`. `complete: false` must not be interpreted as healthy. Full verification is bounded to 64 MiB and about three seconds of scanning; lock acquisition is bounded to five seconds for writers and 250 ms for inspection. A larger chain or unavailable lock can produce an incomplete result. No automatic rotation or deletion is configured.

Lock contention refuses the current action without permanently closing admission. Up to 256 closed metadata observations can wait in memory during contention; they must flush before another audited effect is admitted. Their local health is pending and pages contain no entries until flushed. A crash can lose those unflushed observations, while earlier durable intents remain. Queue overflow or a non-contention failure closes admission until restart.

If recording fails, Core blocks subsequent audited work, including new turns, model calls, tool execution and approval grants. Inspection, Stop, cancellation and failure settlement remain available. An already admitted external operation may finish; a durable intent is not a rollback mechanism. A non-contention observation failure latches admission closed for that Core until restart, even if filesystem access later recovers.

Retain damaged evidence and inspect Doctor. Restore a known-good, consistent pair of `actions.jsonl` and `actions.db` while all Cores using the directory are stopped, then restart. Do not delete the log to clear an error. There is no automatic repair command.

## Backups and trust boundary

Back up the audit directory while its Cores are stopped; retain the JSONL and receipt ledger together. A portable workspace export does not transfer the global audit ledger or its local trust. Copying just one file, rotating the JSONL or restoring an older log against a newer ledger invalidates the pair. Retain the original evidence separately before any deliberate restoration.

The ledger detects edits and truncation relative to retained local receipts. This is not a signed log, an external trusted timestamp, an operating-system security journal or proof that all machine activity was recorded. An owner or administrator who rewrites or removes both the chain and ledger can replace local history. Retroactive coverage of activity before task 19.6 is not provided.

The sequencing and deterministic representation follow established audit-log practice described by [RFC 5848](https://www.rfc-editor.org/rfc/rfc5848) and [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785). This format implements neither complete protocol; it uses a closed local schema rather than a general JSON canonicalizer.
