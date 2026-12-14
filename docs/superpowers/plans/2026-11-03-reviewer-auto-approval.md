# Reviewer auto-approval implementation plan

> **For agentic workers:** Use executing-plans for the engine integration. Independent policy/storage tasks may run in parallel under dispatching-parallel-agents. One fresh final review; no commits.

**Goal:** Complete task 14.3, R10.8 and R10.12, without weakening any existing permission or untrusted-content gate.

**Architecture:** A deterministic policy classifier admits optional review of low-risk asks. An isolated, tool-free review-role model returns a bounded approve/deny reason; errors retain human approval. Durable per-session state latches off after the configured denial limit (default 3). Receipts record decisions but cannot restore automated authority after a restart. Existing exclusions, agent scope, rules, hooks, checkpoints, and execution gates remain in force.

**Stack/spec:** Existing Node 24, TypeScript, Zod, SQLite, provider factory, and permission schema. Public requirements R10.8/R10.12/R10.16; design Permissions evaluation pipeline; existing reviewer fields in `permissions.yaml`.

## Constraints and decisions

- Disabled by default; enabled kinds default to none. Use existing reviewed permission configuration. No new dependencies, Git operations, live providers, or OS-keychain access.
- Preserve the dirty checkout; baseline `/tmp/mermaide-reviewer-before`. Keep requirement/task IDs stable and existing tests unchanged unless the user approves a correction.
- Initial deterministic eligibility covers admitted regular workspace reads, bounded ordinary workspace-file writes through built-in edit tools, while known-safe shell commands retain their existing allow policy and explicit shell asks remain manual. Protected/config/executable-control paths, unknown effects, unsupported network/MCP risk, untrusted arguments, substitutions, broken policy, agent denials, and exclusions retain user approval or denial. This conservative scope makes future tool support require an explicit risk classifier.
- Reviewer denials accumulate for the session; approvals do not reset them. Once disabled, configuration changes and Core restart cannot reset that session's latch. A new session starts fresh.
- Review sees bounded redacted action/context/policy data; action or policy too large is not truncated into an approval. The model has no tools. Local-only and local-pinned sessions cannot send review data to a cloud model.
- Bind approval to exact call, args, policy/config identity, and runtime. Recheck after the model and after asynchronous hook/checkpoint work. Restarted pending model approvals ask the user.
- Additive migration 12 retains normal database backup behavior. Ask before correcting the existing exact migration-list expectation.

## Review focus

1. Denies and untrusted/configuration asks can never enter model review.
2. Race conditions, cancellation, errors, malformed model output, stale files/config, and restart cannot turn missing authority into execution.
3. Parallel calls cannot race through the session denial cutoff; receipts and counters update atomically.
4. Reviewer prompts, reasons, persistence, and telemetry do not expose secrets or treat model text as instructions.
5. User/hook approvals retain their existing semantics, and automatic approval still passes hooks, checkpoint, and sandbox execution.

## Tasks and interfaces

### 1. Policy settings and eligibility

Files: `policy/src/{rules,reviewer}.ts`, index export, new policy tests.

Produces `reviewerSettings(policy: CompiledPolicy)` returning `{enabled,kinds,maxDenials,identity}` and `reviewerEligibility(engine: PolicyEngine, input: {name,args,effect,actions,untrusted?})` returning `{eligible,reason,identity,actionHash,settings}`. Identity changes with relevant compiled policy; only native Mermaide settings can enable review. Eligibility reevaluates production verdicts, canonical paths and shell parsing. Broken/unsettleable/untrusted asks are ineligible.

- [x] Write failing tests for default-off, precedence, enabled kinds, low-risk reads/writes/shell, hard denies, tainted/complex commands, protected/outside paths, and broken policy.
- [x] Implement minimal settings retention/resolution and deterministic eligibility; run narrow tests.

### 2. Durable session state and receipts

Files: `storage/src/permission-reviews.ts`, migration 12, index export, new storage tests.

Produces `createPermissionReviewStore(db)` with `state(sessionId)`, `receipt(toolCallId)`, and `record(input)`; input includes session/turn/call IDs, decision (`approve|deny|unavailable`), reason, actual model or null, action/policy hashes, maxDenials and timestamp. Return state `{denials,disabled}`. One receipt per call; conflicting bindings fail. State/receipt commit atomically; duplicate calls do not increment again.

- [x] Write failing regressions for accumulated denials, sticky cutoff, new-session isolation, idempotency, ownership/hash mismatch, rollback and reopen.
- [x] Add tables/migration/store and run focused tests; request existing migration assertion correction separately.

### 3. Engine gate and configured model

Files: `engine/src/permission-reviewer.ts`, tool-step/engine dependency integration, `cli/src/permission-review.ts`, CLI serve wiring; new engine/CLI tests.

Consumes tasks 1/2. An optional `ToolPermissionReviewer` controller reviews only original policy asks before attention cards. It exposes review plus runtime-ticket validity/consumption; absent configuration preserves current behavior. Reviewed results are advisory, checked again before tool execution. Model callback returns `{decision,reason,model}` from an isolated review-role call with no tools. Persist bounded sanitized receipts; tag provider usage to the owning session and review role.

- [x] Add failing real-engine tests for approval through hooks/checkpoints, denial-to-user fallback/cutoff, unsafe asks never reviewed, concurrent calls, changed policy/args, abort/timeout and restart.
- [x] Implement the optional gate and serial per-session controller, preserving synchronous policy checks.
- [x] Add model adapter and verified config admission; test prompt bounds/redaction, role/local routing, output validation and usage.

### 4. Documentation and final verification

- [x] Document explicit YAML opt-in, eligible kinds, cutoff/restart behavior, reasons, and unsupported risk classes.
- [x] Correct maintainer checklist's stale CI statement and release blocker/status entries after evidence.
- [x] Run one fresh review, fix material findings with regressions, strict spec lint, `npm run check`, and `npm run check:full -- --ide`.
- [x] Record macOS evidence and unverified platforms/live-model behavior; no release publication.
