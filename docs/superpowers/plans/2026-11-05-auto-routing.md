# Auto routing and scorecard implementation plan

> Implement inline with executing-plans, preserving the current uncommitted workspace. Use one final fresh-context Astra review and one material fix pass. Do not commit, publish, change dependencies or spend provider credits. The user has already requested autonomous execution of the accepted specs.

**Goal:** Complete task 13.1: expected-cost routing with cache and price-cliff awareness, durable per-class quality evidence, and sampled agreement reviews.

**Architecture:** Extend the existing persisted Router and its runtime catalog adapter. Keep provider execution, fallback, compaction, Egress and budget admission in their existing owners. Store bounded scorecard observations in the workspace database and expose native configuration and a read-only scorecard. Optional review calls are tool-free measurements, never execution approvals.

**Tech stack:** Existing TypeScript, Node 24, Zod, SQLite, provider factory, native VS Code controls and React settings. No new project dependencies.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R14.1, R14.4, R14.5, R14.9 and R14.11, with the pin/checkpoint invariants in R14.3, R14.7, R14.8 and R14.10; Selection and Scorecard sections in `design.md`.

This approach makes immediate cross-role savings harder: an unproven cheaper model cannot join a task class until it has enough agreement evidence. It preserves predictable pinning and explicit unknown costs.

## Global constraints and implementation choices

- Keep requirement/task IDs stable. Preserve all prior work, including completed 12.2.
- Auto routing stays off by default. It adds no model calls when off. Sampling defaults to 10%, can be disabled, and shares existing review-role budgets and Egress restrictions.
- Confidence uses the 95% Wilson lower bound, with a minimum of 20 completed samples and a lower-bound threshold of at least 0.85. User configuration may tighten these safety floors. Formula reference: [NIST confidence intervals](https://www.itl.nist.gov/div898/handbook/prc/section2/prc241.htm).
- A task class is role × workflow × S/M/L expected-file bucket. Unknown file counts use M. Difficulty is a conservative deterministic estimate, not a new paid classifier. Known task metadata and references supply candidate files.
- Configured role chains remain user-authorized candidates. Out-of-chain candidates require scorecard trust for the exact class. Unknown prices, unknown cache usage and malformed review replies do not become zero-cost or agreement evidence.
- Preserve explicit pins, task/subagent identity, fallback ownership and clean checkpoints. Sample reviews never certify a checkpoint or accept a diff.
- Use local scripted models and disposable memory credentials. No real keys, OS keychain or paid calls. Correct wrong tests only after explicit approval.
- Reuse local verification commands: narrow checks while iterating; final `npm run check:full -- --ide`, strict spec evaluation and whitespace validation. Record Linux/Windows and live-model limits.

## Review focus

- Stale cached prefixes, elapsed cache lifetimes, partial usage and price schedules must not produce invented savings or switch a pinned task.
- A price cliff or context limit must not send an oversized request before validated compaction, nor count hypothetical compaction savings as actual.
- Restarts, duplicate verifier/review events, concurrent Core processes and interrupted sample calls must not inflate scorecards or replay paid work.
- Excluded or changed files, prompt injection and malformed reviewers must not leak source content, grant approval or establish trust.
- Changing roles, routing settings, local-only policy or budgets during sampling must cancel or invalidate stale evidence without blocking the primary task.

## 1. Durable scorecard and confidence gate

Files: new `engine/src/routing-scorecard.ts`, `storage/src/routing-scorecard.ts`, `protocol/src/auto-routing.ts`, workspace migration 15 and exports; new focused engine/storage tests.

Interfaces: scorecard observations identify source turn, model, class and review provenance; aggregation returns attempts, verified attempts/passes, overrides, completed agreements and Wilson bound. Store claims and outcomes atomically, with owner checks and idempotent event keys. No diff, prompt or raw reviewer reply is stored.

- [x] Write behavioral tests for 20/20 insufficient confidence, 22/22 sufficient confidence, disagreement, invalid counts, class isolation, duplicate events, restart and concurrent claims. Observe RED.
- [x] Add minimal confidence and durable observation APIs; retain unknown verification and interrupted review states.
- [x] Run the new scorecard tests to GREEN and inspect migration/backup behavior.

## 2. Cost selection at existing checkpoints

Files: `engine/src/router.ts`, new `engine/src/auto-routing.ts`, protocol routing projections; new auto-selection tests.

Interfaces: RouterInput gains explicit auto context and class/cache estimates. RouterOptions gains candidate-quality and per-candidate price estimation ports. Decisions retain selected model/reason/nullable cost and alternatives, with optional class/expected-success/cache/cliff evidence.

- [x] Write tests for auto-off compatibility, expected cost per verified success, trusted cross-role candidates, unknown prices, warm-cache retention, justified switching, checkpoint locks, explicit pins and pending escalation. Observe RED.
- [x] Implement selection only at existing permitted boundaries. Escalation cannot be undone by a cheaper cost pick. Preserve deterministic fallback chains and durable decisions.
- [x] Run auto-selection and existing router regression tests to GREEN.

## 3. Real context, cache and sampled review wiring

Files: `cli/src/model-routing.ts`, new `cli/src/routing-cost.ts` and `routing-sampling.ts`, `cli/src/serve.ts`, `cli/src/loop-check.ts`, minimal Engine routing context plumbing; new runtime/sampling integration tests.

Interfaces: pre-selection estimates use admitted prompt/history/tool context and each candidate's output allowance, current catalog prices/cliffs and observed cache prefix. A repeated call can reuse only a matching recent prefix for the same model. Existing compaction remains authoritative. Finished eligible runs claim a sample before a bounded tool-free review; outcomes bind the source diff and current configuration identity.

- [x] Write tests for actual cache and schedule pricing, unknown cache splits, candidate-specific output bounds, cliff avoidance/compaction, and task-class attribution. Observe RED, implement, then GREEN.
- [x] Write real local-peer tests for sampled accept/reject/error/cancel, no calls when disabled, stale diffs/config, exclusions, budget denial, local-only selection, restart no-replay and explicit sampling telemetry attribution. Observe RED.
- [x] Implement tool-free review calls through the existing provider factory and review-role budget. Label sample usage through a dedicated advisory run identity while retaining review role and task attribution. No automatic file acceptance.
- [x] Run focused runtime, budget, compaction and sample tests to GREEN.

## 4. Configuration and usable native scorecard

Files: catalog routing settings and YAML writer, `schemas/v1/models.schema.json`, protocol/server routing surface, new extension native routing control and Settings summary; new route/native/browser tests and packaged smoke.

Interfaces: one `/mermaide/v1/routing` resource returns user/effective settings, source labels and bounded scorecard rows, and accepts explicit user routing settings with a source revision. Workspace overrides remain separately reviewed. Native controls disclose review-call costs before enabling auto routing and display scorecard evidence without starting a call.

- [x] Write tests for default-off settings, numeric bounds, stale saves, workspace quarantine, API auth, read-only scorecard and cancellation. Observe RED.
- [x] Add the smallest native configuration/scorecard surface, safe settings writes and existing Model details evidence. Keep implementation IDs out of product copy unless useful to explain provenance.
- [x] Run focused API/native/browser checks and a packaged fake-provider routing workflow to GREEN. Existing exact-list test changes require user approval if encountered.

## 5. Review, verification and completion

Files: accepted design, task 13.1 status, `docs/models.md`, `docs/status.md`, README if needed, this plan and local ledger.

- [x] Self-check coverage and interface alignment; update accepted implementation details without changing requirements or IDs.
- [x] Assemble the phase-owned diff against the preserved dirty-tree snapshot. Perform one fresh Astra review; root fixes material findings with observed RED-to-GREEN regressions. Record minor deferrals and exclusions.
- [x] Run `npm run check:full -- --ide`, `npm run eval:spec -- --strict` and `git diff --check`. Use only checksum-verified existing build inputs if local DNS requires cache preparation.
- [x] Mark task 13.1 complete after the full gate passes; record counts, source state, skipped checks and platform limits.

Final documentation gate: run `npm run check` after these edits and record its observed result in the local execution ledger.

## Verification record

Focused RED-to-GREEN checks cover confidence, durable claims, optimization, context guards, settings, sampling and native controls. The real-Core fake-provider workflow measures a source diff, labels its review usage, disables further sampling, and invalidates a streamed sample after a budget change. Coordinator tests cover malformed responses, exclusions, cancellation, self-review, stale context, budget denial and missing credentials; storage tests exercise four real processes and reopening. Existing Egress, compaction and budget suites run in the full gate. These scripted checks do not establish live model quality, provider cache retention or billing accuracy.

One fresh Astra review found four material issues: mixed cache lifetimes, stale cross-Core settings, source attribution before the initial capture, and missing budget revisions in sampling identity. Each has a failing-then-passing regression. Tool-owned fingerprints also attest the computed diff itself. A subsequent role-chain regression confirms unavailable providers are skipped before a single review claim.

The final full gate passed on macOS in 9m 15s with 3,381 Core tests in 536 files, 15 existing skips, 153 script tests, four-theme webview accessibility/CSP checks and the packaged routing workflow. Earlier unchanged Spec Map and initial chat-editor timing failures passed on isolated and full reruns; no timeout or assertion changes were made for them. Strict spec evaluation covers 509 criteria and 179 tasks. Linux/Windows, live-provider and OS-keychain checks were not run: this gate uses macOS, local peers and memory credentials. No dependencies, Git publication, OS keychain access or live-provider spending were added.
