# Run Mermaide in CI

Use `mermaide run` to execute a prompt, an approved leaf spec task, or a shared command without a terminal. It starts and owns a Core for the workspace, prints one result, and shuts that Core down. Close the IDE's Core first. A running owner is refused rather than reconfigured.

## Prepare a runner

Use Node 24 and a Core built for the runner's platform. From this repository, the executable is `node core/dist/mermaide.mjs` after `npm run build:core`. Native build prerequisites are in [third-party notices](third-party-notices.md#prepare-and-build-native-inputs). Current verification targets macOS. Linux and Windows remain unverified in the platform backlog; Windows private attachment currently refuses execution.

Configure your model catalog and provider credentials using the existing [model configuration](models.md). Keep credentials in the keychain or the provider's named environment reference. Do not put credential values in the policy, prompt, shell arguments, workflow file, or result artifact.

Review the workspace and its agent configuration through the IDE before running code on a persistent CI checkout. To execute a spec task, confirm `.mermaide/project.json` and bring the spec to its executing phase. Use the same workspace and data directory for that review and the CI command. The CLI does not approve cloned configuration, new instructions, authentication notices, or verifier commands on your behalf. Changed configuration can require another review.

Create a version 1 permissions file for this invocation. For example, to permit source edits and an exact verification command:

```yaml
version: 1
rules:
  - kind: write
    pattern: src/**
    decision: allow
  - kind: shell
    prefix: [npm, test]
    decision: allow
```

The file adds a frozen permission layer to existing policies. Other layers' denies, excluded files, hard floors, sandbox restrictions, and configuration trust still apply. Automatic permission review is disabled for this invocation. An unresolved question, permission, hook, or review stops execution instead of choosing an answer.

## Execute one input

Run a prompt:

```sh
node core/dist/mermaide.mjs run \
  --workspace /absolute/project \
  --prompt 'Check the implementation against its requirements' \
  --policy /absolute/ci-permissions.yaml --budget 0.25 --json
```

Run an approved leaf task through the existing verifier:

```sh
node core/dist/mermaide.mjs run \
  --workspace /absolute/project \
  --task search:2.1 --root .mermaide/specs \
  --policy /absolute/ci-permissions.yaml --budget 0.50 --json
```

Run a shared command:

```sh
node core/dist/mermaide.mjs run \
  --workspace /absolute/project --command '/context' \
  --policy /absolute/ci-permissions.yaml --budget 0 --json
```

Supply exactly one input. `--command` takes a shared command name and its arguments, not a shell command. Reviewed custom commands use the same Core dispatcher. `/goal` and `/review` stop with code 2 before dispatch because they start background work whose shared-command response does not identify a terminal operation. Use their dedicated clients. A task input names one leaf task, not a task group or Run all. Source approval and verification failures remain authoritative.

Use `--data-dir` to select the existing Core data directory. It overrides `MERMAIDE_CORE_DATA_DIR`, then `~/.mermaide/data`. `--model provider/model` overrides the selected model. External ACP agents are unavailable in this mode because their vendor-owned billing cannot be reserved against the invocation budget. Use the external-agent client with its own billing controls. `--root` accepts `.mermaide/specs` or `.kiro/specs`; omitting it uses the normal spec resolver. `--timeout` accepts 1–86400 seconds and defaults to 600. SIGINT, SIGTERM, or timeout closes the owned Core and returns an error. Workspace edits and history remain available for inspection.

## Read the result

With `--json`, stdout contains one JSON object. Without it, stdout contains the command or assistant output and stderr contains the outcome and cost. Generic errors omit raw provider and policy diagnostics. Core redaction applies to stored model output.

A prompt result has this shape:

```json
{"version":1,"outcome":"success","exitCode":0,"sessionId":"ses_00000000000000000000000001","turnId":"trn_00000000000000000000000001","output":"Done","cost":{"usd":0.000084,"complete":true}}
```

Task results additionally identify `task` and `verification`. They use only receipts bound to this invocation's operation key. Old successful receipts cannot satisfy a new run. Prompt completion and command output do not certify project verification; use `--task` when CI needs a verifier receipt.

| Exit code | Meaning |
| --- | --- |
| 0 | The requested operation completed; a spec task also passed verification. |
| 1 | A spec task or its verification failed. |
| 2 | Policy, budget, a safety stop, or a required interactive answer stopped execution. |
| 3 | Arguments, configuration, transport, runtime, cancellation, shutdown, or cost lookup failed. |

`cost.usd` is the provable recorded subtotal across this Core invocation, including auxiliary roles and task-created sessions. `complete: false` marks unsettled or missing charges. `usd: null` means the subtotal is unavailable. Do not treat an incomplete subtotal as a final bill. Unknown pricing or usage prevents later budget admissions. Existing shared limits apply alongside `--budget`; a run cannot raise or bypass either limit. Provider-reported costs can exceed an estimate, so the cap is a dispatch control rather than a provider billing guarantee.

Each invocation keeps a separate private ledger under `<data-dir>/ci-runs/<run-id>/telemetry.db`. It does not consume shared configurable-limit slots. Shared limits and workspace usage remain in the normal telemetry database. On clean completion, the authenticated `/mermaide/v1/run/finish` endpoint seals new admissions, stops background producers, waits for existing leases to settle, and returns cost plus persisted denial evidence. An explicitly denied tool action makes the result a policy stop even if the assistant later finishes normally. The invocation limit is disabled when Core closes; call records and unknown charges remain. A hard-killed run can leave a private ledger requiring inspection, but it cannot impose its cap on later invocations. Automated retention and portable backup of these additional private ledgers are not part of this task. Keep an offline copy of `ci-runs` if you need these admission records; the normal workspace history and usage retain the main result and priced calls.

## Add a manual GitHub Actions job

Use a dedicated macOS runner with the reviewed checkout, built CLI, native modules, catalog, and approved data directory already prepared. Set repository variables `MERMAIDE_WORKSPACE`, `MERMAIDE_CORE_ENTRY`, `MERMAIDE_DATA_DIR`, and `MERMAIDE_CI_POLICY` to absolute paths on that runner. Restrict who can dispatch jobs on it. The example does not fetch code, approve changes, publish Git changes, or enable any workflow in this repository.

```yaml
name: Mermaide manual check
on:
  workflow_dispatch:
    inputs:
      prompt:
        description: Request for the reviewed workspace
        required: true
        default: Summarize the implementation and remaining manual checks
permissions:
  contents: read
jobs:
  run:
    runs-on: [self-hosted, macOS, ARM64]
    timeout-minutes: 15
    steps:
      - name: Run the prepared checkout
        working-directory: ${{ vars.MERMAIDE_WORKSPACE }}
        env:
          REQUEST: ${{ inputs.prompt }}
          CORE_ENTRY: ${{ vars.MERMAIDE_CORE_ENTRY }}
          WORKSPACE: ${{ vars.MERMAIDE_WORKSPACE }}
          DATA_DIR: ${{ vars.MERMAIDE_DATA_DIR }}
          POLICY: ${{ vars.MERMAIDE_CI_POLICY }}
        shell: bash
        run: |
          node "$CORE_ENTRY" run --workspace "$WORKSPACE" --data-dir "$DATA_DIR" \
            --prompt "$REQUEST" --policy "$POLICY" --budget 0.25 \
            --timeout 600 --json > "$RUNNER_TEMP/mermaide-result.json"
```

This manual trigger and job structure follow [GitHub's workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax). If the selected provider needs an environment key, use a named [GitHub Actions secret](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets) in the step environment. Do not enable shell tracing or print its value. Review the result before uploading or publishing it, because it contains project output.

This example requires an observed remote run before claiming GitHub Actions conformance. Local checks use fake providers and memory keychains.

## Recovery ownership

An invocation-owned Core does not recover unrelated queued workspace work. Its temporary policy and budget are not replaced by a later ordinary Core: unfinished invocation turns and spec jobs stop safely after owner loss. Start a new `mermaide run` explicitly. Normal workspace durability is described in [durable jobs](jobs.md).
