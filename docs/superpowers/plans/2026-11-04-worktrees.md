# Worktrees and port blocks implementation plan

> **For agentic workers:** Use `superpowers:executing-plans` inline with TDD and one final fresh Astra review. The standing user instruction authorizes prerequisite-ready implementation without another planning approval pause. Do not commit or publish.

**Goal:** Complete task 11.1's isolated task worktrees, bounded concurrency, dev-server port allocation, and reviewed local merge flow for R21.1, R21.2, and R21.4.

**Architecture:** Add the `worktree/` module to the existing snapshot package. Core owns a durable workspace-scoped registry under its data directory. The typed Core API and native IDE commands expose preparation, completion, review, merge, and conservative cleanup; task 11.2 will consume the same service for its board and automated worker dispatch.

**Tech stack:** Existing Node 24, Git, snapshot/policy packages, Zod protocol, Core HTTP service, stable VS Code APIs, and existing test harnesses. No new dependencies or package changes.

**Spec:** `.kiro/specs/mermaide-ide/{requirements,design,tasks}.md`, parallel-work section and task 11.1. Policy, sandbox, project configuration, task execution, and native editor foundations are already complete. Graph task 9.1 is independent and remains held at its license gate.

## Constraints and decisions

- Preserve all existing dirty work, task IDs, policy floors, and tests. Use temporary authored Git repositories for mutations; never run this feature against Mermaide's current checkout during verification.
- No Git publication, dependency changes, paid providers, OS keychain, silent test corrections, or automatic Actions changes.
- Use standard Git worktrees and `git merge-tree` as the prior art. Managed paths are `<data>/worktrees/<canonical-repository-hash>/<task-slug>`, with task branches under `mermaide/<spec>/<task>`. Reject invalid or colliding identities rather than reuse unrelated branches or directories.
- Default capacity is 3, configurable within a bounded range. Ready worktrees consume capacity; completed worktrees move to review and release execution capacity. Queued requests retain their identity and materialize in order. Port claims remain until cleanup so retained servers cannot collide with new managed worktrees.
- Allocate blocks of 10, `basePort + 10 × index`; export `PORT` and `MERMAIDE_PORT_BASE`. Remap confirmed project named ports relative to its dev port; reject mappings that cannot fit the block or collide after environment-name normalization. Probe occupied ports and bound the search. These are managed allocations, not a guarantee against an unrelated process binding a port later.
- Keep committed base state explicit. Do not copy the original workspace's dirty or untracked files into a new task. Refuse merges while the destination is dirty. Show the task's tracked and new file differences, destination conflicts, and overlapping sibling paths before merge.
- Bind merge to the exact task tree, branch heads, current destination branch, and reviewed diff. Recompute before writing. A changed review requires another review. Use a temporary index for the candidate tree; do not alter the real index during preview. Run no hooks, external diff/textconv/merge/filter helpers, submodule recursion, credential helpers, or network/lazy fetches.
- Admit local Git metadata before Git reads, including paths, links, config, object-store alternates, and bounded pointer files. Initially support a normal repository root with its own `.git` directory and worktrees created and attested by this manager. Other linked/external metadata requires future trusted-metadata support.
- Cleanup only a still-owned worktree after a successful reviewed merge, when no dirty, untracked, ignored, or changed-source files would be lost. Otherwise retain it with a reason. Never force-remove a worktree or unrelated branch.
- Worktree creation grants no configuration trust. Opening its Core retains the existing first-workspace review and sandbox gates. The board, worker activity notifications, and automatic parallel spec scheduling remain task 11.2.

This approach makes support for external Git helpers and arbitrary pre-existing linked worktrees harder later. It keeps the initial trust boundary narrow and allows those cases to be added with explicit metadata and helper admission tests.

## Review focus

1. Malicious repository configuration or symlinked metadata must not execute helpers or read external files during preparation, preview, merge, or cleanup.
2. A changed source, branch switch, destination edit, or stale review must leave user changes intact and keep the task available for recovery.
3. Concurrent requests, restart, and cancellation must preserve registry ownership, capacity, FIFO order, and non-overlapping port claims.
4. A directory or branch that existed before the request must never be adopted, reset, or deleted as a task resource.
5. Newline/Unicode paths, binary changes, ignored files, port collisions, and oversized diffs must produce bounded, accurate review results or an explicit refusal.

## Task 1: Own the worktree lifecycle and ports

**Files:** new `core/packages/snapshot/src/worktree/{types,git,ports,manager}.ts`; snapshot exports; new focused tests under `snapshot/test/worktree/`.

**Interfaces:** `WorktreeManager.open({ workspace, dataDir, readAllowed?, projectPorts? })` returns a manager with `list()`, `settings()`, `configure({ concurrency, basePort })`, `prepare({ spec, task })`, `complete(id)`, `review(id)`, `merge(id, { reviewHash, mode, keep })`, `remove(id, { reviewHash })`, and `close()`. Records expose stable IDs, spec/task labels, owned branch/root/base, status, allocated ports/environment, and actionable errors. Internal Git access and port allocation are separate helpers.

- [x] Write lifecycle, FIFO/capacity, canonical-root aliases, branch/directory collisions, restart, occupied/named ports, and unsafe-metadata tests; observe RED.
- [x] Implement bounded private registry writes and serialized mutations, local Git admission, branch/worktree creation, and non-overlapping port blocks. Preserve pre-existing data on every failure.
- [x] Run focused lifecycle tests; expect PASS with zero helper-marker executions and no writes to unrelated fixture files.

## Task 2: Review and merge exact task state

**Files:** new worktree review/merge helpers beside the manager and new real-Git regression tests.

**Interfaces:** `review(id)` returns an exact review hash, source/destination heads, bounded patch and changed paths, merge-tree conflicts, and sibling overlaps. `merge` accepts `merge` or `squash`; returns the resulting commit, retained/removed state, and any cleanup reason. `remove` never discards unmerged or extra files.

- [x] Write RED for clean merges and squash, conflicts, sibling overlap, staged/new files, unchanged preview, dirty destinations, stale task/destination/tree/branch, helper denial, and conservative cleanup.
- [x] Construct candidate trees through a private temporary index, detect conflicts using immutable commits, validate again before execution, and perform the explicitly requested local merge with hooks/helpers disabled. Preserve the worktree and report recovery details if a Git operation fails.
- [x] Run focused merge tests and existing snapshot/policy tests; expect PASS and unchanged real index during preview.

## Task 3: Connect Core and native IDE commands

**Files:** protocol worktree schemas/routes; server worktree port and handlers; CLI service wiring; extension Core SDK grants and new native commands; package contributions/localization; new API/native/packaged fixtures.

**Interfaces:** authenticated workspace-scoped inventory/settings, prepare, complete, review, merge, and remove routes delegate to this manager. Native commands prepare a task, open its folder/terminal with allocated environment, complete/review it in a read-only document, and ask for the explicit merge or squash choice tied to that review.

- [x] Write auth/host, ownership, validation, review-token, native command, and zero-provider integration regressions; observe RED.
- [x] Wire the real service and stable VS Code command/document APIs. Keep worktree setup and configuration trust separate. Do not add a webview or duplicate the planned task board.
- [x] Exercise actual Core APIs and packaged native review/merge using an isolated repository. Preserve all existing assertions; ask before correcting an incorrect existing test.

## Task 4: Document, review, and verify

- [x] Add a worktree guide and index link; align design/task/status references without new requirement or task IDs. Describe dirty-base, helper, port-reservation, crash/restart, and platform limits accurately.
- [x] Run focused tests, Node 24/memory-keychain `npm run check`, `npm run check:full -- --ide`, strict spec validation, and `git diff --check`. Do not overlap aggregate and GUI runs.
- [x] Request one fresh Astra phase review. Fix material findings in one root pass with observed RED→GREEN tests and a passing full check. No second review.
- [x] Mark task 11.1 complete only after its implemented API/native behavior and required checks pass. Leave task group 11 and 11.2 open until their own evidence exists. Preserve the local ledger and snapshot; no Git publication is authorized.
