# Model roles

Roles choose an ordered chain of models for a kind of work. Configure your chains in `~/.mermaide/models.yaml`. The built-in roles are `default`, `spec`, `frontend`, `backend`, `review`, `research`, `summarize`, `cheap`, and `escalation`; additional role names are supported.

```yaml
version: 1
roles:
  default: [anthropic/claude-sonnet-5]
  frontend: [moonshot/kimi-k3, openai/gpt-5.6-sol]
roleGlobs:
  frontend: ["**/*.{tsx,css,vue,svelte}"]
routing:
  auto: false
  escalateAfterFailures: 2
  maxFilesBeforeEscalate: 5
```

Use model IDs present in your catalog. The Core skips chain entries without credentials. An explicit model pin fails visibly when unavailable. Balanced, Budget, Local-only, and Frontier presets are starting points to validate against your own work.

## Choose a default model

Use **Mermaide: Open Models and Providers** to inspect effective role chains or apply a preset. To choose an individual default model, edit the matching section of `~/.mermaide/models.yaml`. A session's explicit model selection takes precedence over inferred role selection.

This minimal example uses GPT-6.1 Sol:

```yaml
version: 1
roles:
  default: [openai/gpt-6.1-sol]
```

Merge that role into an existing file rather than replacing its other settings. The model must exist in the catalog, its provider needs a valid credential, and network policy must permit the request. See [saving and checking a key](onboarding.md#save-a-key-from-models-and-providers).

## Selection and overrides

A workspace `.mermaide/models.yaml` can override individual roles, globs, and routing settings after configuration review. Changing that file requires another review. Workspace settings cannot replace user provider endpoints or credentials. **Models and providers** shows each effective chain and whether it comes from user or workspace configuration. Saving user chains does not copy workspace overrides into your global file.

Selection follows the session's explicit model pin, a task's `_Role:` tag, the agent's role, then a majority of candidate-file glob matches. When no glob is decisive, `task_role` can select an available role if both auto routing and the decision point are on. Core otherwise uses `default`. See [Decisions](decisions.md). Task candidates include paths named in the task and its relevant design sections. Ordinary chat can use attached file paths. Built-in spec, review, and research agents declare their roles; titles and commit messages use `cheap`, and compaction uses `summarize`.

Network policy still applies to every model request. A selected model does not grant network access. Local-only mode blocks remote requests through the existing Egress gate and records denied attempts. Keep local models first in a Local-only chain.

The router keeps the chosen model through a spec task or subagent run. Two failed verifications, more than three edits to one file without progress, or a growing file count request escalation. A failure does not create a clean checkpoint. The switch waits for a task boundary, passing verification, or an accepted diff. A spec retry stays inside the existing task. You may need to review its changes or start another task run before a pending escalation can take effect.

Ordinary chat keeps verification history across user turns. A new user turn is a task boundary, with fresh file and edit counters. Two rejections can therefore request escalation for the next turn. New passing checks and newly completed todos reset edit-churn counts. An explicit session model pin remains authoritative, including when you pin the model already in use. Removing the pin takes effect on the next user turn. Changed effective chains refresh inferred selections at the next permitted checkpoint.

Open **Model details** under a reply to inspect model-call decisions, reasons, alternatives, and estimated costs. An unpriced model shows an unknown estimate. Known costs estimate uncached input and expected output, rather than the final bill. Existing turn APIs include these records, and the usage log records the selected role.

Auto-routing estimates use each candidate’s output allowance. Legacy role-first estimates can retain the initial output allowance during fallback. Use recorded usage for actual call costs.

The Core stores routing state and decisions in the workspace database. Restart preserves pins, failure counts, and event deduplication. Migration 11 adds tables without rewriting earlier history; the normal migration backup remains available. A resumed older turn without a durable model pin stops and asks you to start a new turn. Corrupted routing state fails visibly.

Transient provider fallback can choose another model before any output at a clean checkpoint. After output or edits, the Core keeps the model pinned. Missing credentials cannot silently replace a pin during active work. Local-only selection requires a local provider or loopback endpoint as well as Egress permission. An allowlisted cloud host is insufficient. Denied endpoints are recorded, and Egress still enforces actual connections.

## Configure auto routing

Auto routing is off by default. Open **Mermaide: Configure Auto Routing…** from the command palette. Enabling it discloses the extra review calls that sampling can make. Configure a stronger model in your `review` role before using agreement sampling. The reviewer is your configured judge; agreement does not prove correctness.

The native controls change user settings only. Each control shows the effective value and its user or reviewed workspace source. A stale save requires a reload. User settings use these defaults:

```yaml
version: 1
routing:
  auto: false
  cacheAware: true
  reviewSampleRate: 0.1
  minimumAgreementSamples: 20
  minimumAgreement: 0.85
  escalateAfterFailures: 2
  maxFilesBeforeEscalate: 5
```

Set `reviewSampleRate` to `0` to disable extra review calls. You can increase the sample and confidence limits, but cannot lower them below 20 completed samples and a 0.85 Wilson lower bound. Twenty perfect samples are still insufficient at 95% confidence; 22 perfect samples clear the default bound.

At a permitted boundary, auto routing compares current schedule prices, admitted prompt size, candidate output allowances, and expected verification success. It minimizes estimated cost per success across your configured role chain and trusted cheaper models for the exact task class. Explicitly configured role-chain entries remain authorized candidates; a model outside that chain needs agreement evidence. Explicit pins and active edits keep their existing protection. Failure escalation takes priority over savings.

Cache savings require matching recent prompt-prefix hashes and observed cache counters for the same session, model, and provider configuration. Unknown cache usage uses a conservative cold estimate. Restart discards cache warmth. Cache age starts no later than request dispatch; a slow response cannot renew it. Mixed five-minute/read and one-hour blocks expire conservatively after five minutes. The Core switches away from a price cliff when possible, otherwise uses existing safe compaction. A final guard blocks a request that still exceeds the cliff or model capacity, including provider fallback destinations. Cost and success estimates are planning aids, not billing or quality guarantees.

## Inspect the scorecard

Open **Mermaide: Show Router Scorecard**. This read-only document shows attempts, verified passes, overrides, completed agreement samples, and the 95% Wilson lower bound for each model and task class. Classes combine role, workflow, and expected file count: one file is S, two to five are M, and more than five are L. Unknown counts use M. When `task_difficulty` is on, its accepted answer can supply S, M, or L for auto-routing estimates. Fallback chain order does not represent model capability. Success estimates use `(passes + 1) / (verified + 2)` when verification exists, otherwise a neutral value of 1.

Migration 15 stores metadata-only observations and idempotent feedback in the workspace database. Source prompts, diffs, and reviewer replies are not stored there. Duplicate events and concurrent processes cannot claim a sample twice. Interrupted or failed review claims do not replay after restart and do not count as agreement.

Sampling uses the configured `review` role through the same Egress and budget admission as other calls. Local-only mode and local source models retain local reviewers. Samples require a complete admitted text diff from a single-model turn; excluded, binary, oversized, mixed-model, restored, or changed sources do not establish evidence. The Core binds the diff to its original checkpoint and exact tool-owned output fingerprints. Later edits, changed review bases, or a missing process-local output baseline cannot establish agreement. It reloads current user settings across Cores and checks source, configuration, and applicable budget revisions again after admission and before accepting a judgment. Sampling never accepts changes, grants permissions, completes tasks, or certifies verification. Usage exports label these calls with the `review` role and `routing-review:<turn ID>` run attribution. Missing provider usage stays unknown.

The authenticated `/mermaide/v1/routing` API exposes effective/user settings, source revision, and up to 1,000 scorecard groups. A save requires the inspected revision. The response reports truncation explicitly.

Related: [budgets and architect/editor pairing](budgets-and-pairing.md), [billing and metrics](billing-and-metrics.md), [chat quality](chat-quality.md), and [all documentation](README.md). The [task log](../.kiro/specs/mermaide-ide/tasks.md) records routing delivery and verification.
