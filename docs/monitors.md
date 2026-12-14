# Recurring monitors

A monitor checks a command, HTTP endpoint, workspace file, GitHub pull request or GitHub Actions run on a fixed interval. It stays silent while its condition is clear. When the condition first matches, it notifies you, runs a command or starts a supervised agent turn. Checks themselves make no model calls.

Keep a workspace Core running, for example with the [user daemon](daemon.md). The monitor CLI attaches to that Core and never starts one implicitly.

## Add a monitor

Save a JSON definition, then admit it explicitly:

```sh
mermaide monitors add monitor.json --workspace /absolute/path/to/project
mermaide monitors list --workspace /absolute/path/to/project --json
```

For a command check with no model use:

```json
{
  "name": "Build check",
  "schedule": { "everySeconds": 300 },
  "check": { "kind": "command", "command": "npm run build" },
  "condition": { "kind": "exit", "code": 1 },
  "onTrigger": { "kind": "notify" }
}
```

The command runs in the workspace under current permission policy and the OS sandbox. A user daemon has a minimal service environment and does not inherit your interactive shell's PATH. Use an absolute executable path for tools outside the system PATH. An ask shows the exact command in the monitor's session. Denied or unanswered commands do not run. Commands can change files or perform other permitted effects, including command checks. Choose the command accordingly. Check output is used in memory and is absent from monitor status and notifications.

Intervals range from 60 seconds to 30 days. The first check runs after one interval. A workspace admits at most 100 monitors, with at most four active occurrences. An occurrence never overlaps itself. The next check is scheduled after settlement; a sleeping or stopped Core does not accumulate missed checks.

## Check and condition reference

| Check | Fields | Supported conditions |
|---|---|---|
| `command` | `command` | `exit`, `contains`, `changed` |
| `http` | `url` | `status`, `contains`, `changed` |
| `file` | workspace-relative `path` | `exists`, `contains`, `changed` |
| `pr` | GitHub `repository` such as `owner/repo`, `number` | `state`, `changed` |
| `ci` | GitHub `repository`, Actions `runId` | `state`, `changed` |

Conditions use these exact forms:

```json
{ "kind": "exit", "code": 1 }
{ "kind": "status", "code": 503 }
{ "kind": "contains", "text": "build failed" }
{ "kind": "exists", "value": false }
{ "kind": "state", "value": "merged" }
{ "kind": "changed" }
```

`contains` searches literal text. It does not evaluate code or regular expressions. PR states are `open`, `closed` and `merged`. CI conditions use the reported status or conclusion, for example `queued`, `in_progress`, `success`, `failure`, `cancelled` or `timed_out`.

A matching condition triggers once until a later check clears it. Failed actions also consume that transition; they do not repeatedly retry a repair against an unchanged condition. `changed` treats the first sample as its baseline, then triggers for each different observation. File fingerprints cover contents and existence. HTTP fingerprints cover the status and body. PR and CI fingerprints cover normalized state.

File checks refuse links, paths outside the workspace, excluded or denied files, special files and files larger than 64 KiB. HTTP checks use audited Egress, a 30-second deadline and a 64 KiB response limit. Each redirect must remain allowed by policy and network mode. Add a deliberate network allow rule through the normal permission settings for HTTP or hosting checks; a policy ask is reported as a check failure, rather than silently granting access.

PR and CI checks use GitHub's read-only REST endpoints. For private repositories, add `"credential": "$env:GH_TOKEN"` to the check. The normal secret resolver looks in the credential store, then the Core environment. Store the credential there; never put its literal value in monitor JSON. Credentialed redirects cannot change origin or downgrade TLS. No hosting CLI or login process is started.

## Trigger actions

```json
{ "kind": "notify" }
{ "kind": "run-command", "command": "npm run collect-diagnostics" }
{ "kind": "run-agent", "agent": "review", "model": "local/model", "prompt": "Investigate the reported failure." }
```

A command action uses its configured command literally, without substituting the observation into shell text. An agent action submits a normal supervised Core turn. Its durable monitor occurrence remains active until any pending edit review is settled. Model routing, source approval, tool permissions, review and spending limits apply. The observation is redacted, bounded and marked as untrusted data before it enters the prompt.

With `monitor_trigger` on, Core can ask an extra question about an eligible trigger. A yes probability of at least 0.8 on the explicit `withhold` question holds back the action. The monitor's confirmed condition and schedule decide when a trigger is eligible. False conditions, non-edge events, and failed observations make no decision request. See [Decisions](decisions.md).

Native notifications contain a generic message and a link to the monitor session. They respect the existing notification setting. Opening a session never approves a command or starts a model request. If the IDE is absent, inspect durable status with `monitors list`. Failures report once until a successful check. The CLI lists definitions and status, so treat its output as private configuration.

## Disable, pause and recover

Use the current `id` and `revision` returned by `monitors list`:

```sh
mermaide monitors disable mon_0123456789abcdef0123456789abcdef --revision 1
mermaide monitors enable mon_0123456789abcdef0123456789abcdef --revision 2
mermaide monitors remove mon_0123456789abcdef0123456789abcdef --revision 3
mermaide jobs pause
mermaide jobs resume
```

A monitor retains its owner session during Storage cleanup, including while disabled. Remove the monitor at its current revision to cancel its occurrence and release that retention protection. Removal does not delete session history itself.

Disable cancels the current occurrence before signalling commands and agent turns. A stale revision returns a conflict. Re-enabling schedules a fresh interval and rearms the condition. Queue pause prevents new dispatch; active work drains using the existing [jobs controls](jobs.md).

After a restart, an admitted agent occurrence rejoins its same turn. A command that may have run before the crash is not replayed. Its monitor is disabled with `uncertain` status; inspect the effects before explicitly re-enabling it. Check failures expose bounded status, not raw error or response content. Commands already executed cannot be undone by disabling a monitor.

Schema migration 19 adds monitor state to `core.db`. The existing migration runner backs up schema 18 before upgrade and refuses to open a newer schema with older code. Stop the daemon before offline maintenance and follow the existing Storage recovery process. Never edit applied migrations or replace a live database to remove one monitor.

Calendar cron schedules, webhook agents, worktree-based scheduled execution and Inbox delivery remain task 18.3. This task provides fixed intervals and supervised Core sessions. Linux and Windows runtime verification remain in the platform backlog. Live GitHub credentials, paid providers and long-running production workloads are not covered by local fixture checks.
