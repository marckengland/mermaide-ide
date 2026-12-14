# Task board implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline. One final fresh-context Astra review; one root fix pass; no per-task agents or second review. No Git publication is authorized.

**Goal:** Deliver task 11.2's five-column board, safe independent task dispatch, live worker operations, and one advisory notification per inactivity episode.

**Architecture:** Core owns a metadata-only board projection and a durable queue beside the existing machine-local worktree registry. Existing user-opened worktree Cores execute their own approved tasks and verification; the parent connects through the existing private broker and never inherits workspace trust. The webview uses the existing React/editor tokens and routes IDs to native worktree actions for open, exact review, and confirmed merge.

**Tech stack:** Existing Node 24, TypeScript, Zod, React, VS Code APIs, Core HTTP/SSE, worktrees, task runner, and telemetry. No new dependencies or copied upstream code.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R21.3, R21.5, R21.6; `design.md` Task board and Worker activity. R22 interop is optional and not a prerequisite.

## Global constraints and decisions

- Preserve all existing requirement/task IDs, unrelated dirty files, and Git HEAD. Capture the phase source baseline and keep execution metadata local.
- Use 11.1's owned worktrees, capacity limit and port claims. Explicit queue requests confirm that selected leaf tasks are independent and prerequisites are already merged. Dependency waves alone never authorize parallel execution.
- A worktree opens in its own IDE window. Dispatch waits for its live Core, reviewed workspace configuration, confirmed project commands, approved spec state, and source-input identity. No automatic configuration approval or provider call during enqueue, viewing, or inactivity detection.
- Queue state lives under `<data>/worktrees/<repo-hash>/board.json`, omitted by existing backup rules. Persist execution intent before sending a request. Interrupted/ambiguous work is inspected, never automatically replayed.
- Add optional operation-key identity to spec task starts and receipts; existing calls without it keep their current response shape. Conditional stop checks that identity synchronously in the child Core.
- Board snapshots expose source, IDs, status, model, known/incomplete cost, elapsed time, worktree, and bounded activity labels. Never expose prompts, tool arguments/output, credentials, or private attach information.
- The watchdog uses explicit state/tool/progress events, defaults to 60 seconds without progress, and suppresses silence warnings for known running tools or deliberate user waits. A fresh progress event rearms the next episode. Missing/disconnected state is explicit.
- Native merge retains 11.1's read-only review and exact-content confirmation. No webview receives unrestricted worktree paths or commands.
- Core/extension tests use memory credentials and authored temporary workspaces. Linux/Windows, live providers, and manual assistive technology require separate evidence.

This approach makes unattended windowless workers harder until a trusted host can present their configuration and attention reviews. It preserves the current ownership and permission boundaries.

## Review focus

1. A stale card, reset, reconnect, changed Core launch, or ambiguous start must never control a different execution or repeat a model request.
2. Workspace trust, project confirmation, approved spec bytes, exclusion changes, and independent task identities must stay enforced before dispatch and after restart.
3. Tool silence, user waiting, disconnection, historical replay, and real inactivity must remain distinct; alerts must not spam or claim success.
4. Failed/stopped workers and concurrent merge/maintenance/shutdown must retain worktree files, correct capacity, truthful costs and recoverable queue state.
5. Narrow viewports, all four themes, keyboard actions, event storms and stale async responses must preserve usable, accessible cards and scoped native actions.

## Task 1: Board protocol and activity state machine

**Files:** new `core/packages/protocol/src/board.ts`, protocol exports; new `core/packages/engine/src/board-activity.ts` and focused tests.

**Interfaces:** `WorkerActivity` records a session/turn, last progress, running tool IDs and an inactivity episode; `progress`, `tool`, `waiting`, `disconnected`, `snapshot`, and `tick` consume only trusted metadata. Board schemas define snapshot/card/source/activity/queue/native-action data.

- [x] Write focused RED tests for long tools, silent workers, exactly one alert per episode, recovery, waiting, disconnect, replaced turns and clock rollback.
- [x] Implement bounded activity state and strict schemas without retaining event content. Run the focused tests to PASS.

## Task 2: Task execution identity and conditional cancellation

**Files:** task protocol schemas, `specs/src/runner.ts`, server stop handler, focused runner/server tests.

**Interfaces:** optional UUID `operationKey` on a task start, its active state and saved receipt. Repeated owned starts reuse active/completed work. Optional stop query key must match the active execution before cancellation.

- [x] Observe RED for duplicate starts, lost-response receipt recovery, stale-key stop and compatibility without keys.
- [x] Bind execution identity before the primary request and preserve it in receipts; add the synchronous child stop check. Run affected runner/server tests to PASS.

## Task 3: Durable coordinator and workspace-scoped API

**Files:** new CLI board store/coordinator/worker-adapter modules and tests; server board port/handlers; protocol routes; CLI service wiring.

**Interfaces:** GET `/mermaide/v1/board`, POST `/mermaide/v1/board/queue`, POST `/mermaide/v1/board/:id/stop`. Queue input contains source spec/root, leaf task IDs, model choice and explicit independence acknowledgement. A trusted contribution port can supply optional external-agent cards. Private worker adapters use existing authenticated Core connections, task/config/project/usage APIs and SSE.

- [x] Write RED for durable FIFO/capacity, real source validation, child trust/project gates, exact execution stop, receipt-driven review, source changes, missing workers, restart without replay, redaction and foreign source cards.
- [x] Implement private bounded atomic queue storage, owned-worktree mapping and safe observation/dispatch. Serialize mutations and fence maintenance/merge; emit metadata-only invalidations and stall events.
- [x] Add auth/Host/validation/ownership API tests and a real two-workspace Core fixture with fake providers. Prove zero requests before approval, independent roots and truthful verification/usage. Run focused checks to PASS.

## Task 4: Board webview, scoped actions and alerts

**Files:** new extension board native integration, new `webview/board/` entry, protocol webview action, grants/relay wiring, contribution/localization/build entries, browser/native/accessibility tests.

**Interfaces:** five columns Queued, Working, Waiting on you, In review, Done; source/model/cost/elapsed/activity on each card. Queue form selects approved spec and independent tasks. Open/review/merge carry only opaque card/worktree IDs to the native host; stop carries execution identity. Native inactivity alerts are generic, opt-out aware, replay safe and click through to the board.

- [x] Write RED for source labels, live states, keyboard actions, independence confirmation, incomplete costs, one alert per episode, stale hydration/reset, and ungranted native actions.
- [x] Implement the editor-themed responsive board, scoped native handlers and event-coalesced refresh. Reuse existing worktree review/confirmation, adding fresh ID-targeted selection without broad command grants.
- [x] Exercise keyboard navigation, empty/loading/error states and production CSP in all four themes at desktop and narrow widths. Verify actual packaged queue/review/merge and watchdog behavior with fake providers.

## Task 5: Documentation and final verification

- [x] Align the public design, guide, task/status entries and existing platform backlog, preserving IDs and honest optional-interop/worker-startup limits.
- [x] Run focused tests, `npm run check`, `npm run check:full -- --ide`, strict spec validation and `git diff --check`; do not overlap aggregate and GUI runs.
- [x] Request one fresh Astra phase-delta review against the snapshot. Fix material issues in one root pass with observed RED→GREEN regressions and green full checks. Record deferred items; no second review.
- [x] Mark 11.2 complete only after its accepted behavior and full local gate pass. Leave group 11 open while 11.3 remains unfinished. Preserve the local snapshot/ledger; no commit, push, PR or project merge.
