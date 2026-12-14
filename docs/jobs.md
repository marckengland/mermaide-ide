# Durable workspace jobs

Task 19.1 adds persistent work records to the workspace Core database. Normal turns, subagents and accepted spec runs use the existing execution pipeline. A restart recovers committed work after its previous lease expires; it does not grant new permissions or certify unfinished verification.

## Inspect and control work

Use an existing workspace Core:

```sh
mermaide jobs list --json
mermaide jobs pause
mermaide jobs list
mermaide jobs resume
mermaide jobs cancel <job-id>
```

All commands accept `--workspace <directory>` and `--data-dir <directory>`. They attach through private local authentication and never start a Core implicitly. The API exposes the same controls at `GET /mermaide/v1/jobs`, `PUT /mermaide/v1/jobs/control`, and `POST /mermaide/v1/jobs/{id}/cancel`, under the normal Host, Origin and bearer-token checks.

The list returns bounded metadata: job ID, kind, status, attempts and timestamps. Prompts, source snapshots, permission layers, tool results and worker credentials remain private database data. Turn and task progress continue through their existing events and APIs.

Pause persists across restart. It stops new root dispatch while work needed by the current task drains. A spec run saves its successful task checkpoint and waits before the next task. `control.ready` means no worker retains an active lease; a queued job or a turn awaiting a user decision may still exist. Resume permits dispatch again. Cancellation records the stop and invalidates owned child work before signalling live workers. It cannot undo effects already performed. Edits already awaiting review still need the user’s decision; accepting or rejecting them closes that review without restarting the cancelled job.

## Recovery boundaries

Migration 18 adds jobs, delegation outbox records and queue control state to `core.db`. Claims carry increasing fence tokens and a 15-second lease, refreshed every three seconds. A dead process can therefore delay recovery briefly. An expired worker cannot save a newer attempt's checkpoint or result.

A task-tool handoff commits its child assignment, immutable attempt identity, parent wait and dispatch intent in the same transaction as the child turn. Restart dispatches or re-waits for that child. Returns are cached once for the committed assignment; duplicate results reuse the cache. Cancelled and stale results cannot resume a parent. The normal tool-result/history transaction controls the parent's next step.

Agent admission saves the exact definition, inherited permission restrictions and tool filters, and private MCP ownership identities before dispatch. Recovery requires matching current reviewed admission for the agent and its parent. Missing, changed or quarantined definitions fail before a model call. It never substitutes a newly approved agent with broader capabilities.

Spec jobs retain their accepted inputs, attempt limit, session, pinned model, turn identities and orchestration checkpoint. Stable turn operation keys prevent a second accepted turn for a replayed attempt. Recovery reruns verification when required. It reconciles a matching saved receipt at the final checkpoint gap and verifies again without replaying the completed turn or hooks. Changed inputs block recovery. A crash during preparation or final hooks/Git work without a completed receipt blocks the job because those effects may be uncertain.

Graceful Core shutdown preserves unfinished jobs; explicit Stop or Cancel records cancellation. Doctor's diagnostics-only Core does not dispatch or recover jobs. Data maintenance refuses unfinished accepted work. For offline maintenance, stop the daemon first and retain the existing recovery copy.

## Scope and recovery limits

An interrupted external side-effect tool remains interrupted for user review. Explicit user resume creates a new worker attempt and retains the admitted agent snapshot; it does not rerun the uncertain tool automatically. Host-owned workflows such as independent Code Review use their own coordinator records and fail closed after losing that coordinator. Noninteractive `mermaide run` work is invocation-owned: a later Core cannot replace its temporary policy or budget. It does not recover unrelated workspace work, and its unfinished turns/spec jobs stop safely after owner loss. Run the command explicitly again; automatic resumable CI would require restoring the original constraints.

[Monitors](monitors.md) use this store for recurring checks and conditional actions. Calendar schedules, remote workers and the updater remain separate tasks. Pause/drain is the checkpoint barrier available to a future updater.

There is no exactly-once guarantee for external commands, edits or network effects. Stored snapshots and checkpoints follow the workspace database's retention and portable-backup behavior. Migration uses the existing pre-upgrade backup and refuses downgrade writes. Restoring an older database backup is an offline recovery operation that can discard later writes.

Local verification uses scripted models and a disposable macOS user service. Linux/systemd, Windows service recovery, reboot/logout behavior, long-running production workloads and live provider/keychain operations require separate platform evidence.
