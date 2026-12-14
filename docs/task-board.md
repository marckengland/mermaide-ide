# Run independent tasks from the task board

Open **Mermaide: Open Task Board** from the Command Palette. The board shows Queued, Working, Waiting on you, In review and Done. Each card includes its source, spec and task IDs, branch, selected model, elapsed time and available cost. Missing usage is **Unknown**. Partial pricing is an **At least** subtotal marked incomplete.

## Queue tasks

1. Commit the approved spec inputs and the code the workers need. Worktrees start from committed HEAD; they do not copy dirty files.
2. Expand **Queue independent tasks**, choose a spec, and select unfinished leaf tasks. Requirements-first, design-first and Quick specs with current approvals are eligible.
3. Confirm that the selected tasks are independent and their prerequisites are merged. Dependency waves describe ordering; they do not establish independence.
4. Choose **Queue selected tasks**. The existing worktree concurrency limit and port allocation apply.
5. Choose **Open** on each prepared card. Its worktree opens in a separate window with its own Core. Review that workspace's configuration and confirm its project commands. Execution waits for both reviews and matching approved source inputs.

The parent attaches to those existing Cores through the private local broker. It does not start hidden workers, copy credentials into worktrees, inherit configuration trust, or approve prompts. Answer a worker's permission, question or budget card in its window.

## Inspect and stop work

**Working** means the worker reports an active task. A running tool is named on its card. **Waiting on you** explains a pending review, permission, disconnection, stop or failure. Open the worktree to inspect the details.

**Stop** carries the task execution's identity. A stale card cannot stop a newer execution. Cancelling a queued task prevents dispatch. If releasing its queue claim or capacity fails, cancellation stays pending and reconciles after restart. An executing task waits for cancellation to settle. Existing files remain available for review.

After 60 seconds without progress, a working card shows an advisory. A known running tool or deliberate user wait suppresses that warning. One native notification is eligible per inactivity episode when notifications are enabled and the IDE is unfocused. Real progress rearms the next episode. Silence never marks a task successful, stops a tool, or repeats an action.

The queue survives a parent Core restart. The board reconnects to matching active executions or durable receipts. An uncertain start stays waiting for inspection; it is not automatically replayed.

For a failed run, choose **Run the task again** on the task card in its worker window. This starts another run in the same session against the approved inputs pinned by the Board. The Board follows the worker’s retry and moves the task to **In review** when the new receipt passes.

## Review and merge

A queued task enters **In review** only after its Core saves a passing verification receipt. **Review diff** opens the existing read-only worktree review. **Merge** uses the existing exact-content review, merge-or-squash choice, cleanup choice and explicit native confirmation. **Done** means the owned branch was merged.

Manually prepared worktrees also appear, with unavailable model and cost information left unknown. Their review status describes the worktree, without claiming task verification. Their native review and merge rules are unchanged. See [task worktrees](worktrees.md).

## Limits

- Workers need an open workspace window and their own reviews. Unattended windowless startup is deferred.
- Plan and Bug Fix workflows use their existing execution flows. This queue accepts executable leaf-task workflows.
- External-agent, Crew and terminal labels can come from trusted host contributions. [External-agent adapters](external-agents.md) and the [Crew connection](kiro-crew.md) supply their own transports; the board does not start external agents or accept webview-supplied session registrations.
- Local queue and worktree metadata stay under the data directory's `worktrees/` tree and are omitted from portable backups.
- Linux, Windows and manual assistive-technology use require separate verification.
