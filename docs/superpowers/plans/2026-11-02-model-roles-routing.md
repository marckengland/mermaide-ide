# Model roles and routing implementation plan

> **For agentic workers:** Use superpowers:executing-plans for inline implementation. Keep the existing working tree and all prior changes. Do not commit, push, or merge.

**Goal:** Finish tasks 7.1 and 7.2 with deterministic role selection, credential-aware chains, checkpoint-constrained escalation, and inspectable decisions.

**Architecture:** Extend the existing catalog, provider factory, configuration review, task runner, and engine. A shared router selects models; the existing provider clients and turn retry policy still execute requests. SQLite stores decisions and the IDE presents them beside each turn.

**Tech stack:** Existing TypeScript, Node 24.21.0, Zod, SQLite, React, and test tools. No new dependencies.

**Spec:** `.kiro/specs/mermaide-ide/{requirements,design,tasks}.md`, tasks 7.1–7.2, R13 and the P0 routing contract in R14.

## Constraints and rulings

- Preserve all 509 criteria and 178 task IDs. Existing tests change only with explicit approval.
- Preserve earlier uncommitted batches. Use `codex/roles-routing` in the established checkout rather than moving, stashing, or committing them.
- Automatic cost optimization, scorecards, ACP, and architect/editor pairing remain with their existing later owners.
- Workspace routing config must pass exact-content review. It may select catalog models, but cannot replace user provider endpoints or credentials.
- Explicit model pins remain authoritative. Missing credentials fail closed for a pin and are skipped in ordinary role chains.
- A failed verification requests escalation but does not itself certify a clean checkpoint. Switch only at a task/subagent start, passing verification, or accepted diff. This makes failed-task recovery depend on an explicit clean checkpoint.
- Follow the existing local-only network policy and auxiliary `cheap`/`summarize` roles.
- Final review uses one fresh reviewer after implementation; fix important findings with regression tests.

## Review focus

- Config changed after review must stop influencing workspace role selection.
- Removed credentials and local-only mode must not silently reroute a pinned task remotely.
- Streaming output or tool edits must prevent fallback from changing models mid-task.
- Retry, restart, and duplicate event delivery must not discard or double-count task routing state.
- Decisions must describe the actual model and preserve unknown estimated costs explicitly.

## Task 1: Role configuration and resolution (7.1)

**Files:** catalog role/service modules and tests; configuration model/loading/review modules; a shared `engine/src/routing.ts`; CLI role adapters and tests.

**Interfaces:** Layer role chains, role globs, and routing limits from trusted user settings and reviewed workspace settings. Resolve explicit session model, task role, agent role, candidate-file majority, then default. The provider factory remains the authority for credential availability.

- [x] Add failing tests for overlay precedence, custom roles, majority/ties, missing credentials, all four shipped presets, and workspace quarantine/freshness.
- [x] Implement minimal schema, overlay, review, and resolution changes. Keep workspace provider definitions out of the catalog overlay.
- [x] Run the focused catalog/config/router tests and typecheck. Expect all pass.

## Task 2: Pinning, escalation, and decisions (7.2)

**Files:** shared router; Core runtime adapter; task runner and subagent integration; protocol/storage/server decision modules; IDE turn details and regression tests.

**Interfaces:** Router selection returns a model, role, reason, alternatives, and nullable estimated cost. Task routing reports verification results, changed files, and progress. Provider fallback records the actual chosen model and remains disabled outside a safe checkpoint. Decisions bind to session, turn, and step.

- [x] Add failing property and integration tests for pin precedence, verification-failure thresholds, repeated edits, file growth, accepted/verified checkpoint transitions, unavailable chains, cancellation, and fallback before output only.
- [x] Wire selection into real task, ordinary session, and subagent calls. Preserve all existing permission, budget, and verification gates.
- [x] Store decisions and expose a read-only API and turn-details UI. Add fixture coverage for actual-model and unknown-cost reporting.
- [x] Run focused engine/provider/task/server/IDE tests and typecheck. Expect all pass.

## Task 3: Review, documentation, and full verification

- [x] Review the implementation against the five review-focus conditions. Fix important findings with failing regressions first.
- [x] Run `npm run check` and `npm run check:full -- --ide` under Node 24; record actual output and skips.
- [x] Update design, task evidence, and user documentation, preserving IDs and existing later-task ownership.
- [x] Run strict spec evaluation, ID comparison, local link validation, and `git diff --check`.
- [x] Mark 7.1/7.2 complete only after required checks pass. Record unverified Linux, Windows, live-provider, and manual accessibility paths.
