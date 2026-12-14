# Doctor and support bundles

Doctor reports provider, keychain, sandbox, graph, MCP, connector, hook, and version health. Each result has a pass, warn, or fail status and a suggested fix. Checks use provider metadata endpoints; they do not send model prompts or run hooks.

## Run Doctor

Run `mermaide doctor` in your workspace, or choose **Mermaide: Open Doctor** in the Command Palette. Use **Refresh Doctor** to repeat the checks. The CLI also accepts `--workspace <directory>`, `--data-dir <directory>`, and `--json`.

The CLI attaches to an existing workspace Core. If none is running, it starts a temporary Core in diagnostic mode and closes it afterward. This mode does not start MCP commands, background spec checks, board workers, companion services, or project configuration synchronization. It still creates private Core state and diagnostic logs. An attached, regular Core may already have background services running.

Provider checks require network access and any configured credentials. They use the existing Egress policy, refuse redirects, bound response sizes, and time out. Missing credentials or unavailable services produce explicit results. Doctor does not repair configuration, sign in, or enable servers. MCP servers remain stopped in standalone diagnostic mode. Until task 9.1 supplies graph supervision, graph health reports unavailable.

Reports inspect up to 48 providers, 32 connector entries, and 32 MCP servers per snapshot. Larger inventories need separate inspection. Each check has a five-second deadline and a report has a twenty-second deadline; timeouts remain explicit.

CLI exit codes are 0 for completed checks without failures, 1 for a failed or incomplete report, 2 when Doctor cannot connect or start, and 130 for cancellation. Warnings alone do not cause a nonzero exit.

## Save a reviewed support bundle

1. Choose **Mermaide: Export Support Bundle**.
2. Open each listed file. Review its read-only document, then choose **Continue review**.
3. After reviewing every file, choose **Save reviewed ZIP…** and select a local destination.

Canceling before the save writes no bundle. The ZIP contains the exact previewed bytes; its digest binds the review to the download. A preview expires after five minutes. Start another export if it expires. Mermaide saves locally and does not upload or share the bundle.

## Bundle contents and limits

The archive contains `doctor.json`, `config.json`, and up to seven dated files under `logs/`. Doctor data includes check IDs, categories, statuses, and codes. Configuration data includes structural counts and states. It excludes configuration text, source names and paths, URLs, credential references, and credential values. Project file contents are never collected.

The logs are dedicated metadata-only diagnostic records, covering Core startup, Doctor completion, and support preparation. They are not historical Core stderr or model/tool transcripts. Collection includes valid records from the current UTC day and six preceding days. Invalid, linked, unreadable, oversized, or out-of-window files are omitted. Missing records reduce debugging detail; a ZIP is not proof that every operational event was captured.

Each log file is limited to 128 KiB and 256 records per day. A bundle has at most nine files and 1 MiB of content. Core retains at most four frozen previews in memory. ZIP members use the standard uncompressed format; the archive is not encrypted. Review it before sharing through a channel you choose.

macOS is the current verification target. Windows private CLI attachment remains unavailable pending its platform work. Linux and Windows Doctor behavior, real provider credentials, OS-keychain prompts, and manual screen-reader use require separate verification. Automated checks use local fake providers and memory credentials.
