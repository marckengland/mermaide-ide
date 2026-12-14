# Custom agents and subagents — task 10.3

Implement R9.1–R9.3 using the accepted custom-agent design in `.kiro/specs/mermaide-ide/design.md`. Keep requirement/task IDs and existing built-in behavior stable. Execute inline under the user's standing authorization, without commits or dependency changes.

## Constraints and approach

Use the existing config compiler and exact-content safety review, Engine agent registry, policy layers, task tool, role routing, and shared budget admission. This follows the existing least-privilege policy pipeline and isolated child-session model. Custom agent rules cannot override global denies or hard floors. Inline MCP tools belong only to their owning agent. A running turn uses its admitted definition even if configuration reloads.

The stricter admission makes hot replacement of a running agent harder: edits take effect on later turns after review. This preserves an auditable permission boundary.

No paid providers, host keychain access, new dependencies, commits, publishing, or unrelated dependency upgrades. Use local scripted providers for verification. Preserve existing role-only metadata for built-in agents.

## 1. Compile approved definitions

Add an approved-source reader that retrieves the exact content-addressed bytes covered by the safety review. Compile Markdown front matter and body into a config-level definition, reusing the canonical schema. Reject malformed, unsupported, ambiguous, or missing bodies; surface source problems. Preserve connector metadata normalization without ignoring restrictions. Read/write/shell/web/MCP tags explicitly restrict the offered and executable tool set. Omitted tools use the safe read-only default; an empty list permits no operational tools.

Tests first: complete metadata/body, absent/changed approval, invalid model/permissions, tool defaults, duplicate or built-in names, inline server ownership. Run focused config tests; expected RED before implementation, GREEN after.

## 2. Enforce agent capabilities and scoped policy

Extend existing agent definitions and reloadable registry without replacing built-ins. Pin admitted definitions per turn; an unavailable custom agent must fail closed rather than fall back to build. Merge custom permission rules for each action through the existing policy engine with the same floors and global denies, without mutating shared policy. Explicit session/turn model pins precede agent defaults. Route custom roles through existing routing.

Tests first: tool offer and execution restrictions, global deny/floor precedence, concurrent agent separation, model precedence, reload during a turn, switch with history retained. Run focused engine/policy tests.

## 3. Wire inline MCP and delegation

Compile inline servers under reserved, deterministic agent namespaces, retaining source provenance and approval checks. Scope tool exposure/execution and auto-approval to the owning agent. Reuse existing MCP registry-launch checks, sandbox, secrets, and egress controls. Wire approved custom agents into CLI startup/reload and discovery.

Extend task-tool delegation to admitted custom agents while retaining depth-one, idempotency, cancellation, isolated context, final-summary return, and the architect/editor exception. Do not let a restricted parent obtain broader child capabilities. Reuse existing child usage attribution and shared budgets. Add the specified read-only security-verifier built-in.

Tests first: two agents' inline-server isolation, unreviewed changes, custom child context/summary, denial of capability escalation, inherited model pins, cancellation, usage rollup and zero calls after budget refusal. Run focused CLI/MCP/engine integration tests with local fakes.

## 4. Verify and document

Document authoring, precedence, review/reload, delegation, and actual limitations. Update task 10.3 only after its complete behavior passes. Preserve IDs and eliminate duplicate documentation.

Run `npm run check`, `npm run check:full -- --ide`, `npm run eval:spec -- --strict`, and `git diff --check`, using Node 24 and memory-keychain test settings. Add a packaged-app check for custom agent discovery/switch/delegation where the existing smoke harness supports it. Record any skipped platform or external-service paths explicitly.

Request one final fresh-context read-only review of the phase on GPT-6 Astra, apply material findings with observed RED→GREEN evidence, and rerun affected/full checks. Return execution to the parent model. No repeated review loop.

## Result (2026-11-04)

Implemented on macOS locally. The final platform check passed in 8m 39s with 3,030 Core tests across 428 files, 15 existing skips, script checks, four-theme browser checks, and packaged custom-agent review, picker refresh, isolated delegation, and history retention. One fresh Astra review identified four material findings; each has observed RED→GREEN regression evidence. Follow-up tests bind admission to the actual tool and policy revision, preserving the original pipeline assertions.

No dependencies, commits, or paid provider calls were added. Durable definition snapshots, Linux/Windows execution, live-provider quality, and manual screen-reader validation remain outside this completed local scope. After restart, unfinished custom turns fail safely before model/tool execution. The final standalone standard check and strict spec check are recorded in the local phase ledger.
