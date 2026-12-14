# Custom commands implementation plan

> **For agentic workers:** Use `superpowers:executing-plans` inline, with TDD and one final fresh review. The user's standing instruction authorizes execution without another plan approval pause.

**Goal:** Complete task 10.4 and R37.2–R37.4 with reviewed command templates shared by the IDE and terminal.

**Architecture:** Compile approved Markdown bytes through the existing SafetyGate. Extend the shared command dispatcher and its operation-key cache, and submit ordinary turns with command defaults. Persist an optional turn role so restart cannot lose the command's routing choice.

**Tech stack:** Existing TypeScript, Zod, YAML/schema validation, SQLite, React, Ink, Vitest and browser harnesses. No new dependencies.

**Spec:** `.kiro/specs/mermaide-ide/{requirements,design,tasks}.md`, R37.2–R37.4; `schemas/v1/command.schema.json`.

## Global constraints

- Preserve requirement/task IDs, built-in command names, existing policy floors and review gates.
- No commits, pushes, dependency changes, paid providers, real credentials, or host-keychain access.
- Keep the existing dirty workspace; record a phase snapshot before edits.
- Run configured checks under Node 24 with memory keychain settings, sequentially.

## Review focus

- A source changes after discovery: listing and invocation must reject its unreviewed bytes.
- Arguments contain replacement metacharacters or many placeholders: substitute literally and bound expansion before allocation.
- A queued turn restarts before routing: keep its command role and explicit model selection.
- A connector command has unsupported execution metadata: report/refuse it instead of silently dropping restrictions.
- A retry follows config reload: operation-key replay must retain the original result rather than submit the new template.

## Task 1: Compile reviewed templates

**Files:** new `core/packages/config/src/custom-commands.ts`, config exports and connector metadata; `config/test/custom-commands.test.ts`.
**Interfaces:** `compileCustomCommands({items, safety, reservedNames})` produces definitions containing name, description, template, optional agent/role/model, source item and approved identity. Consume `SafetyGate.approvedText` and schema `command`.

- [x] Write tests for native workspace/user precedence, built-in reservation, connector Markdown, changed sources, missing/empty metadata and literal bounded expansion; observe RED.
- [x] Compile only reviewed Markdown; refuse unsupported metadata. Keep source/provenance and the existing config precedence. Use a separate bounded literal expansion helper.
- [x] Run focused config tests; expect PASS.

## Task 2: Dispatch and preserve execution defaults

**Files:** protocol commands/schemas, engine commands/turn engine, storage turns/migrations, CLI serve/model-routing and new focused tests.
**Interfaces:** widen command names/listing without changing the built-in enum. Optional custom listing/invocation adapters on the existing dispatcher reuse its bounded operation-key cache. Custom execution submits the expanded prompt with turn-only agent/role/model defaults. Persist nullable `turns.role` in migration 13.

- [x] Write protocol/engine/storage regressions for custom listing, literal arguments, retries/reload, unavailable commands, same-session history, explicit model precedence, role persistence/recovery and unknown roles; observe RED.
- [x] Implement adapters and migration. Command agent metadata precedes the current agent; explicit turn/session model pins precede command model defaults; command role precedes the agent role while existing task-role precedence stays intact. Validate metadata before provider execution. Session defaults remain unchanged.
- [x] Run focused suites and a real loopback Core integration using fake models; expect PASS with zero calls for unapproved/invalid commands.

## Task 3: Surface, document and verify

**Files:** composer, terminal parser/model, all-theme browser fixture, packaged smoke, public guide/index/design/task/status.

- [x] Write regressions for custom source labels, filter/selection, reviewed config refresh and terminal parsing; observe RED.
- [x] Show native scope or connector provenance; refresh after config changes/quarantine; share the current command catalog with terminal parsing. Add a packaged reviewed template invocation using the fake provider.
- [x] Document authoring, literal placeholders, precedence, review, compatible connector scope and actual limits. Keep IDs stable; add R37.4 to task10.4's references.
- [x] Run `npm run check`, `npm run check:full -- --ide`, `npm run eval:spec -- --strict`, `git diff --check`; expect all PASS. One final fresh Astra read-only phase review; fix material findings RED→GREEN and rerun required checks, without a second review.

This approach makes future template languages and durable cross-restart command replay separate work. It intentionally supports literal `$ARGUMENTS` templates rather than shell or expression evaluation.

## Result (2026-11-04)

Implemented on macOS locally. The final platform check passed in 7m 51s: 3,043 Core tests across 432 files, 15 existing skips, 146 script tests, all four browser themes, IDE rebuild, and packaged reviewed-command discovery and invocation. Real Core and attached-terminal fixtures verify literal expansion, role/model choices, session history, refusal without provider calls, and retries. A database-reopen regression covers a queued turn before its first routing decision.

One fresh Astra review found two material issues; both have observed RED→GREEN regressions. Two minor gaps remain documented: discarded runtime diagnostics and empty draft creation for configured roles beyond the turn API's 200-character bound. The response cache stays runtime-scoped. Other operating systems, live-provider quality, and manual assistive-technology use remain unverified. No dependencies, commits, paid providers, or OS keychain operations were added. Final standalone and strict spec results are recorded in the local phase ledger.
