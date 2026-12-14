# Task 15.6: Doctor and reviewed support bundles

> **For agentic workers:** Use superpowers:executing-plans inline. Preserve the dirty checkout. Do not publish Git changes or change dependencies. Routine fixture corrections preserve behavioral assertions.

**Goal:** Implement R42.1–R42.5 through the existing CLI, authenticated Core API and native IDE views.

**Architecture:** A Core-owned checks registry collects bounded pass/warn/fail results with fixes from existing subsystem services. A separate allowlisted projection produces immutable, expiring support previews and a ZIP containing exactly those reviewed bytes. The native Doctor tree and CLI share Core reports; the host reviews each bundle file before saving locally.

**Tech stack:** Existing TypeScript, Zod, Fastify, vscode APIs and Node standard-library hashing/CRC32. No new dependencies, automatic repairs, model inference or upload.

## Boundaries and tradeoffs

- Check configured provider credentials/reachability through the existing provider directory and audited Egress using metadata GETs only. Missing keys and unsupported checks stay explicit. Add cancellation, response limits and per-check deadlines.
- Keychain checks read its index without writing a probe credential. Sandbox, MCP, connector and hook diagnostics inspect current state without enabling services or executing hooks. Graph supervision is absent until 9.1; report that fact with a fix. Check Node/Core/protocol compatibility.
- Export a structural effective-config summary and typed diagnostic logs for the last seven UTC days. Never export raw log messages, config values, file contents, prompts, paths, endpoint URLs, credential names/values or arbitrary subsystem error text. This loses some debugging detail but protects data that pattern redaction cannot identify.
- Rotate bounded metadata-only logs in the private Core data root. Read only fixed dated regular files without following symlinks. Revalidate loaded records through strict schemas and discard unknown data.
- Bundle previews expire after five minutes and are capped in count/bytes. A confirmation supplies the exact preview digest; changed, missing and expired previews cannot download. Download never collects data again.
- Use a small ZIP method-0 writer with native CRC32, fixed safe ASCII member names and bounded in-memory files. Follow PKWARE APPNOTE 6.3.10 record layout, without copying implementation code. Compression, encryption, ZIP64 and archive extraction are excluded. Verify interoperability with Python's standard zipfile reader.
- Reuse native tree, quick-pick, read-only document and save-dialog controls. No new webview framework. These choices make raw-log debugging and large support archives harder; broader collection needs a separate privacy contract.

## Review focus

1. Untrusted config/errors/log records cannot smuggle secrets, source content or arbitrary paths into a support file.
2. Expiry, concurrent refresh and changed source state cannot replace already reviewed ZIP bytes or bypass explicit save confirmation.
3. Provider checks cannot perform inference, follow unsafe redirects, consume unbounded bodies, escape Egress policy or outlive their cancellation/deadline.
4. Doctor stays useful when a subsystem is missing, denied, invalid or disconnected, without starting MCP/hooks/graph or modifying configuration.
5. CLI/native/API results agree; each reviewed file is read-only, cancelled exports write nothing, and packaged native save yields an interoperable ZIP with zero model calls.

## Task 1: checks registry and subsystem adapters

Files: CLI `doctor/registry.ts`, `doctor/runtime.ts`, providers `directory.ts`, protocol `doctor.ts` and focused tests.

Interfaces: `DoctorRegistry.register({id, category, label, fix, run(signal)})`, `run(signal)` returns `DoctorReport`; runtime captures provider/keychain/sandbox/config/hooks/MCP/version state through existing services.

- [x] Write failing checks for pass/warn/fail, duplicate IDs, exceptions, timeout/abort, bounded concurrency and unavailable services.
- [x] Implement the registry, protocol schemas and adapters with static result codes/fixes and redacted local labels. Bound provider metadata reads and cancel underlying requests.
- [x] Verify missing credentials, denied keychain, failed/disabled MCP, invalid connectors/hooks, missing graph and incompatible versions. Assert zero inference and no service activation.

## Task 2: safe support previews, logs and ZIP

Files: CLI `doctor/support.ts`, `doctor/logs.ts`, `doctor/zip.ts` and tests.

Interfaces: `prepare()` returns `{id, digest, expiresAt, files}`; `download(id,digest)` returns the exact reviewed ZIP. Structural config/log/report schemas reject free-form source fields.

- [x] Observe failing canary, hostile-field, nested-content, symlink, byte/count/age, expiry, digest and concurrent-snapshot regressions.
- [x] Implement bounded dated log rotation, safe projections and immutable preview retention. Never read project files or raw logs for support collection.
- [x] Implement ZIP method-0 records from the format specification. Check exact file equality and CRCs with Python zipfile; reject duplicate/traversing/oversized members.

## Task 3: authenticated API and CLI

Files: protocol routes/exports, server service port/handlers, CLI `args.ts`, `main.ts`, `doctor/command.ts`, `serve.ts` and route/live/subprocess tests.

Interfaces: `GET /mermaide/v1/doctor`; `POST /mermaide/v1/doctor/support`; `POST /mermaide/v1/doctor/support/{id}` with the reviewed digest. `mermaide doctor [--json] [--workspace <dir>] [--data-dir <dir>]` attaches or starts an owned Core and closes it normally.

- [x] Test CLI parsing/output/exit status, auth/Host guards, service absence, exact preview download and cancellation.
- [x] Wire services without adding workspace dependencies or migrations. Use registry/report schemas at every boundary.
- [x] Run real Core with local fake provider metadata; assert no generation, no writes from checks and unchanged project configuration.

## Task 4: native Doctor view and review-before-save

Files: extension `doctor/ui.ts`, registration, manifest/NLS and native host tests; packaged `doctor-smoke.mjs` integration.

- [x] Test native status/fix rows, refresh, disconnected/errors, read-only per-file previews, cancellation, explicit final save and exact digest binding.
- [x] Register Doctor tree and Open/Refresh/Export commands through existing VS Code APIs. Keep bundle bytes in host memory, not webview commands or workspace files.
- [x] Verify actual packaged rows, previews and saved ZIP, with no model calls and no secret/file-content canaries.

## Task 5: review, full verification and documentation

- [x] Run narrow suites, then one independent whole-phase review. Fix material findings with failing-then-passing regressions; preserve baseline changes.
- [x] Run `npm run check` and `MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide`; inspect all results and OS-keychain guard.
- [x] Document Doctor usage, support schema/privacy/retention, platform/network limits and exact observed verification. Update design/status/task15.6 without changing IDs. Run strict spec and local-link validation.
