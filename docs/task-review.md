# Review of completed tasks

Reviewed on 2026-11-02 against the working tree based on `5c3b278`. All **44 previously completed leaf tasks** were checked against their descriptions, current implementation, tests, and recorded limitations. This review found nine issues affecting ten tasks. Those ten tasks were reopened in [tasks.md](../.kiro/specs/mermaide-ide/tasks.md); their historical completion evidence is retained. All nine findings are now repaired; the [follow-up](#repair-verification-follow-up) records current evidence and remaining limits.

The other 34 tasks have supporting implementation and test evidence within their local development scope. That is not a release certification. Existing platform, signing, publication, live-provider, and scheduled-CI gaps still need their own evidence. A passing existing suite does not disprove an uncovered defect.

## Original findings and repair evidence

### FT1: Redirects bypass outbound network policy

Owner: **2.2**. High impact. [Egress.fetch](../core/packages/egress/src/egress.ts) checks and watches the initial host, then lets undici follow redirects automatically. The redirect destination is neither checked against local-only policy nor recorded in the audit log.

A network-disabled MockAgent reproduction allowed localhost to redirect to `blocked.example`: `allows('blocked.example')` was false, but fetch returned HTTP 200 from that host and logged only localhost as successful. No external network was contacted.

Completion evidence needed: reject local-to-blocked and allowlisted-to-blocked redirects; allow and audit permitted hops; bound redirect chains and preserve HTTP method/body rules. Cover a network-mode change during the chain. Existing Egress tests pass but do not cover this boundary.

Resolution (2026-11-02): FT1 is fixed in the working tree and task 2.2 is complete again within local scope. Redirects now use manual per-hop dispatch with current-policy admission, audit records, a 20-redirect bound, HTTP method/body handling, cross-origin credential stripping, and a watcher on each active streaming destination. An independent review identified a referrer-policy regression; its RED→GREEN test now verifies that restrictive policies persist through later redirects.

Verification: all 35 tests in `core/packages/egress/test/egress.test.ts` pass, including blocked localhost/allowlisted redirects, relative and cross-origin allowed hops, redirect modes, method/body rules, loop bounds, live policy changes, redirected streaming, credentials, invalid destinations, and referrer policies. The configured `npm run check` passes under Node 24.21.0 on macOS (local). Tests use local servers with offline host routing. No live-provider or Linux/Windows verification is claimed. Intermediate redirect bodies are cancelled without buffering; their audit byte counts report consumed body bytes, not wire-level traffic.

### FT2: Aggregate chat references bypass file exclusions

Owners: **3.2 and 4.8**. High impact. [gitDiffText](../extensions/mermaide/src/chat/references.ts) collects complete staged and unstaged diffs. The Core's [reference admission](../core/packages/engine/src/turn/turn-engine.ts) checks exclusions only for file/folder references. A tracked file named in `.mermaideignore` can therefore enter model context through `#Git Diff`. Diagnostics aggregation also needs the same path check.

This finding follows the current source path; a real VS Code attachment flow was not executed. Secret-pattern redaction does not enforce arbitrary excluded filenames.

Completion evidence needed: an integration test with an excluded tracked file containing changed text and a diagnostic. Neither `#Git Diff` nor `#Problems` may attach its content or diagnostics. Apply exclusion before collecting attachment content, and keep allowed files usable.

### FT3: Rejecting an older turn removes later edits

Owner: **3.5**. High impact. [ChangeReview](../core/packages/engine/src/review/changes.ts) computes a turn's diff from its pre-turn checkpoint to current disk. Reject-all reverses that entire diff, including edits made by subsequent completed turns.

A temporary-workspace reproduction ran two autopilot turns changing separate lines in one file. Rejecting the first returned success, removed the second turn's edit, and restored the initial file. Observed: `reject first result true second turn remains false restored initial true`.

Completion evidence needed: preserve a turn-specific post-edit baseline or refuse unsafe older-turn rejection. Verify sequential turns, overlapping changes, and manual edits after the reviewed turn. Rejecting one turn must preserve unrelated later work.

### FT4: Skipped verification can complete a task

Owner: **5.5**. High impact. [Verifier](../core/packages/specs/src/verifier.ts) returns `skipped` when a confirmed project has no configured checks. [TaskRunner](../core/packages/specs/src/runner.ts) treats `skipped` as a passed outcome and checks the task off. A receipt saying skipped does not satisfy R3.5's completion requirement.

This is a static control-flow finding. Completion evidence needed: an empty confirmed command configuration leaves the task unverified and unchecked; configured build and linked tests must pass before completion. Any exception needs an explicit requirement and approval contract, not an implicit success branch.

### FT5: Run All can continue after spec approval becomes stale

Owner: **5.5**, integrating with **5.3**. High impact. [TaskRunner](../core/packages/specs/src/runner.ts) checks eligibility before the run, but does not refresh approved hashes and enforce phase eligibility at each task boundary. Its per-task reload can use stale state. [SpecEngine.locate](../core/packages/specs/src/engine.ts) loads state without the hash refresh performed by other engine operations.

This is a static control-flow finding; no timing-sensitive race was reproduced. Completion evidence needed: changing approved requirements/design/tasks between two tasks prevents the next task from starting until approval is restored. Cover both already-persisted stale state and edits not yet observed by the watcher, and reject completion evidence against changed approved input.

### FT6: Sync mutates config formats declared read-only

Owner: **4.10**, shared boundary with **4.2**. Medium impact. [syncFiles and resolveConflict](../core/packages/config/src/modes.ts) write/delete targets without the migration write guard. Loading a newer format as read-only does not protect it from the subsequent sync operation.

A temporary-workspace reproduction established identical version-2 MCP configs, changed the Kiro side, and synced. `prepareConfigWrite` refused the newer target, but sync overwrote it without a conflict. Observed: `newer file overwritten true`. Import once skips existing differing files; this review does not claim it overwrites them.

Completion evidence needed: newer-version files survive sync writes, deletions, and conflict resolution unchanged, with a visible read-only reason. Exercise both sync directions and preserve existing supported-version sync behavior.

### FT7: Real usage lacks task/spec attribution

Owners: **2.6 and 2.7**. Medium impact. [priceCall](../core/packages/telemetry/src/price-call.ts) writes `agentRunId`, `specId`, `taskId`, and `filesTouched` as null. The [production recorder](../core/packages/cli/src/serve.ts) stores that result without enrichment. [ChatView](../extensions/mermaide/webview/chat/ChatView.tsx) still presents session cost in the task-cost component.

The spec runner now exists, so the earlier deferral awaiting its IDs is an integration gap. SQL views alone do not establish real task/spec totals.

Completion evidence needed: a real task-run integration emits attributed model calls, nonempty task/spec aggregates, a task cost header, and a completion receipt. Keep session totals consistent and unknown values explicit. Role attribution that depends on open routing work remains separately owned.

### FT8: An unknown cache split can look like complete cost

Owners: **2.5 and 2.6**. Medium impact. [normalizeUsage](../core/packages/providers/src/usage.ts) can derive uncached input from total input while treating unreported cache counts as zero. [costFromRates](../core/packages/telemetry/src/cost.ts) excludes absent cache counts from its completeness decision even when cached input has a different catalog price.

A network-disabled SDK replay used a paid, nonlocal OpenAI-compatible endpoint with total prompt/completion counts but no optional cache detail. At input/output/cache-read rates of $10/$20/$1 per million tokens, 1,000 prompt and 50 completion tokens produced `cacheRead: null`, `incomplete: false`, and a complete cost of $0.011. The actual uncached/cache split was unknown. This tests a supported endpoint shape, not a claim about a named provider's current responses.

Completion evidence needed: distinguish documented non-applicable categories from unreported billable categories. Test missing cache detail on a paid provider and preserve known/free-local behavior. Existing tests encode some missing categories as complete; explain the contract mismatch and obtain approval before changing those assertions. Do not weaken them to silence the finding.

### FT9: Bug-fix pinning misses indirect regression files

Owner: **5.6**. Medium impact. [BugfixRunner](../core/packages/specs/src/bugfix.ts) pins literal command paths and files edited during reproduction. An existing test reached through `npm test`, a directory, or a script include can remain unpinned and be weakened during the fix. Pinning also truncates to 200 files. The historical status disclosed part of this limitation; it still leaves the reproduction-integrity obligation incomplete.

This is a static coverage finding. Completion evidence needed: identify the regression artifacts explicitly or otherwise protect the complete relevant set; refuse incomplete pin sets. An indirect test edit or deletion must invalidate verification even if the reproduction then exits zero. Cover the pin-count boundary. Retain direct-file protections.

## Coverage of every previously completed leaf

“Supported” means no additional task-level defect was established by this bounded review. The named tests and source are evidence, not proof that every edge case is covered. Paths below are repository-relative.

| Task | Verdict | Implementation and test evidence; remaining limits |
|---|---|---|
| 1.1 | Supported locally | Hygiene files; `scripts/check-dco.mjs`, `check-licenses.mjs` and matching script tests. PR automation remains suspended under 27.13. |
| 1.2 | Supported locally | `build/upstream.json`, patches, build scripts, `scripts/test/build-ide.test.mjs`. Historical app-build evidence; no fresh packaged build or platform certification. |
| 1.3 | Supported algorithm | `build/scripts/update-upstream.mjs`, build-ide selection tests. Weekly/security-response operation remains with 27.13. |
| 1.4 | Supported | Shared protocol route/client/OpenAPI, server/storage, bundles, port inventory; storage and script provenance tests. |
| 1.5 | Supported locally | Turn journal/recovery/runtime; engine fault tests and CLI idle-network test. Linux/Windows fault evidence remains with 27.3. |
| 1.6 | Supported locally | Server security, private runfile and workspace lock; security/storage tests. Platform-specific token/file-mode gaps remain tracked. |
| 1.7 | Supported local schemas | Versioned schemas, validator/build and schema tests. Public schema publication is still a release prerequisite, not delivered hosting. |
| 1.8 | Supported locally | Supervisor/bridge/SSE and bundle-core; bridge tests exercise Core start, restart, ownership and stop. No packaged-app staging run. |
| 1.9 | Supported local policy | Dependency policy, inventory, Node fetch, port/license scripts and tests. Scheduled scanning remains with 27.13. |
| 2.1 | Supported test scope | Keychain abstraction, secret routes/settings and keychain tests. Real OS-keychain cases were skipped. |
| 2.2 | FT1 resolved locally | Per-hop redirect policy/audit and 35 Egress tests; configured check passes. Linux/Windows remain unverified. |
| 2.3 | Supported locally | Catalog layers, signed feeds, pricing/cliffs/cache tests. Publication and live price validation remain separate. |
| 2.4 | Supported contracts | Provider factory, retries/cache/tool repair and provider protocol tests. No live vendor verification. |
| 2.4b | Supported contracts | Bedrock/Azure/host quirks/tool shim/TTL tests. Available-secret smoke jobs do not prove every live provider. |
| 2.5 | Repaired locally: FT8 | Original finding above; current tests and verification are recorded in the follow-up. |
| 2.6 | Repaired locally: FT7, FT8 | Original finding above; current tests and verification are recorded in the follow-up. |
| 2.7 | Repaired locally: FT7 | Original finding above; current tests and verification are recorded in the follow-up. |
| 3.1 | Supported | Chat store/sync/render/announcer and chat-sync/render tests; no fresh manual screen-reader check. |
| 3.2 | Repaired locally: FT2 | Original finding above; current tests and verification are recorded in the follow-up. |
| 3.3 | Supported | Attention cards, supervised gate and session state; modes-attention and view/route tests. Budget production has a later owner. |
| 3.4 | Supported | Loop guard/detection and guard tests. Live-model evaluator quality and restart counters remain limited. |
| 3.5 | Repaired locally: FT3 | Original finding above; current tests and verification are recorded in the follow-up. |
| 3.6 | Supported local policy | Policy hierarchy, chained-command deny, prefix rules, untrusted arguments and property suites. Workspace trust and reviewer work remain open. |
| 3.7 | Supported | Secret references, redactor, shell/hook/MCP execution wiring and secret/redaction tests. No live secrets were used. |
| 3.8 | Supported local scope | Sandbox wrappers, Egress proxy and Landlock helper; sandbox/escape tests. No new Linux/Windows execution. |
| 3.9 | Supported | Tools/LSP/watcher and per-call admission pipeline; file/shell/pipeline tests. Todo UI and child telemetry still have disclosed limits. |
| 4.1 | Supported | Config compiler/service origin precedence and watchers; config/resolution/mode tests. |
| 4.2 | Supported mode behavior | Kiro/AGENTS mapping, import/sync/conflicts and mode tests. Newer-format safety fix is assigned to 4.10. |
| 4.3 | Supported assembly | Steering/inline/prompt builder and steering tests. Exact tokenizers, meter UI and active/open-editor context remain separate work. |
| 4.4 | Supported with limitation | Project-setup agent, scoped writes and review tests. Two-way sync of unreviewed on-disk drafts needs follow-up validation; not reproduced in this audit. |
| 4.5 | Supported current triggers | Hook service/runner and recursion/lifecycle tests. Headless file events, git triggers and workspace trust retain their documented limits. |
| 4.6 | Supported | Hook tree/form/drafts/starters and UI/service tests. No live-provider draft quality or packaged-app check. |
| 4.7 | Supported with limitation | MCP transports/OAuth/policy/meter/starter implementation and tests. Disable override remains process-local; resource/prompt UI is partial. |
| 4.8 | Repaired locally: FT2 | Original finding above; current tests and verification are recorded in the follow-up. |
| 4.9 | Supported page scope | Egress audit reader and Privacy UI/routes/live tests. Does not establish redirect-policy correctness under FT1. |
| 4.10 | Repaired locally: FT6 | Original finding above; current tests and verification are recorded in the follow-up. |
| 5.1 | Supported | Task parser/state/atomic marker writers and property/state tests. Filesystem mode/symlink caveats remain disclosed. |
| 5.2 | Supported library | Prompt manifest/library/agent/write-scope tests. Scripted checks do not measure live-model spec quality. |
| 5.3 | Supported phase engine | Phase/hash/approval/impact and route tests. Execution-boundary integration is assigned to 5.5. |
| 5.4 | Supported | Project command detectors/confirmation/service/property tests. First-open prompts and heuristic Gradle parsing retain their limits. |
| 5.5 | Repaired locally: FT4, FT5 | Original finding above; current tests and verification are recorded in the follow-up. |
| 5.6 | Repaired locally: FT9 | Original finding above; current tests and verification are recorded in the follow-up. |
| 5.7 | Supported stated UI | Specs tree/lens/banner/receipt tests. External Agent/Open session/cost actions remain partial; no packaged visual run. |
| 5.8 | Supported deterministic eval | Prompt/spec lint fixtures, baseline diff and suite tests. Live-model quality and automatic PR checks remain unverified. |

## Verification and boundaries

- `npm run check -- --keep-going`: passed on macOS (local), Node 24.21.0, in 1m 31s. All 14 configured steps passed, including typecheck, Core/script tests, both builds, dependency/license/provenance checks, generated inventory, schemas, localization, issue-log validation, and both eval suites. Core results: 164 files passed; 1,913 tests passed and 15 skipped. Skipped cases remain unverified. Prompt eval: 40/40 passed with no baseline change. OS-keychain probe: zero loads.
- `node evals/spec/run.ts --strict` under Node 24.21.0: passed with zero findings, 478/478 criteria referenced, and 177 tasks. All 316 original criterion IDs and all task IDs/titles/optional markers remain. The only status changes are the ten reopened leaves and parent groups 2, 4, and 5.
- Focused review runs: foundation/provider checks passed 193 tests with two OS-keychain skips; chat/config checks passed 67 tests; spec/project/workflow checks passed 217 tests. These are overlapping subsets of the full suite, not additional unique coverage.
- Four safe defect reproductions succeeded: redirect containment bypass, unknown paid-provider cache completeness, older-turn rejection removing a later edit, and sync overwriting newer config. Their observed bad results are recorded with the findings above. FT2, FT4, FT5, and FT9 remain source-level findings; FT7 is visible in the production usage recorder and UI.
- All 122 checked local Markdown paths/anchors resolved, excluding tool-default templates and fixture examples. `git diff --check` passed. External URLs were not fetched.

Local temporary logs: `/tmp/mermaide-compound-check.log` and `/tmp/mermaide-compound-strict.log`. Temporary reproduction scripts: `/tmp/mermaide-audit-egress-cache.mjs` and `/tmp/mermaide-audit-repro.mjs`. The finding descriptions above preserve their scenarios without requiring those temporary files.

The safe reproductions used temporary workspaces or network-disabled MockAgents. They demonstrate defects rather than passing acceptance tests. No repository tests were modified or weakened, and no production fix is claimed by this review.

No live providers, real OS keychain, Linux/Windows, packaged IDE, manual accessibility, signing/publication, or dogfood gate were exercised. `check:full` was not run because this work changes specs and review evidence rather than platform-sensitive implementation. Existing dependency/protocol edits in the working tree were preserved and are not attributed to this review.

## Repair verification follow-up

All FT1–FT9 findings are repaired in the current working tree. The original diagnoses above describe the audited code before repair. Task IDs, requirement IDs, and historical evidence remain unchanged.

| Finding | Implementation and regression evidence |
|---|---|
| FT1 | Per-hop network admission/audit, redirect modes/method/body rules, referrer policy, and streaming-host cancellation; `egress/test/egress.test.ts` |
| FT2 | Pre-collection exclusion for Git/diagnostics, selected Git executable, and Core aggregate path admission; `aggregate-references.test.ts`, `aggregate-reference-exclusion.test.ts`, `configured-git-reference.test.ts` |
| FT3 | Per-file post-tool fingerprints and refusal before any selected file is changed; `review-ownership.test.ts` plus existing review/routes cases |
| FT4 | Confirmed empty check configuration cannot complete a task; `specs/test/runner.test.ts` |
| FT5 | Fresh approval eligibility plus captured hash identity, including changed-and-reapproved inputs; `specs/test/runner.test.ts` |
| FT6 | Newer-format protection for both sync directions, deletion, and resolution; `config/test/sync-read-only.test.ts` |
| FT7 | Production calls persist qualified task/spec/run attribution and edited files; scoped cost headers and receipt; `task-usage.test.tsx`, `task-cost-scope.test.ts` |
| FT8 | Real SDK replays retain unknown cache counters; incomplete/ambiguous charges cannot overstate a lower bound; `providers/test/cache-usage.test.ts`, `telemetry/test/cache-completeness.test.ts`, `cost-lower-bound.test.ts` |
| FT9 | Complete declared/static regression artifacts, nested-runner refusal, deletion detection, and pin-limit boundaries; `specs/test/bugfix-pins.test.ts` plus existing Bug Fix routes |

`npm run check:full` passed on macOS (local), Node 24.21.0: 2013 Core tests passed, 15 skipped; script tests, typecheck, builds, dependency/license checks, spec evaluation, all 40 prompt cases, webview accessibility/CSP checks, packaged IDE build, and packaged-app smoke checks passed. OS keychain loads: zero.

The independent review identified nested test-runner pinning and changed-and-reapproved input gaps; both received failing regressions before their fixes. Additional checks covered the editor's configured Git executable and Bedrock's SDK cache defaults.

One intermediate full check failed the external Open VSX install with `EPROTO WRONG_VERSION_NUMBER`. The unchanged packaged-app retry passed. Investigation also found that the recording proxy injected plaintext HTTP after a CONNECT failure; the utility now closes an established tunnel and records a bounded error code. New local regression tests passed before the final full rerun. Verification acceptance and retry behavior were not weakened.

The user approved only the aggregate-reference fixture's source paths, three cost-completeness corrections, the new replay subtotal correction, and the prompt baseline refresh for explicit regression-artifact guidance. Other pre-existing behavioral assertions were preserved.

Remaining limits: FT3 fingerprints are process-local, so rejection after restart safely refuses instead of risking data loss. Unsupported/dynamic Bug Fix commands require complete explicit artifact declarations. Historical null attribution is not backfilled, previously stored costs are not repriced, and role routing remains with 7.2. Live providers and Linux/Windows were not exercised. Dedicated aggregate-reference and task-cost flows were checked through integration tests rather than a separate manual packaged-app session. This local verification does not certify release readiness or complete the queued Spec Map, compaction, or skill-update features.
