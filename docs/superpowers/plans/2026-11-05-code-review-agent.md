# Code and security review agent

Implement task 14.1 against the accepted R25.1–R25.4 design. Preserve current work, requirement/task IDs, dependencies and Git state. No real keys, paid model requests, commits, pushes or merges. Use local fake providers and memory credentials. Follow the existing inline execution choice, test-first implementation, one fresh Astra final review, then `npm run check:full -- --ide`, strict spec evaluation and the final documentation check.

## Scope and prerequisites

Existing subagents, read-only `review`/`security-verifier` agents, role routing, budget admission, checkpoint diffs, verifier, hooks, authenticated APIs and native Changes UI are available. Task 9.1 is blocked on upstream grammar licenses. The accepted R25 design explicitly permits directory/file grouping without graph communities; use that fallback and disclose graph impact as unavailable. Do not adopt unlicensed source or silently complete 9.1.

Implement deterministic review groups, independent review models, verified security findings, native line comments plus review summary, explicit review from turn/session/local Git/locally available PR refs, Stop hooks, opt-in final spec-task review and an explicitly installed pre-commit entry point. No automatic Git fetch, commit or hook replacement. A review never accepts/rejects source changes or grants tool permissions.

The durable design makes reviews restart-visible and prevents stale findings from appearing current. It makes changes to review provenance harder later: source identity and reviewer/verifier evidence must migrate together.

## Contracts

- Capture admitted textual diffs with canonical relative paths, hunk line anchors, bounded context, source hashes, current-byte checks and known author models. Resolve Git refs to immutable commit IDs before reading. Reject excluded, symlink, binary, oversized or unavailable sources explicitly; incomplete coverage cannot pass. Locally available PR refs use the same capture path without network fetch.
- Deterministic groups use sorted directory/file order, splitting large files by hunks to approximately 1,500 changed lines per group. Optional graph grouping/impact is an explicit port; unavailable graph data never becomes fabricated evidence.
- Every group runs in a separate read-only Engine child session with a pinned independent review-role model. Known author models are excluded. Unknown authorship requires two distinct review-role models. Missing independent capacity is unavailable, not a clean review. Existing admission, local-only mode, policy, exclusions and cancellation remain enforced.
- Structured findings contain path, changed-side line, severity, category, message and optional suggestion. Validate bounds and anchors against captured source, redact before persistence/display, deduplicate deterministically, and retain coverage/failure status. Malformed or interrupted group results cannot certify a run.
- Security mode sends candidate findings to fresh `security-verifier` sessions. Verifiers inspect independently with read-only tools. A traced source flow with checked source anchors is supported evidence; arbitrary PoC execution is not required or granted. Only reproduced findings enter confirmed comments; failed/missing evidence is listed separately as unconfirmed. No model-authored string alone counts as reproduction.
- Add a durable workspace review store with an additive migration after the existing latest migration. Runs bind source/configuration identity, group/model provenance and verifier evidence. Restart interrupts unfinished runs without replaying paid work. Read/stop/report APIs are workspace-owned. Current-byte drift invalidates findings and passing gates.
- Settings are revision-bound and opt-in for Stop and final spec-task review. Review-agent turns do not trigger review recursively. Final review runs after normal project verification; failures, incomplete coverage, stale source or blocking findings cannot certify a task. Manual/Stop reviews remain advisory and do not mutate source decisions.
- Native comments use VS Code's comments API and exact admitted source locations. The review panel presents summary, progress, coverage, findings/unconfirmed findings and safe navigation. Unsupported or stale findings do not attach to unrelated current lines. The panel has narrow route/command grants and renders model text as text.
- A CLI review command privately attaches to the owning Core and can wait for a staged/branch review. The optional pre-commit installer shows its exact script and preserves any existing hook; it never commits or changes Git configuration. Cancellation/timeout returns a non-success exit code and stops the owned run.

## 1. Capture, grouping and protocol

Files: new protocol review schemas, Engine review grouping/capture helpers, CLI source adapter and focused tests.

Write failing tests for stable grouping across input order, 1,500-line boundaries, large hunks, exclusions/binary/partial coverage, line anchoring, author exclusion, immutable refs and source drift. Implement the smallest typed contracts and deterministic grouping. Expected: every admitted changed line is represented once; rejected or missing inputs are explicit and cannot yield pass.

## 2. Durable coordinator and independent verification

Files: Engine review coordinator, workspace store/migration, CLI Engine/provider adapter, focused tests.

Write failing tests for author-model exclusion, independent child contexts, unknown-author two-model coverage, read-only tools, strict findings, duplicates, verifier evidence, unavailable/malformed results, cancellation, stale config/source, restart interruption and no replay. Test storage reopening and migration backup/recovery with synthetic data. Expected: only complete current independently reviewed results can pass; security comments require verified evidence.

## 3. APIs and runtime integrations

Files: authenticated server routes, serve wiring, slash command, hooks, spec runner and CLI/pre-commit adapter.

Write failing tests for auth/ownership, revisions, stop identity, zero-request read paths, hook recursion, final verifier ordering, source drift before task completion, private CLI attachment and existing-hook preservation. Observe failures before implementation. Existing exact route/migration lists or wrong fixtures require the user's explicit test-edit approval after the actual failure. Expected: all entry points use one coordinator and the existing model/tool/budget path, and optional settings stay off until enabled.

## 4. IDE comments and summaries

Files: native review controller and comments, review panel, host grants, localization, browser/native fixtures and packaged smoke.

Write failing tests for exact line comments, stale-source refusal, safe source navigation, unconfirmed security findings, settings revisions, keyboard actions, reset/late responses and narrow grants. Exercise the built UI under production CSP and four themes at desktop/narrow widths. Real Core/fake providers prove model separation, tool denial, comments/summary and cancellation. Expected: normal users can start, inspect and stop a review without editing implementation files or exposing credentials.

## 5. Final review and checks

Assemble only this phase's diff against a preserved source snapshot, not HEAD's earlier uncommitted work. Dispatch one fresh Astra read-only reviewer covering author independence, missing coverage, line/source drift, security reproduction, untrusted output, review recursion, task certification races, Git refs/paths/hooks, budget attribution, cancellation and restart. Fix material findings with observed failing-then-passing regressions; no second review.

Run full local checks including the rebuilt IDE, strict spec validation and whitespace validation. Update accepted design, guides/status/platform backlog and task 14.1 only after observed success, then run `npm run check` after final documentation. Record unverified live providers, production review quality, graph integration, manual assistive technology, Linux and Windows. Do not claim release readiness.
