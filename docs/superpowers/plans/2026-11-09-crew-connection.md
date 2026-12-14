# Optional Kiro Crew connection implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline, then one fresh final reviewer. Preserve the dirty checkout and do not publish Git changes.

**Goal:** Implement task 19.7's optional Gateway inventory, dispatch and dashboard fallback for R22.7/R22.18, with a concrete local backend contribution for the externally dependent R22.9.

**Architecture:** Core owns explicit workspace consent, keychain references, bounded Egress requests and metadata-only dispatch receipts. The existing board retains all native cards and adds cached Crew cards. Native host commands own setup, confirmation and external navigation. Crew is never started or installed implicitly.

**Tech stack:** Existing Node 24, TypeScript, Zod, Egress, keychain, private JSON storage and React/native VS Code APIs. No dependencies added.

**Spec:** `.kiro/specs/mermaide-ide/{requirements,design,tasks}.md`, task 19.7, R22.7/R22.18/R22.9.

## Global constraints

- Keep IDs stable and preserve all earlier uncommitted work. No commits, pushes, PRs, merges, dependency changes, real credentials or paid calls.
- Default off. Diagnostics and invocation-owned Cores never poll Crew. Every Mermaide feature works with Crew absent, incompatible or disabled.
- Pin reference contract to Crew 0.13.0 at `911f409daa2cfe733e6663025904617d3a705705`; recheck authenticated `/api/version` and validate every response. Unsupported/failed contracts expose safe dashboard links only.
- The pinned Gateway accepts a port-scoped `mc_token_<port>` session cookie, not an arbitrary bearer header. Resolve only an explicitly supplied keychain reference, over HTTPS except literal loopback/localhost. Never put credentials in URLs, logs, files or webviews; refuse redirects.
- Upstream OpenCode's binary override also requires OpenCode version/config behavior. Do not impersonate it. Prepare a dedicated backend contribution; upstream publication and acceptance remain separate external steps.

## Review focus

1. Disable, credential rotation or origin change during awaited I/O must stop old requests and invalidate old cards/confirmations without transferring account ownership.
2. A timed-out or interrupted dispatch may already have incurred external work. Persist intent before POST, never retry automatically, and preserve an explicit uncertain receipt across restart.
3. Incompatible/malformed/oversized/redirected responses cannot compromise credentials, invent costs, hide native cards or enable dispatch.
4. Server labels/IDs/links are untrusted. Render bounded redacted metadata, derive links locally, and resolve current owned card IDs before navigation.
5. No-consent, diagnostics and CI modes must make zero Gateway/model requests. Optional failures must leave the native board, cancellation and diagnostics usable.

## Task 1: Gateway contract and durable connection

Files: new `protocol/src/crew.ts`, `cli/src/crew/{store,client,runtime}.ts`, and focused `cli/test/crew/` tests.

- [x] Write RED tests for default-off/no traffic, private bounded state, exact version/shape gating, cookie scope, redirects/size bounds and safe metadata projection.
- [x] Implement the pinned GET `/api/version`, `/api/chat/slots`, `/api/crons` contract with existing Egress and explicit keychain references. Cache inventory in memory; a background refresh never blocks native board reads.
- [x] Write RED tests for revision/credential changes, durable one-use request IDs, unknown transport outcomes and restart without repeated POST.
- [x] Implement confirmed dispatch using deterministic `POST /api/chat/slots` creation followed by `POST /api/chat?ws=1`; preserve only hashes/IDs/status, never prompt text. Audit admission precedes side effects. Native controls and budgets remain independent; clearly disclose Crew-owned permissions and billing.

## Task 2: Core and IDE surfaces

Files: protocol routes/board schema, server Crew port, CLI serve wiring, native Crew commands, board host/controller/React UI and focused API/browser/native tests.

- [x] Write RED authentication, stale revision, card ownership and disabled Core mode tests, then wire bounded Crew APIs and protected private state paths.
- [x] Preserve native board cards/actions and add Crew inventory, cached status and native setup/dispatch/dashboard actions. Keep external stop/review/merge unavailable.
- [x] Test hostile labels/IDs, keyboard actions, disconnect/stale replies and unknown-cost labels with the existing browser harness. Test native confirmation, secret handling and safe navigation without new dependencies.

## Task 3: Contribution, documentation and proof

- [x] Prepare a concrete local upstream backend proposal/patch with pinned provenance and explain why OPENCODE_BIN is insufficient. Do not claim upstream acceptance or publish without explicit authorization.
- [x] Prove a real Core plus local fake Gateway can list sessions/jobs, dispatch once, reject stale/unknown contracts, preserve receipts across restart and disable without model calls or real credentials. Add packaged native proof.
- [x] Update public design/docs; keep R22.9's upstream dependency explicit. One fresh final review; root fixes Important/Critical findings RED→GREEN in one pass.
- [x] Freeze source/tests and run `MERMAIDE_CHECK_WORKERS=1 npm run check` plus `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide`. Validate strict specs, links, IDs, unchanged dependencies/HEAD and preserved baseline.

The version gate makes supporting other Crew builds deliberate work later. The paired local dispatch intent makes retries conservative: an unknown remote outcome needs human reconciliation in Crew.

## Local completion evidence (2026-11-09)

The standard gate passed in 12m 20s and the full macOS/IDE gate in 21m 24s with one worker. Both passed 3,964 Core tests across 704 files (15 existing skips) and 163 script tests. Four-theme webviews, desktop/remote builds and packaged Crew inventory, native confirmation, dispatch and fallback passed. The Crew proof used zero provider calls; OS-keychain loads were zero. All five Important independent-review findings and the dispatch-time version fallback finding have regression fixes. The unchanged Egress architecture guard initially matched callback type declarations; function-property syntax fixed that match, and both final gates passed afterward.

These checkboxes cover the local implementation plan. Task 19.7 remains unchecked because the dedicated backend contribution is unpublished and R22.9 still needs upstream implementation and acceptance. No Git publication, dependency changes, real Crew authentication or paid calls occurred. Linux, Windows, live providers, OS-keychain prompts, manual assistive technology and long-running external operation were not verified. Supporting more Crew builds and safely reconciling unknown remote outcomes remain deliberate future work.
