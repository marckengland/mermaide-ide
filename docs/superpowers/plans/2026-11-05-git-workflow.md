# Git workflow implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline, with one final independent review. Git publication and project commits are not authorized.

**Goal:** Complete task 15.1 against R39.1–2, R39.5–10 and R5.9, R5.11–12.

**Architecture:** Keep task lifecycle integration in the spec runner and Git operations in a host service. Native IDE commands review exact plans before changing settings, installing hooks, pushing, or creating a PR. Git hooks attach to the owning Core through its private transport.

**Tech stack:** Existing TypeScript, Node 24, Git, permission cards, command sandbox, gh/glab. No added dependencies.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` and `design.md`, Git workflow.

## Constraints and decisions

- Preserve the existing dirty checkout. Capture a source snapshot before edits; all Git mutation tests use disposable repositories.
- Enabling branch-per-spec explicitly enables verified-task commits; a false commitPerTask setting is rejected with branchPerSpec. Disabled specs retain their current behavior.
- Refuse dirty initial source/index, detached or unexpected branches, unsafe metadata, excluded or pre-existing task changes, ambiguous default branches, and stale approvals.
- Prior art: Git's explicit path commits and hook chaining. Stage only admitted task paths; never stage the repository wholesale.
- Use the existing cheap-role auxiliary path for commit subjects; append exact IDs in host code. PR bodies use observed receipts and truthful cost totals.
- A hooksPath override means `.git/hooks` is inactive. Install within the admitted active hooks directory, preserving its existing executable as `<name>.mermaide-prev`. Installation and removal require review of exact hashes and retained originals.
- A clean code revert does not remove installed hooks. Provide and test an owned-only restore operation; never overwrite a changed hook or previous hook.
- Makes later work harder: conservative clean-source checks require users to separate manual edits before enabling automated commits.

## Review focus

1. Concurrent index, source, branch, settings, or hook changes must invalidate an approval without overwriting unrelated state.
2. Existing hooks, Husky relative paths, failures, recursion, partial installation, and interrupted removal must preserve user hooks.
3. Unknown/default branch destinations and expired/replayed plans must not cause network publication.
4. A failed commit, hook, message generation, or stale verification must not mark a task complete.
5. PR descriptions must distinguish passing verification, historical receipts, unknown costs, and incomplete usage without disclosing secrets.

### Task 1: Verified task branch and commit lifecycle

**Files:** `core/packages/cli/src/git-workflow/{git,service}.ts`, `core/packages/specs/src/runner.ts`; new CLI and runner tests.
**Interfaces:** Runner consumes optional `git.prepare(spec, signal)` and `git.commit(input, signal)` lifecycle ports. Service consumes admitted Git reads, policy-backed execution and cheap-role generation.

- [x] Write real-repository tests for disabled/enabled preparation, exact commit paths and IDs, dirty/staged changes, stale sources and command failure; run red.
- [x] Implement the lifecycle seam and branch/commit service; run narrow tests green.
- [x] Prove failed lifecycle operations leave tasks unchecked and do not make extra primary-model calls.

### Task 2: Reviewed publication and native commands

**Files:** New protocol `git-workflow.ts`, server port, host runtime, native `specs/git-ui.ts`; routes, server wiring, CLI serve and extension manifests.
**Interfaces:** `planGitWorkflow` returns an expiring exact-state plan; `applyGitWorkflow` consumes its hash once. Native commands display the full description and request explicit approval. Push always asks through permission cards; PR runs gh/glab through current policy and sandbox.

- [x] Write red tests for forged/expired/replayed plans, default/unknown destinations, changed HEAD and truthful PR evidence.
- [x] Implement settings, PR, push and native review commands, with no implicit push or login; run narrow tests green.

### Task 3: Chained Git hooks and CLI attachment

**Files:** New hook installer and hook-run CLI modules; hook service, CLI args/main, protocol/server hook route; hook and CLI tests.
**Interfaces:** `mermaide hook-run PreCommit|PostCommit` privately attaches without starting Core; authenticated hook route fires reviewed hook definitions. Hook install/restore plans include exact existing bytes and modes.

- [x] Write red executable fixture tests for chaining, Husky, pre-commit denial, post-commit reporting, recursion, retained bytes/modes and restore round trip.
- [x] Implement bounded validated installation, refusal of symlinks/ambiguous paths, recovery and owned-only removal; run narrow tests green.

### Task 4: End-to-end evidence and completion

- [x] Add real-Core and packaged IDE workflow checks using local fake providers and disposable Git/hosting fixtures.
- [x] Run focused tests and typecheck; obtain one fresh Astra review against this phase's snapshot and resolve important findings with failing regressions first.
- [x] Run `npm run check:full -- --ide`, strict spec evaluation and whitespace checks.
- [x] Document controls, errors, hook recovery and unverified platforms. Mark task 15.1 only after passing evidence; run `npm run check` after final docs.

No commit, push, PR, merge, new dependency, paid call, real credential or OS-keychain access is part of implementation execution.

## Observed local evidence

On 2026-11-05, `npm run check:full -- --ide` passed on macOS (local), Node 24.21.0, in 9m 46s: 3,551 Core tests, 15 existing skips, 153 script tests, all webviews, IDE build and packaged checks. OS keychain loads were zero. One fresh review's five findings have regression fixes; the approved fixture corrections preserve their behavioral assertions. The earlier startup-budget miss did not recur in the unchanged isolated test or final full run; its cause remains unconfirmed. Strict spec evaluation preserves 509 criteria and 179 task IDs.

The completion record is followed by the required post-documentation `npm run check`; its observed result is retained in this plan's local ledger. No project Git publication or dependency changes are authorized or performed.
