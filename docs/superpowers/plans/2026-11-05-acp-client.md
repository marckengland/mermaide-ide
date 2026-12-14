# ACP client core implementation plan

> Implement inline with executing-plans. Preserve the dirty baseline. One final fresh Astra phase review, one root material fix pass, no second review. No Git publication or dependency changes without explicit authorization.

**Goal:** Complete task 12.1: optional external-agent discovery and managed installs, ACP sessions in the existing chat, and Core-mediated callbacks with snapshots and sandboxed agent execution.

**Architecture:** Extend the existing `acp/` package with an SDK client transport. A CLI adapter exposes an external turn as the existing model/tool stream: ACP callbacks suspend until the ordinary Core tool pipeline settles them. This keeps permissions, hooks, journaling, exclusion and review in one pipeline. The process starts after the turn checkpoint and stops at turn completion/cancellation; subsequent turns reconstruct admitted conversation context in a fresh process. A virtual `external/<id>` selection bypasses model-provider routing and provider charging.

**Tech stack:** TypeScript, Node 24, the already-installed ACP SDK 1.4.0 and Zod 4.6.7; existing Egress, sandbox, process, file and snapshot services. No additional project dependencies.

**Specs:** `.kiro/specs/mermaide-ide/requirements.md` R22.2, R22.10–R22.13, R22.3, R38.2, R38.6; ACP client and file-exclusion sections in `design.md`. Auth, agent-reported usage, spec dispatch and live-client conformance remain task 12.2.

This approach makes process/session recovery and reconstructing conversation context harder than keeping an unrestricted agent alive between turns. It preserves Core's existing policy and review boundaries.

## Global constraints

- Stable requirement/task IDs; preserve unrelated edits, completed task 11.3 and migration 14.
- Public ACP registry is opt-in. Bounded daily caches and distribution requests use Egress. Registry data is untrusted; refresh cannot silently replace a reviewed installed command.
- Managed installs stay in the data directory, verify declared checksums, stage atomically, and reject unsafe archive paths/links. No install occurs merely by listing agents.
- External processes cannot receive Mermaide-owned API keys, runtime tokens or launcher injection variables. No Mermaide provider call is used to execute their turns.
- macOS/Linux use the existing sandbox by default and fail closed when the required sandbox or exclusion admission is unavailable. Callback requests remain independently gated.
- Tests use authored local ACP peers, memory credentials and fake package/archive inputs. No vendor login, paid-provider use, real agent install or legal acceptance.
- Existing incorrect tests require approval before correction. Run narrow checks per task, then `npm run check`, `npm run check:full -- --ide`, strict spec validation and `git diff --check`.

## Review focus

- Registry refresh, interrupted install, archive traversal, executable symlinks and changed source bytes must not substitute a different executable under an installed agent identity.
- Foreign or stale ACP session IDs, duplicate callbacks, a cancelled prompt and a dead process must never execute a later file/process action or leave approval cards active.
- Excluded paths and symlink aliases must stay unreadable both through callbacks and the process sandbox; configuration changes invalidate the active admission.
- Permission answers, terminal handles and tool results must remain bound to the owning external turn, without bypassing hooks/checkpoints or revealing raw secrets.
- Direct disk edits, process failure, resume and supervised rejection must preserve the original checkpoint and show real file changes without fabricating model usage or task verification.

## 1. Registry and installation

**Files:** `protocol/src/external.ts`, `cli/src/external/registry.ts`, `cli/src/external/install.ts`, `registry/external-agents.json`, focused registry/install tests.

- [x] Write and observe failing tests for seven curated identities, no network by default, explicit public opt-in, daily cache/refresh failure, stale source identity, distribution/checksum handling and atomic cleanup.
- [x] Add strict protocol types and authored curated metadata with upstream provenance. Implement bounded Egress caches, explicit custom commands, immutable install receipts and safe distribution staging using existing archive/process infrastructure.
- [x] Verify npm/uv package execution is confined to the install directory and sandbox; binaries cannot escape staging. Test only fake distributions and commands.

## 2. ACP client transport

**Files:** `acp/src/client.ts`, exports, mock-peer client tests.

- [x] Observe RED for initialize-before-session, capability negotiation, ownership, updates, all fs/terminal/permission methods, cancellation and closed-peer cleanup.
- [x] Implement bounded stdio client transport using the existing SDK and explicit process-launch/callback ports. Bind one prompt lease to session identity and cancellation; reject early, stale and foreign callbacks.
- [x] Run transport tests to PASS with a real local mock ACP process and protocol assertions.

## 3. Core turn and tool integration

**Files:** `cli/src/external/model.ts`, `cli/src/external/callbacks.ts`, `cli/src/external/runtime.ts`, targeted routing/serve integration, regression tests.

- [x] Observe RED for a streamed external turn with text/reasoning/tool/plan updates, callback permission waits, denied reads/writes/commands, terminal ownership and cancellation.
- [x] Add external model selection and callback continuations through the native turn/tool pipeline. Keep full callback results outside model history when possible; deliver only after Core settles the journalled operation, with redaction and ownership checks.
- [x] Snapshot before launching the agent, diff all direct edits at turn end and feed the existing Changes/review flow. Block stale admission and interrupted/restarted execution rather than replaying unknown external effects.
- [x] Run real-Core tests for allowed/denied callbacks, supervised reject/restore, direct edits, no native provider calls, restart and lifecycle cleanup.

## 4. API and native IDE controls

**Files:** protocol routes, server routes, CLI wiring, external-agent native commands/panel, chat integration and focused tests.

- [x] Observe RED for authenticated inventory/settings/custom-command/install/new-session requests, exact source selection and standard chat streaming.
- [x] Add scoped routes and native controls for curated/public listings, one-click managed installs, adding commands and starting external sessions. Reuse ChatStore/ChatSync and expose the selected external identity clearly.
- [x] Test disabled/unavailable states and provider-free listing/install/selection. Do not add task-12.2 auth, usage attribution or spec dispatch.

## 5. Completion

- [x] Align accepted implementation details, external-agent guide, registry provenance, task/status/README and platform follow-ups.
- [x] Run all configured standard/full IDE, four-theme/CSP, packaged mock-agent and strict/diff checks; record actual skips.
- [x] Perform the single fresh Astra phase review, re-grade findings, fix material issues with observed RED→GREEN regressions and a green full gate.
- [x] Mark only task 12.1 complete after its gate passes. Preserve local snapshot/ledger and unrelated changes; no commit, push, PR or merge.

The single fresh-context review identified six material gaps: launch recovery, early cancellation, ZIP bounds, hook identity, complete callback responses and continuation delivery. Each has an observed failing regression and a passing fix. The final full IDE gate passed in 10m 42s on macOS (local), with 3,268 Core tests, 150 script tests, browser checks and packaged ACP verification. No OS keychain loads were recorded. Linux, Windows, real vendor installations and manual assistive-technology interaction remain unverified.
