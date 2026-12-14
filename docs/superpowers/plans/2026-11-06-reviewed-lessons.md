# Reviewed lessons implementation plan

Goal: Complete task19.3 on the verified16.2 store, retaining approval, privacy and scope.
Requirements: R44.4, R44.11, R44.15, R44.16; design Always-on workspace and Durable handoffs and reviewed lessons.

Prior art: explicit outcome records and evidence-linked proposals follow the accepted AgentBeacon/Taskuary design; no upstream code or dependencies are needed. SQLite unique dispatch/application identities provide idempotent local accounting rather than exactly-once external-effect claims.

Interfaces: Extend MemoryDraft with kind lesson and required trigger/applicability/action/verificationMethod/supersedes/source identifiers. Extend the shared local ledger, not core.db, for outcome history, proposal-trigger claims and application receipts. Outcomes default unknown; accepted, rejected, reopened, reverted and failed are explicit records. A fixed-failure proposal binds a real previous failure and a currently accepted completed source plus verification evidence. Rejection/reopening/reversion invalidate dependent fix claims. Corrections use correction_detect at its configured confidence threshold; off/unknown stays no proposal. Automatic drafting is separately opt-in and budgeted through cheap, with no tool access or permission grants.

Scope: repo/global review unchanged, explicit global consent; source metadata never grants trust. Supersession only activates with exact new-lesson approval and stays within admitted scope. Secret scanning recurses decoded lesson fields. Application receipts count confirmed model submissions once per entry/digest/turn, never preview reads; unavailable confirmation remains uncounted rather than fabricated. Sources and outcomes revalidate after every awaited generation/detection step. Pending trigger claims interrupted by a crash never auto-repeat a paid call.

- [x] Store/protocol (RED→GREEN): lesson schema, outcome transitions/history, source/outcome invalidation, supersession atomicity, repository/global filtering, decoded secrets, application uniqueness/restart, migration backup/newer refusal.
- [x] Runtime/Engine/Core API (RED→GREEN): source ownership/currentness, no implicit success, correction/fixed-failure triggers, opt-out/unknown/low confidence zero draft calls, stale async replies, generated secret rejection, unique trigger claims, actual request application accounting, authenticated revision-checked controls.
- [x] Editor/browser/packaged: lesson fields and clear provenance/counters, explicit outcome controls and automatic-draft opt-in, keyboard/four-theme accessibility, stale reset guards, real fake-provider correction→proposal→review→recall and rejection/reopening/deletion boundaries.
- [x] One fresh final reviewer (Astra), root Important/Critical RED→GREEN fix pass; freeze; npm run check then MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide; strict specs/links/IDs/dependency/Git audit; mark19.3 only with observed evidence.

Tradeoff: lexical applicability and explicit outcome maintenance make broad semantic learning and portable approval transfer harder; unverified outcomes cannot silently become success evidence. No paid calls, new dependencies, Git publication or other task implementation in this phase.

Review focus: revalidation across awaited detection/drafting/admission; literal and escaped secrets in every nested field; source/outcome ownership and explicit failure-resolution links; global evidence authority across edits; supersession/reactivation; stale UI resets; application counts under preview/retry/failure; privacy and crash-safe non-replay of automatic work.
