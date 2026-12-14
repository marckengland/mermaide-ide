# Durable jobs implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans inline with TDD and one independent final review. No commits or publication.

**Goal:** Persist accepted work and parent/child handoffs so restart reconciles committed intent without losing tasks, broadening capabilities, or accepting duplicate continuations.

**Architecture:** Add migration18 and a SQLite jobs/outbox store in the existing Core database. Turn admission captures a bounded immutable agent snapshot and uses leased, fenced job state. Delegation commits child assignment and parent wait before deferred dispatch; cached returns are accepted once per attempt. The spec runner persists its orchestration checkpoint and uses stable per-attempt turn keys. The daemon starts recovery; diagnostics-only Core does not.

**Tech stack:** Existing TypeScript, SQLite/better-sqlite3, Zod, protocol/server/CLI; no dependencies.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R44.2/R44.13/R44.14; `design.md` Durable queue and Durable handoffs; task19.1.

## Global constraints

- Keep requirement/task IDs stable. Migration18 is additive; never edit released migrations.
- No dependency changes, publication, credentials or paid model calls. Preserve existing dirty work.
- Use normal Core policy, trust, sandbox, checkpoints, verification and accounting. Keep uncertain side effects interrupted; no exactly-once external execution claim.
- Private payloads/snapshots stay out of job-list responses and logs. Bound snapshot and request sizes.
- Dispatch follows committed intent. Attempt/fence identity guards late completion and cancellation.
- Agent snapshots retain inherited restrictions and inline MCP identity; changed/missing admission fails closed.
- Schedule/monitor/remote trigger implementations remain other tasks; this adds their queue substrate only.
- Updates request a durable dispatch pause and wait for active work to reach a safe boundary. No automatic updater is added.
- Standard and full gates run sequentially, under Node24 with memory credentials/local fakes.

## Tradeoffs and rollback

Transactional outbox and lease fencing are established patterns and already selected in the accepted design. Reuse the turn engine rather than create another execution path. Strict snapshot matching can block recovery after an agent/configuration change; it prevents silent capability substitution.

Migration18 uses the current pre-migration backup and newer-schema refusal. Rollback leaves additive tables intact and uses a compatible binary; restoring an older backup requires explicit offline data recovery and can discard later writes. Tests prove backup/data retention and refusal; no live user database is migrated here. Keep the local phase snapshot because no commits are authorized.

## Review focus

1. A crash at every assignment/dispatch/return boundary preserves accepted work and never creates a second child or accepted parent continuation for one attempt.
2. Cancelled, superseded or expired-lease workers cannot complete current work or resume a newer parent; all transitions and checkpoints are fenced.
3. Restart retains exact admitted custom definitions, inherited restrictions, and MCP ownership, or refuses recovery before any model/tool call.
4. Spec recovery reuses session/model/turn identity and fresh verification, does not replay uncertain effects or mark stale/unverified tasks complete.
5. Queue controls, shutdown, diagnostics, update draining and data maintenance respect active work; APIs expose bounded metadata without private source or credentials.

## Task 1: durable storage and migration

Files: storage `jobs.ts`, migration18, exports; storage fault/migration tests.
Interfaces: `JobStore` admits/claims/checkpoints/finishes/cancels jobs under fence tokens; atomic delegation assignment/outbox/cached return; durable pause/drain metadata.

- [x] Write failing tests for rollback, competing claims, expired leases, stale completions, immutable payloads, cancellation and duplicate/late returns.
- [x] Add tables/indexes and bounded validation. Use the same database transaction as turns/sessions.
- [x] Verify migration17 backup/retention, downgrade refusal and restored job data. Additive exact-list/version fixtures may be corrected without asking.

## Task 2: engine admission, snapshots and handoffs

Files: engine turn engine, engine/subagent host, admitted-agent snapshot helper; engine restart/fault tests; CLI wiring.
Interfaces: optional jobs port for old isolated harnesses; production always uses jobs. Deferred submit/dispatch prevents work before outbox commit. Returns bind parent turn/call, assignment attempt and child turn.

- [x] Regression coverage: crash-before/after-dispatch, child-complete/parent-persist, duplicate/stale return, cancellation and parent restart tests.
- [x] Persist admitted definitions/restrictions before dispatch; recover only matching current admission and inline ownership.
- [x] Lease/heartbeat running jobs; fence transitions and preserve existing uncertain-effect interruption. Cached task results follow the normal tool-result/history pipeline once.
- [x] GREEN existing subagent/turn/custom-agent tests and new durable fault cases.

## Task 3: spec jobs and recovery checkpoints

Files: specs runner and queue port; CLI recovery coordination; real/fake spec restart tests.
Interfaces: stable job/turn operation keys, source approval identity, session/model/attempt/verification checkpoint; resume committed work, not a new task.

- [x] Regression coverage: restart during queued work, model execution, verification, between tasks and after receipt writes; stale inputs and uncertain hook effects block safely.
- [x] Persist orchestration before work, reuse existing turn/session, and re-run verification where required. Retain max attempts and original model binding.
- [x] Cancellation is durable before abort; shutdown preserves recoverable work. Recovery excludes diagnostic-only Core.
- [x] GREEN runner/board/verification regressions and migration/portable retention checks.

## Task 4: queue control, review and full proof

Files: job metadata/control protocol/API and CLI, packaged smoke, public guide/design/task/status/backlog.

- [x] Regression coverage: auth/ownership/privacy, list bounds, cancellation and pause/drain/resume tests. Pausing stops new root dispatch while in-flight work reaches its safe boundary.
- [x] Prove real Core/daemon crash recovery, same child/session identities, once-only parent return, retained source restrictions and queue state with local fake models.
- [x] One fresh independent whole-phase review; material fixes RED→GREEN in one pass.
- [x] Run `npm run check` then `MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide`; inspect all results and keychain guard.
- [x] Document exact scope/limits and observed evidence. Strict spec/local links/phase whitespace and stable IDs; only then mark19.1 complete.

Final verification (2026-11-06): configured standard gate and final full IDE gate passed on macOS, Node 24.21.0. Final full run: 12m 47s, 3,724 Core tests/647 files, 15 existing skips, 160 script tests, all packaged checks, zero OS-keychain loads. Linux/Windows and live-provider/keychain evidence remain unverified. No dependencies, paid model calls or project Git actions.
