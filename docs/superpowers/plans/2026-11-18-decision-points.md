# Decision-point integration implementation plan

> **For agentic workers:** Use superpowers:subagent-driven-development to implement this plan in order. Steps use checkbox syntax for tracking.

**Goal:** Complete task 22.2 by connecting all fifteen existing advisory decision points to their production consumers, retaining deterministic behavior when advice cannot act.

**Architecture:** Use the existing DecisionService and add a small typed caller port that binds workspace identity and current network locality in the CLI. Consumers supply eligible answers, fallback, owned session/turn/message identities and cancellation. Keep policy, configuration approval, checkpoints and verification authoritative. Off mode makes no decision-model request; shadow records predictions without changing behavior.

**Tech stack:** Existing TypeScript on Node 24, Zod protocol, SQLite telemetry and Vitest/Playwright. No dependency changes.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R47.7 with R47.3–6 and R47.12–18; `.kiro/specs/mermaide-ide/design.md`, Decision service and Decision points; task 22.2 in `tasks.md`.

## Global constraints

- All 15 point modes start off. Each point retains the threshold, state cap and timeout in `engine/src/decisions/registry.ts`: default 1,000 ms and maximum 10,000 ms.
- Discrete effective answers require deterministic eligible values; score means require explicit numeric ranges. Timeout, error, low confidence, cancellation, unavailable storage or stale ownership retain the fallback.
- Advice never grants permissions, removes a denial, bypasses a hard floor or finishes a goal without passing verification. Compaction advice remains shadow-only. Review triage never hides a finding.
- Redact complete source strings before trimming or serializing them; keep the shared service's final redaction and size checks. Metadata logs retain no source text. Global and source-model local-only restrictions both apply.
- Advice about a running turn uses its admitted prompt and injected steers. Original text withheld by a prompt hook and pending or dropped steers stay out of advisory requests. Routing excerpts use bounded raw admitted text, before compaction renders protected context for the provider. Auto queues a draft through normal admission when a `UserPromptSubmit` hook applies or its applicability is unknown.
- Retained routing advice must still match the current model configuration at each transport attempt, including fallback. A valid first dispatch keeps its truthful application receipt even if a later attempt is blocked. Positive goal advice requires current verification before completion; unavailable decision storage does not establish that the point is Off.
- Preserve existing spec IDs, unrelated `.serena/project.yml` edits and every existing behavioral assertion. Routine fixture/selector/type/mock/list corrections are authorized; behavioral expectation changes require approval. No dependency changes, paid model calls, PRs or merges. Signed-off commits and feature-branch push are authorized.
- Source must run in Node 24 strip-only mode. Use existing test harnesses, `exportSession` for tool output and Monaco U+00A0 normalization in native assertions.

## Review focus

1. An async answer arrives after a session switch, turn completion, changed candidate set or changed config: it cannot act on replacement work.
2. A model suggests an unavailable, unapproved, private, explicitly overridden or remote-only option: deterministic admission wins.
3. An adversarial answer says safe or goal complete: policy and verifier still block the effect.
4. Shadow/background advice outlives the primary work: cancellation and shutdown terminate it; no new producer escapes the CI finish barrier.
5. Large secrets or tool outputs enter state builders: input is bounded/redacted, compaction never sends output, and logs retain metadata only.

## Task 1: Shared caller and router decisions

**Files:** Create `core/packages/engine/src/decisions/advice.ts`; export from `engine/src/index.ts`. Modify CLI decision/runtime/router wiring, the engine decision service/Builtin backend and router contracts, and telemetry rejection receipts/migration 6. Tests cover routing, dispatch, metadata projection, backup and lifecycle.

**Interfaces:** Export `DecisionAdviceContext = Omit<DecisionContext, 'workspaceHash' | 'localOnly'> & { readonly localOnly?: boolean }` and `DecisionAdvisor = (request: DecisionRequest, context: DecisionAdviceContext) => Promise<DecisionResult>`. Export `createDecisionAdvisor(service: DecisionService, options: { workspaceHash: string; localOnly: (sessionId: string) => boolean }): DecisionAdvisor` from CLI runtime; effective locality ORs the caller and live closure restrictions. ModelRouting receives optional `decisions?: DecisionAdvisor`. Later tasks reuse this port without duplicating confidence or safety evaluation. Retained effective advice also captures a `DecisionApplication` handle: check `current()` across later awaits and call `reject(reason)` if discarded; rejection is append-only and projected into history/metrics. Dispatch guards run after provider preparation.

- [x] Add real consumer regressions for task_role, task_difficulty and escalation_hint: off/shadow leave selection unchanged; confident advice selects only admitted options; pinned/task/agent explicit choices, unavailable credentials, local-only and unsafe checkpoint boundaries remain authoritative. Cover stale/cancelled and backend-error fallbacks.
- [x] Run new tests and observe missing integration failures before implementation.
- [x] Implement bounded state builders: difficulty includes at most 2,000 recent-context characters; role uses task text and candidate paths; escalation uses bounded recent turns and acts only at an existing permitted checkpoint. Do not route the auxiliary decision call through the primary router recursively. Recheck current configuration and cancellation after awaits. Bind records to the current prompt/message when known; use null when no actual message exists.
- [x] Run focused router/decision suites and typecheck; self-review and commit this deliverable with DCO sign-off.

## Task 2b: Reviewed context selection (execute before 2a)

**Files:** Modify `engine/src/prompt/builder.ts`, real turn prompt preparation and CLI prompt wiring, plus owning steering/skill/Pearl/memory modules. Add focused engine/CLI/steering consumer tests.

**Interfaces:** Reuse DecisionAdvisor and captured DecisionApplication handles. Preserve synchronous side-effect-free `PromptBuilder.build` for previews, cost estimates and freshness checks. Add explicit request-scoped awaited preparation for real provider dispatch, with retained source/application validity guards. Do not keep session-independent mutable selection overrides.

- [x] Write and observe failing real prompt tests for skill_select, steering_auto, injection_flag and memory_keep: off/shadow parity, confident eligible selection, per-entry uncertain memory fallback, timeout/error, changed approved source, excluded content, stopped turn and secret canaries. Assert actual provider prompt content and request counts. At most 20 memory entry excerpts; memory application counts start only with confirmed primary dispatch.
- [x] Implement bounded selection state from already approved eligible source snapshots. Skill/Pearl advice may choose one eligible name or none without replacing explicit invocation or activating/starting MCP. Auto steering includes only approved candidates when positive probability is at least 0.7. Memory questions remain independent; uncertain close matches stay included.
- [x] Use existing detached one-use Attention for positive injection flags during actual preparation. Wrap flagged guidance as untrusted; ask allowOnce against redacted bounded source/hash/snippet. Deny, expiry, Stop, shutdown or changed source prevents primary dispatch. Do not silently drop mandatory/manual/always guidance or constraints. Approval grants no config/tool authority and clears no scanner findings. Existing config/read/exclusion checks remain authoritative through dispatch; preserve literal user constraints and canonical protected state.
- [x] Retain every effective advice application across later awaits and provider preparation. Check each point's own settings and exact source identity before dispatch; reject discarded application receipts without swallowing persistence failure. Use real stored turnId:ordinal when available, never invent a message identity. Keep memory freshness guards and read-only previews intact.
- [x] Run focused tests, typecheck and Node 24 source imports; self-review and signed-off commit. Report source interfaces and tests for the independent review.

## Task 2a: Auto send (execute after 2b review)

**Files:** Modify protocol chat messages/routes, `server/src/server.ts`, native `src/chat/composer.ts`, webview `chat/Composer.tsx` and their host/browser/API tests.

**Interfaces:** Reuse DecisionAdvisor through an authenticated Core Auto submission action in the existing shared host control path. Preserve explicit Queue/Steer and default Queue. Text-only Auto may choose steer only for the same still-active eligible turn; attachments, stale answers and failures queue. Preserve request/operation duplicate protection and reference provenance. No generic public decision-model endpoint.

- [x] Write and observe failing user-flow tests for selecting Auto, confident steer, deterministic queue, attachments, changed active turn, point off/shadow, timeout/error and duplicate delivery. Assert actual submitted/steered messages and same session, not mock call text alone.
- [x] Implement the Auto UI, typed host protocol and authenticated Core selection/submission path. Recheck current turn, point settings, user selection and cancellation after awaits. Resolve attachments through existing admission and preserve explicit Queue/Steer behavior and keyboard alternatives. Bound decision input to the new message and short running-turn excerpt.
- [x] Bind records to actual stored message identities where available; retain null while no affected message exists. Reject effective advice if submission fails or the retained choice becomes stale. Keep all existing assertions; additive API path updates are routine approved fixtures.
- [x] Run focused host, server, browser and type checks, plus Node 24 source imports and l10n checks. Self-review and signed-off commit for independent review.

## Task 3: Runtime safety and compaction observations

**Files:** Modify `engine/src/engine.ts`, `engine/src/turn/turn-engine.ts`, focused decision helpers, CLI goal/compaction wiring and their focused tests.

**Interfaces:** Add optional decisions port to EngineDeps/TurnEngineDeps and pass it through normally. Use the same port for SessionGoals. Retain existing verifier, loop guards, tool policy and lifecycle ownership.

- [x] Add failing consumer tests for goal_met, loop_suspect, tool_risk and compaction_keep. High-confidence goal advice cannot finish without passing current verification. Loop advice warns once while deterministic stop guards remain. Tool risk only adds a note/ask for Autopilot; safe advice preserves ask/deny and hooks/checkpoint order. Compaction dispatch contains tool inputs and output sizes, never output, and cannot change retained content.
- [x] Observe failures; implement at actual runtime boundaries. Off/shadow advice preserves the existing goal evaluator; enabled goal advice falls back to continued work within existing step/budget limits. Loop state contains call signatures only. Recheck policy/current invocation after advisory awaits. Background compaction requests do not block compaction and are cancelled/drained with their owning work; no unhandled rejections or turn-cache resurrection after disposal.
- [x] Run focused engine, goal, compaction and permission tests plus typecheck; self-review and signed-off commit.

## Task 4a: Monitor triggers and lesson parity

**Files:** Modify `cli/src/monitors/{runtime,service}.ts`, focused ownership helpers and `cli/src/memory/events.ts` if needed. Add owning CLI/engine tests.

**Interfaces:** Reuse DecisionAdvisor and createDecisionOperation with bounded operation ownership, real owner IDs and exact application rejection reasons. Monitor advice supports the reviewed condition; failed observation/admission never becomes an action. A first observation with no chat turn needs an honestly monitor-owned auxiliary trace, not a borrowed user turn or a fabricated message. Keep source attribution distinct from conversation history.

- [x] Write and observe failing real-consumer tests for monitor_trigger and parity regressions for existing correction_detect. Cover off/shadow, timeout, low confidence, cancellation, changed monitor revisions, first observation, completed-turn scope cleanup, and inactive lesson proposals requiring human approval.
- [x] Implement bounded observed-output state and deterministic condition fallback. Ask whether to withhold an otherwise eligible trigger; only a sufficiently confident yes suppresses it. Advice cannot bypass an explicit false predicate, consent, schedule, lease, command permissions, budgets or source revisions. Recheck current ownership before durable non-replay intent; never await inference inside a SQLite transaction. Close owned auxiliary scopes without cancelling other work.
- [x] Preserve existing correction ownership, off/shadow behavior and literal human lesson approval. Advice may propose only; it cannot accept a lesson, promote its scope or claim a fix succeeded. Cancel/drain producers on Stop, Core close and CI completion.
- [x] Run focused monitor/memory/lifecycle tests, configured typecheck and Node24 source checks; self-review and signed-off commit for independent review.

## Task 4b: Review finding triage

**Files:** Modify `engine/src/review-agent/coordinator.ts`, focused helpers and protocol presentation fields as needed, plus `extensions/mermaide/webview/reviews/ReviewsApp.tsx` and owning engine/browser tests.

**Interfaces:** Reuse the shared advisor and bounded owned auxiliary lifetime. Triage runs alongside primary review and may enrich ordering/duplicate annotations. It cannot remove findings or change severity, evidence, confirmation or verdict authority. Keep verification/source identity independent of cosmetic display revisions.

- [x] Write and observe failing real-consumer tests for review_triage: current findings are ranked/annotated while every finding remains. Cover off/shadow, timeout/low confidence, malicious duplicate suggestions, stopped/changed source and late cosmetic updates after otherwise passing final review.
- [x] Implement bounded findings state with explicit score ranges and deterministically eligible duplicate targets. Background advice cannot block review completion. Recheck current complete finding set and source before applying; stale answers are rejected, and rejection-storage failure blocks annotation rather than the primary review. Cancel/drain owned producers on Stop, Core close and CI completion.
- [x] Display advisory duplicate relationships plainly in the real review panel, preserving confirmed/unconfirmed groups and all existing severity/evidence/source controls. No dismissal or authority control. Use existing localization export/check for new text and cover the actual browser consumer.
- [x] Run focused review/coordinator/browser/lifecycle tests, configured typecheck, localization and Node24 source checks; self-review and signed-off commit for independent review.

## Task 5: Full integration, documentation and completion evidence

**Files:** Add real-Core and packaged tests in the existing harness locations. Make targeted loop-warning recovery and goal-reason fixes where integration regressions reproduce the recorded gaps. Update `docs/decisions.md`, relevant feature guides, architecture/status, and task 22.2 evidence. Update design only to record necessary implementation contracts without changing obligations or IDs. Update l10n through the existing export command for new UI strings.

- [x] Reproduce and fix the two recorded integration gaps: a recovered turn must not warn twice, and accepted goal advice must not display the opposite legacy completion reason. Preserve deterministic guards, existing off/shadow behavior, and every existing assertion.
- [x] Add a real-Core test enabling representative points through reviewed settings and proving actual effects/records, off/shadow parity, local-only, no permission widening, failed goal verification and cancellation. Cover every point in a consumer-test matrix; avoid source-text tests and fake-port-only assertions.
- [x] Add packaged proof for Auto send and message-linked Decisions records through real UI/host/Core. Use local fake models and memory credentials. Verify keyboard behavior, four themes and narrow widths for new controls.
- [x] Run focused tests, strict spec eval and documentation link/diagram validation as affected. Run source-mode CLI startup with isolated config/data and memory credentials.
- [x] Regress final-review findings: hook-admitted source boundaries, redaction before excerpts, routing configuration changes, verification changes during goal advice, and unknown decision-store availability. Give each of at most 16 recent tool exchanges its own shadow question, using a bounded storage projection of inputs and output lengths. Keep actual compaction unchanged. Preserve fixture isolation and assert the public active goal state.
- [x] Run `MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide` on macOS; fix failures without weakening assertions. Independently review the complete diff, address material findings with regressions, then rerun affected checks and a final full gate after implementation changes.
- [x] Record exact evidence and platform/provider limits in task 22.2; mark complete only when all required connections and checks pass. Commit verified work with sign-off and push the descriptive feature branch through normal hooks. Do not merge or open a PR without a user request.

This design makes adding a new consumer require an explicit eligibility/fallback test. That is extra work per point, but it keeps model advice out of permission-granting paths.

## Verification record

Implementation commit `26fa9116b33e94bc566183254ef9089972d17ac0` passed `MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide` on macOS (local), Node 24.21.0, on 2026-11-22. The 19m 13s run passed 4,465 Core tests in 758 files, 177 script tests, all webview checks, the IDE build and packaged checks, with 15 existing platform/keychain skips and zero OS credential-backend loads. Strict spec evaluation covers 515/515 criteria. Independent review findings have regression coverage, including the compacted routing source and fallback transport boundaries. No dependencies or paid model calls were added. Linux, Windows, live-provider quality and manual screen-reader use remain unverified. Current behavior is documented in the [Decisions guide](../../decisions.md).
