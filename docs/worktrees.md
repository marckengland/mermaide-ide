# Task worktrees

Use task worktrees to work on independent changes in separate Git branches. Core owns their directories, port blocks, queue, and merge receipts. These native worktree commands make no model calls. The [task board](task-board.md) can queue approved independent tasks and dispatch them after their user-opened workspace Cores complete their own reviews.

## Prepare and open a task

1. Open a normal Git repository root in Mermaide. It must contain its own `.git` directory.
2. Run **Mermaide: Prepare Task Worktree**. Enter a spec or task group ID and a task ID. IDs accept ASCII letters, digits, dots, underscores, and hyphens, up to 100 characters, with no `..`, trailing dot, or `.lock` suffix.
3. Run **Mermaide: Open Task Worktree** to open it in another window, or **Mermaide: Open Task Terminal** to start an idle terminal there.

The branch is `mermaide/<spec>/<task>`. Its base is the current committed `HEAD`. Dirty and untracked files in the original workspace are not copied. Preparation refuses an existing branch or directory rather than adopting it.

Worktrees live under `<data>/worktrees/<canonical-repository-hash>/`. Creating one does not approve its agent configuration. Its own Core still requires the normal first-workspace configuration review.

## Ports and capacity

Run **Mermaide: Configure Task Worktrees** to set the ready-task limit, initially 3, and base port, initially 3000. The limit accepts 1 through 32. Tasks beyond the limit wait in a persistent FIFO queue. Marking a task ready for review releases capacity for the next queued task.

Each prepared task claims ten consecutive ports. Core skips occupied or already claimed blocks and probes IPv4 and IPv6 listeners. The terminal receives `PORT` and `MERMAIDE_PORT_BASE`. Confirmed `project.json` named ports become `MERMAIDE_PORT_<NAME>`, offset relative to the confirmed dev port. Offsets must fit the ten-port block. Names that collide after normalization or overwrite the base variable are refused.

These are managed allocations. An unrelated process can bind a probed port later. Retained worktrees keep their port claims until safe cleanup.

## Review and merge

1. Finish the changes in the task directory. Run the project's checks there.
2. Run **Mermaide: Mark Task Worktree Ready for Review**. This changes its worktree status; it does not certify checks or mark a spec checkbox complete.
3. Run **Mermaide: Review Task Worktree**. Read the read-only document, including changed paths, binary flags, conflicts, overlapping sibling paths, and the patch.
4. Run **Mermaide: Merge Task Worktree**. Choose a merge commit or squash commit, then keep the worktree or remove it if safe. Confirm the destination branch in the final dialog.

Core recomputes the review before writing. Changes to the task files, source or destination heads, branch, indexes, or review content require another review. The destination must be clean. Core pauses other mutations during the merge and refuses to begin while primary or background work is active. Overlap warnings identify shared paths; conflicts prevent merging.

Commits use the local identity `Mermaide <tasks@mermaide.local>`. The operation runs no Git hooks or signing helpers and does not publish anything. Preview uses private objects and an index, leaving the original files, index, and refs unchanged.

## Retained work and recovery

Cleanup never forces removal. Active Cores or workers, dirty or extra files, ignored files, changed source state, special index flags, or uncertain ownership keep the worktree with a reason. Stop its worker, review again, and use **Mermaide: Remove Task Worktree** after a successful merge. That command also cancels queued or failed tasks that own no directory or branch, allowing preparation to be retried. Partial setup resources remain retained for recovery.

Restart preserves queue and ownership records. Interrupted preparation or merging becomes failed and retains owned resources. Use **Mark Task Worktree Ready for Review** on a recoverable task. Core checks whether a recorded merge is already committed before allowing another review; it does not automatically replay the merge. Invalid registry state disables this feature while preserving its files.

Git ref and index locks protect the reviewed operation. Filesystem checkout is not a crash-atomic transaction. A failed merge can retain private index and review backups for recovery. Inspect retained state before taking manual Git action.

## Boundaries and verification

The initial implementation admits a normal repository root and its own attested task worktrees. Task and destination branches must be direct references; symbolic branch aliases are refused. Arbitrary linked or external Git metadata, object alternates, partial clones, sparse checkouts, submodule changes, and symlink changes are refused. Git includes, filters, and custom merge drivers are refused; global configuration, hooks, external diff/textconv helpers, external diff ordering files, filesystem monitors, network access, and lazy object fetching are disabled. Reviews and metadata reads have explicit size and path limits.

Commit-message generation keeps its existing boundary and refuses linked Git metadata outside the open workspace. Use the parent window's task review and merge commands for this workflow.

Storage usage still counts these directories. Portable backups omit their project files, Git pointers, registry, and execution state; use Git and an appropriate project backup for that work.

Current verification is in task 11.1 of the public task list. Linux, Windows, older Git versions, manual screen-reader use, and uncontrolled concurrent external filesystem writers require separate evidence. No paid provider is needed for this workflow.
