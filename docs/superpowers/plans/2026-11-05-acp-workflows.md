# External ACP workflows implementation plan

> Implement inline with executing-plans. Preserve the existing dirty workspace. Use one final fresh-context Astra review and one material fix pass, with no second review. Do not publish Git changes or change dependencies without authorization.

**Goal:** Implement task 12.2, covering agent-owned authentication, a one-time subscription notice, reported usage and external spec-task execution.

**Architecture:** Extend the installed ACP SDK client and external runtime. Reuse Core attention for credential-free method selection. Persist only notice acceptance and numeric usage metadata. Dispatch through TaskRunner with an explicit external model, supervised review and the existing verifier.

**Tech stack:** TypeScript, Node 24, existing ACP SDK 1.4.0, Core attention, registry settings, telemetry and TaskRunner. No new project dependencies.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R22.4, R22.14, R22.15, R22.5, R22.16, R22.6 and R22.17; ACP client authentication, usage and task-dispatch design.

This approach makes browser-based vendor login harder inside the required sandbox. Agents retain their own credential handling; unsupported terminal authentication receives an explicit refusal rather than wider process authority.

## Global constraints

- Preserve requirement and task IDs, task 12.1 and unrelated working-tree changes.
- Never read, store or proxy vendor credentials. Do not inherit Mermaide keys or runtime tokens.
- Do not accept vendor legal terms, authenticate a real account or spend the shared provider budget during automated checks.
- Acknowledging the notice explains subscription limits. It does not accept vendor legal terms.
- Use authored local peers and memory credentials for deterministic coverage. Live vendor installation requires separate dependency authorization.
- Do not turn missing usage into zero or price external models from Mermaide's catalog.
- Keep approval checks, verifier failures, review decisions and task receipts authoritative.
- Correct wrong tests only after explicit approval. No skipped or weakened assertions.

## Review focus

- Authentication method IDs, names and failures are untrusted. No credential payload or arbitrary method reaches logs, journals or a terminal invocation.
- Notice acceptance must match the selected source and survive restart without approving a replacement executable.
- Cumulative usage, multiple prompts, malformed values and missing reports must not duplicate charges or fabricate a complete total.
- External task retries must preserve current approved context and identity. Cancellation, rejection or failed verification must never complete the checkbox.
- Vendor conformance must distinguish observed local behavior from unavailable credentials, missing tools and unrun nightly jobs.

## 1. Authentication and terms notice

Files: `acp/src/client.ts`, CLI external runtime/registry, protocol external settings, native external-agent controls, focused new authentication/notice tests.

- [x] Write tests for auth-required session creation, explicit method selection, cancellation, unsupported terminal methods and secret-free failures. Run and observe RED.
- [x] Add bounded ACP authentication, with method selection through host-owned attention and no credential input. Preserve active-session ownership and cancellation.
- [x] Persist versioned, fingerprint-bound notice acknowledgement and display it before native session/task launch. Test restart, cancellation and changed identities.
- [x] Run focused tests to GREEN. Expected: no provider requests, credential reads or ambient key inheritance.

## 2. Agent-reported usage

Files: external model/usage adapter, CLI telemetry wiring, usage receipts and chat UI, focused normalization and replay tests.

- [x] Write cumulative token/cost, continuation, unknown-cost, malformed-report and redaction tests. Observe RED.
- [x] Record numeric reports as `source = 'agent-reported'`, with task/session attribution. Use session deltas and preserve unavailable counts/prices. Store no raw protocol metadata.
- [x] Show “reported by the agent” and “cost: not reported by agent” through existing chat/usage surfaces.
- [x] Run focused tests to GREEN, including actual telemetry persistence and restart reads.

## 3. External spec-task dispatch

Files: TaskRunner, Core routing and external admission, native task commands/menus, focused runner and real-Core integration tests.

- [x] Write tests for the same approved task context, exact external identity, verifier retry/failure, supervised rejection and cancellation. Observe RED.
- [x] Add “Run with…” using the existing run-task API model selection. Keep TaskRunner approval hashes, hooks, verification, review and receipts.
- [x] Run focused tests to GREEN, with zero native-primary-model calls.

## 4. Conformance and completion

Files: local mock-agent conformance, explicit opt-in vendor runner, packaged smoke, public guide/design/task/status.

- [x] Exercise all client methods with the authored mock, including auth and usage. Inspect available vendor commands and document the exact prerequisite and execution limits for codex-acp, Claude Code ACP, OpenCode ACP and Kiro CLI ACP.
- [x] Prepare nightly conformance without enabling unapproved automatic Actions or loading real account credentials. Record any required authorization or unavailable external prerequisite explicitly.
- [x] Align design and documentation with observed behavior and platform limits.
- [x] Run focused checks, then `npm run check:full -- --ide`, strict spec validation and `git diff --check`.
- [x] Perform one fresh Astra review. Fix material findings with observed RED-to-GREEN regressions and rerun the full gate.
- [x] Mark task 12.2 complete only when its required verification is observed. Record skipped checks and unresolved prerequisites without claiming them as passing.

## Completion evidence

Completed on macOS locally on November 5, 2026. The final full gate passed in 8m 57s: 3,312 Core tests, 15 existing skips and 153 script tests, browser checks, IDE rebuild and packaged workflow. One fresh Astra review produced four accepted findings, each fixed with observed failing-then-passing regressions. Approved fixture corrections preserve behavioral assertions. A local DNS failure required checksum-verified pinned debugger input cache preparation. No project dependencies, paid model calls or Git publication were added. Task 12.2 and the external-agent guide record the unverified paths.
