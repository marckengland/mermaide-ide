# Budgets and architect/editor pairing implementation plan

> **For agentic workers:** Use executing-plans after task 15.2's verification. Continuous execution is authorized. Do not request another go-ahead; ask only for dependencies or incorrect-test corrections under AGENTS.md.

**Goal:** Complete 13.2's shared spending controls and role pairing, preserving hard floors, pins, usage truth, and existing task/goal execution.

**Architecture:** Keep one durable reservation ledger in the existing per-user telemetry database, shared by workspace Cores. Reserve every applicable budget in one SQLite immediate transaction before a provider request. Reuse the provider factory for main and auxiliary calls, and existing attention cards for user decisions. Reuse the task tool and isolated child sessions for architect/editor roles rather than adding another orchestration loop.

**Tech Stack:** Existing Node 24, SQLite, TypeScript, Zod, provider SDKs, role routing, and Usage/attention UI. No dependency change is planned.

**Spec:** R15.7, R13.6; design Telemetry/budgets, Custom agents/subagents, and task 13.2. Existing 2.5–2.7, 3.4, 7.1–7.2, task-tool and policy foundations are prerequisites; verify their current interfaces before edits.

## Global constraints

- Preserve IDs and the dirty tree. Take a phase baseline after 15.2. No Git mutations or live-provider spend. DeepSeek credentials are not needed for scripted tests.
- Budgets are opt-in. With none configured, preserve existing provider, retry, role, and usage behavior.
- Shared day/month scopes cover Cores using the same telemetry database; external projects using unrelated software cannot be controlled by this ledger.
- Retain the spec's p90 output projection over the last 50 role calls and the 80% warning. Keep projected spend distinct from observed charges.
- Monetary accounting uses bounded integer sub-dollar units. Missing prices/usage cannot become zero. Unknown billed work retains a reservation and becomes visible for reconciliation.
- Reserve atomically across parallel sessions. Define a conservative output bound and send it to the SDK before claiming a request fits a limit; unknown bounds require explicit user action. Provider over-reporting/noncompliance is recorded as a breach, never hidden by clipping usage.
- A budget override authorizes only its bound request/budget revision. It cannot approve tools, change hard floors, reset a goal, or silently bypass a model pin.
- Model changes follow R14.10's task/clean-checkpoint restriction. A cheaper-role action must not resume an edited task on a different model without the required boundary.

## 1. Durable limits and reservations

Files: `telemetry/src/budgets.ts`, additive telemetry migration 2, store/index integration; new SQLite/property tests.

- [x] Define session/spec/day/month budget configuration, revision, warning receipt, call reservation, settlement, and unresolved-call states with runtime validation.
- [x] Add regression-first tests for simultaneous connections/processes, multi-budget all-or-nothing reservations, warning deduplication, exact-call overrides, period boundaries, rollback/reopen, crash-held reservations, unknown usage, and actual-cost breaches.
- [x] Implement the ledger with `BEGIN IMMEDIATE`; preserve earlier migrations and automatic backup behavior. Ask before correcting the old telemetry backup expectations if needed.

## 2. Quote and provider admission

Files: provider factory/client ports, CLI budget adapter, telemetry pricing/statistics; new provider/CLI tests.

- [x] Build a quote from the actual model/request, current price schedule/cliffs, bounded input, and role p90 output. Record expected projection separately from the amount reserved for safe admission.
- [x] Apply the guard to every factory-produced stream, including primary, goal/review, compaction, hooks and other auxiliary roles. Bind each attempt to a fresh reservation and its owning session/turn.
- [x] Enforce the admitted output cap, distinguish unsent cancellation from uncertain dispatched work, and settle normalized provider usage without inventing token counts or allowing telemetry failures to grant spend.
- [x] Verify zero-network denial, retries/fallback, local-only routing, tool-shim paths, cancellation, catalog changes during attention, and multi-workspace concurrent attempts using fake providers.

## 3. Budget controls and attention

Files: protocol/server budget routes, CLI attention adapter, Usage controls and existing budget cards, docs; new route/browser/packaged tests.

- [x] Expose user-controlled limits, current spent/reserved/unknown amounts, warnings, and revisions through authenticated APIs and narrowly granted views.
- [x] Reuse Raise limit, Allow this call, Cheaper role and Stop decisions. Verify stale answers, failed writes, cancellation, and restart never resume an unreserved request. Keep any model switch at a permitted boundary.
- [x] Exercise 80% warnings and 100% pauses in the actual fake-provider runtime and four-theme UI. Do not call an estimate an account balance or a guaranteed provider bill.

## 4. Architect/editor pairing

Files: built-in agent definitions, task/role integration and prompt documents; new engine/CLI regressions.

- [x] Add an architect agent with read/planning tools plus the existing task tool and an editor agent for application. Each uses its own configurable role chain and normal policy/checkpoint gates.
- [x] Test separate context, explicit handoff, role-specific fallback, inherited user prohibitions, model pins, cancellation, parent usage attribution, and budget enforcement for both actors.
- [x] Correct exact built-in-agent expectations only after approval. Do not duplicate custom-agent configuration or task orchestration.

## 5. Review, verification, and continuation

- [x] One fresh final review, material fixes with regressions, strict spec evaluation, `npm run check`, full platform/IDE checks, and evidence updates.
- [x] Continue to the next ready task. Keep elapsed-time, signing, publication, real-provider and platform gates open until observed evidence exists.

Conservative reservations make some calls require an extra budget decision. They keep uncertainty visible and avoid treating a p90 estimate as a hard billing guarantee.

## Completion evidence (2026-11-03)

The final `npm run check:full -- --ide` passed in 6m 58s. It includes the standard checks, 2,749 Core tests in 360 files, 15 existing skips, 139 script tests, four-theme keyboard/accessibility/CSP checks, the IDE rebuild, and packaged budget save/pause/allow-once/settlement. OS keychain loads were zero. Strict spec evaluation is clean. Earlier runs stopped on an approved corrupt-telemetry contract change and, after review fixes, a stale localization export; neither failed run is counted as passing.

The single fresh review found three material issues. Regression-first fixes prevent cross-period receipt double counting, disclose every limit before allow-once, and classify dead owners’ dispatched calls as unresolved without releasing funds or changing live owners. Telemetry migration 3 adds owner identity without editing earlier migrations. The reviewed top-level editor retains ordinary delegation; its child cannot nest another subagent. The guide now states that distinction.

Conservative catalog bounds, immutable timezones, optional role chains, runtime-only cheaper queues, and nano-USD quantization remain deliberate choices. They can cause earlier pauses, require a replacement limit for a different timezone, or retain funds when ownership cannot be established. Reconciliation remains 13.3. Live billing/model quality, manual assistive technology, Linux, and Windows were not verified. No dependencies, commits, pushes, merges, or paid provider calls were added. Continuation proceeds to task 22.1.
