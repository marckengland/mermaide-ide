# Decision service implementation plan

> **For agentic workers:** Use executing-plans inline after task 13.2 passes its final checks. Continuous execution is authorized. Preserve the dirty tree and do not commit, change dependencies, or spend provider credit.

**Goal:** Complete task 22.1's advisory decision service, built-in backend, durable feedback, and review UI. Task 22.2 owns integration of the individual decision points.

**Architecture:** Add `decisions/` inside the existing engine package. Keep deterministic fallbacks and safety guards in code, and route bounded, tool-free built-in requests through the existing provider factory and spending guard. Store per-workspace settings, decision records, and feedback in the existing telemetry database. Reuse the extension's host grants, chat messages, and panel infrastructure.

**Tech stack:** Existing Node 24, TypeScript, Zod, SQLite, provider SDKs, and React. No dependency change.

**Spec:** R47.1–6, R47.11–18; `.kiro/specs/mermaide-ide/design.md` Decision service; task 22.1. Existing role routing, redaction, telemetry, attention, and chat infrastructure are prerequisites. Confirm their current interfaces before coding.

## Global constraints

- Every point defaults to `off`. `shadow` records a prediction but returns the fallback. `on` still falls back on timeout, failure, invalid output, or insufficient confidence.
- Default timeout is 1,000 ms; configuration cannot exceed 10,000 ms. Cancellation aborts provider work. A late response cannot replace an already returned fallback.
- Local-only mode permits local model chains only. No cloud retry or fallback may escape that restriction.
- A decision cannot loosen policy, authorize a tool, bypass a hard floor, or finish a goal without passing verification. Selection is limited to caller-supplied, already allowed values.
- Keep forecast probabilities, observed token log-probabilities, and fitted calibration distinguishable. Generated probability claims remain labeled uncalibrated until supported by appropriate calibration evidence.
- Use no live provider or external decision backend in verification. Kev and Jev remain task 22.3. Training-data export and model training remain 23.1, subject to 26.1's provenance checks.
- Preserve requirement/task IDs. Do not correct an existing or newly incorrect test without user approval.

## Prior art and compatibility

The accepted API uses System One's named questions and answers. Map internal `yesno` to wire `noul`; preserve named choice distributions and ordinal score levels. Derive confidence from distributions instead of trusting a second model-generated confidence claim. The official [API reference](https://docs.typesafe.ai/api/system-one) and [confidence definitions](https://docs.typesafe.ai/confidence) were checked on 2026-11-03. No SDK installation or API call is required.

Fit a single temperature using labeled probability distributions, following [Guo et al., 2017](https://arxiv.org/abs/1706.04599). Fit and validate separately for each point, backend/model, question, and option schema. A right/wrong verdict is useful for accuracy reporting but is not always a ground-truth class label. Do not fabricate labels for wrong multi-choice answers or continuous scores.

## Review focus

- Untrusted state, question text, or option descriptions contain secrets, instruction injection, cycles, oversized content, or malformed distributions. Redaction and bounded validation happen before dispatch and persistence.
- Timeout races, concurrent identical requests, setting/model changes, and turn reuse must not produce duplicate billable requests, stale actions, or cross-session cache results.
- Model-generated probabilities, partial top-log-probability sets, and incompatible feedback must not be presented as measured calibration.
- Shadow mode and safety-sensitive answers must preserve the deterministic outcome even when the prediction is confident or the telemetry store fails.
- Message feedback must remain bound to the owning workspace, session, message, question, and stored decision. Stale views cannot label another message's decision.

## Task 1: Typed service and registry

Files: create `core/packages/engine/src/decisions/{types,registry,normalize,service,safety}.ts`; export from the engine; new engine decision tests.

Interfaces:

- `DecisionRequest`: the accepted `point`, `state`, and named `questions` shape.
- `DecisionAnswer`: typed value, complete probability map, derived confidence, and separate probability/calibration provenance.
- `DecisionContext`: workspace/session/turn/message identities, deterministic fallback answers, discrete allowed values, explicit continuous score bounds, cancellation, and authoritative verification/policy facts.
- `DecisionService.decide(request, context)`: returns recorded prediction plus effective answers, mode, fallback reason, latency, and record ID. It does not execute tools or alter a goal.
- Backend port accepts a redacted bounded request and `AbortSignal`; returns raw typed answers plus the model and probability provenance.

Keep a point's action statistic separate from the displayed confidence. For example, `goal_met` requires `P(true) >= 0.85` plus verification, while Choice thresholds use the derived Choice confidence. Do not apply a yes/no probability threshold to `abs(2p - 1)` by mistake.

- [x] Write tests for mixed yes/no, choice, and score questions; malformed/NaN/missing/extra probabilities; canonical System One conversion; derived confidence; and weighted ordinal scores.
- [x] Run the new tests and observe missing-module failures before implementation.
- [x] Declare all 15 accepted point IDs with state disclosure, cap, threshold, timeout, fallback description, and action restrictions. Preserve compaction's shadow-only restriction.
- [x] Implement validation, redaction, off/shadow/on handling, abortable deadlines, and bounded per-turn promise caching. Include questions, mode, backend/model identity, and allowed values in the cache identity. Clear cache on turn disposal; capacity exhaustion uses the fallback rather than another unbounded call.
- [x] Add timeout/error/late-response/cancellation/concurrent-cache regressions. Add property tests proving that policy cannot move toward allow, and failed verification cannot yield an effective met goal.
- [x] Run `npx vitest run core/packages/engine/test/decisions*.test.ts`; expect all tests to pass.

## Task 2: Durable settings, log, feedback, and calibration

Files: create `core/packages/telemetry/src/decisions.ts`; add the next telemetry migration after the final budget ownership migration; new telemetry decision tests.

Interfaces:

- Store port reads/writes point settings with expected revisions, appends a decision, records verdict/optional correct label, lists records, reports per-point metrics, and retrieves compatible calibration examples.
- Records include prediction/fallback/effective answers, probabilities and provenance, latency, mode, acted flag, fallback reason, backend/model, point/schema identity, message identity, and static data disclosure. Keep actual state, instructions, and dynamic criteria descriptions ephemeral after redaction. Store separate input and semantic-schema hashes for cache/calibration identity. Raw source snapshots are not retained by default.

- [x] Write regressions for reopen/migration backup, workspace isolation, stale settings, exact feedback ownership, edited feedback, unknown outcomes, aggregate denominators, and bounded pagination. Observe failure before implementation.
- [x] Implement additive tables and strict store validation. Off requests make no model call; failures remain distinguishable from wrong predictions. Store failure cannot grant an action.
- [x] Add calibration tests below/at 200 eligible labels, incompatible schemas/models, duplicate feedback, zero probabilities, and held-out separation.
- [x] Fit bounded positive temperatures from a training slice only after 200 compatible ground-truth labels. Keep validation labels out of fitting and retain the unfitted distribution if held-out loss worsens. Persist sample count, schema identity, and validation evidence.
- [x] Run `npx vitest run core/packages/telemetry/test/decisions*.test.ts`; expect all tests to pass.

## Task 3: Built-in provider backend

Files: engine `decisions/builtin.ts`; bounded structured-output/log-probability ports in existing provider and model types; CLI adapter; new provider and CLI tests.

- [x] Write tests using the real existing provider SDK against a loopback fake server. Cover structured-output requests, complete versus partial token log-probabilities, unsupported providers, tool calls, output overflow, fallback attempts, cancellation, and accounting.
- [x] Observe the missing backend/port failures.
- [x] Implement the tool-free built-in backend using the configured `cheap` chain and existing credential/local-only filtering. Preserve deterministic fallback when no usable model exists.
- [x] Carry structured-output instructions and bounded log-probability metadata through the provider boundary only where supported. Use log-probabilities only when they can be aligned to the declared outcomes without inventing missing probability mass. Otherwise retain the explicit uncalibrated structured distribution.
- [x] Reuse task 13.2's admission and usage accounting on every attempt. A decision timeout or abandoned dispatch follows the same reservation rules.
- [x] Run the focused provider, engine, and CLI decision tests; expect all tests to pass without external network or paid calls.

## Task 4: Authenticated APIs and Core lifecycle

Files: protocol `decisions.ts` and routes; server handlers; CLI serve wiring; new route/runtime tests.

- [x] Add regression-first tests for authenticated settings/list/feedback APIs, workspace and message ownership, invalid IDs, stale writes, unavailable telemetry, and no arbitrary decision-execution route.
- [x] Add strictly validated GET/PUT `/mermaide/v1/decisions/settings`, paginated GET `/mermaide/v1/decisions`, GET `/mermaide/v1/decisions/metrics`, and POST `/mermaide/v1/decisions/{id}/feedback`. Expose only records/settings for the owning workspace. Ask before updating an existing exact OpenAPI path-list expectation if it becomes outdated.
- [x] Wire the service, cheap-role adapter, redactor, and store into Core lifecycle. Keep point invocation in task 22.2. Expose persisted records to read-only chat hydration/events without starting model work.
- [x] Verify an actual isolated Core can save/reload settings and display pre-recorded fake decisions, and that ordinary chat makes no decision call while points are off/unwired.

## Task 5: Decision strip and Decisions panel

Files: extension panel/command and narrow grants; `webview/decisions/`; chat decision strip; new browser, four-theme, and packaged checks.

- [x] Write browser regressions for exact message association, right/wrong feedback, optional correct-label input, stale replies, point-specific off/shadow/on controls, confidence provenance, empty/error states, and per-point accuracy/agreement denominators.
- [x] Build a message strip with prediction, mode, fallback reason, latency, and thumbs. Store verdict separately from an optional ground-truth class label. Do not imply a wrong answer supplies the correct class.
- [x] Build the Decisions page with each point's data disclosure, setting/revision, labeled accuracy, fallback agreement, confidence histogram, and calibration sample/evidence status. Do not hide failed or shadow decisions from inspection.
- [x] Add only the required panel grants. Run four-theme keyboard, axe, and CSP checks using production bundles.
- [x] Exercise settings, records, and feedback in the packaged fake-provider app. No real model/backend call is needed to prove the foundation.

## Task 6: Review, full verification, and continuation

- [x] Update design, guide, and task evidence without changing IDs. State that task 22.2 still owns the individual point integrations.
- [x] Run one fresh final review against this phase's source snapshot; fix material findings with observed RED-to-GREEN regressions and no re-review.
- [x] Run `npm run check`, `npm run check:full -- --ide`, `npm run eval:spec -- --strict`, and `git diff --check`. Record actual passes, failures, existing skips, and platform limits.
- [x] Mark 22.1 complete only after its acceptance evidence passes, then continue to the next ready task.

Keeping invocation in task 22.2 makes the service independently testable and preserves current behavior. It also means the new page can remain empty until a point is wired and explicitly enabled. Conservative label requirements make calibration take longer, but avoid training on invented outcomes.

## Completion evidence

Completed locally on macOS on 2026-11-03. One fresh review found three material service defects; six new regressions failed before the fixes and passed after them. Continuous scores now require explicit bounds, memory batches gate each entry independently with recorded question reasons, and eligibility requires an own-key array.

The full `npm run check:full -- --ide` passed in 7m 57s with 2,836 Core tests across 380 files, 15 existing skips, 139 script tests, all four-theme browser checks, the IDE rebuild, packaged history/settings/feedback, and zero OS keychain loads. The final standard check passed in 2m 08s with 2,838 tests after coverage-only additions; production source is identical to the full pass. Strict spec validation and `git diff --check` are clean. No dependencies, Git publication, or paid provider calls were used.

The scope remains task 22.1. Individual decision-point invocation remains 22.2, optional backends remain 22.3, and training/source collection remain 23.1 and 26.1. Linux, Windows, manual screen-reader use, and live-provider quality remain unverified. No minor review finding was deferred.
