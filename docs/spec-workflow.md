# Work from a spec

A spec keeps requirements, design decisions and implementation tasks together. Mermaide reviews document content before running tasks, then records the checks that actually ran. Use the [Spec Map](#inspect-the-spec-map) to trace those relationships without treating a task checkbox as proof of acceptance.

For Mermaide's own development, the active spec is [`.kiro/specs/mermaide-ide/`](../.kiro/specs/mermaide-ide/). Project specs can also use the native `.mermaide/specs/` layout. The [templates](../.spec-workflow/user-templates/README.md) describe document structure and task syntax.

## Choose the workflow

| Workflow | Documents before execution | Use when |
|---|---|---|
| Requirements-first | Requirements → design → tasks | You need to agree on behavior before choosing an implementation |
| Design-first | Design → requirements → tasks | You have an implementation approach that needs explicit obligations |
| Quick | Tasks | The change is small enough to describe directly as tasks |
| Bug Fix | Bug-fix document | You need reproduction, a correction and regression evidence |
| Plan | Plan document | You want to review an execution plan |

These phase orders come from [phases.ts](../core/packages/specs/src/phases.ts). Each workflow uses its applicable approval and execution gates. The diagram follows a task-based workflow. Plan uses **Mermaide: Execute Plan**; Bug Fix uses its reproduction and fix actions.

```mermaid
flowchart TD
    Draft[Draft the current document] --> Review[Review exact content]
    Review --> Decision{Approve?}
    Decision -->|Request changes| Draft
    Decision -->|Yes| More{Another document?}
    More -->|Yes| Draft
    More -->|No| Ready[Approved tasks ready]
    Ready --> Run[Run an eligible leaf task]
    Run --> Checks[Run confirmed project checks]
    Checks --> Pass{Checks and required review pass?}
    Pass -->|No| Receipt[Save failure or blocked receipt]
    Receipt --> Retry[Review the reason and retry within limits]
    Retry --> Run
    Pass -->|Yes, with current inputs| Done[Record completion and evidence]
```

## Review the documents

Open the **Specs** tree and the document source. Use **Mermaide: Approve Spec Document** or **Mermaide: Request Changes to Spec Document** after reviewing it. Approval is bound to a content hash. Changing approved content makes that approval stale; use **Mermaide: Re-approve Changed Spec Document** after reviewing the new version.

For a requirements-first feature, enter `/spec login Add email sign-in` in chat. In **Specs**, open `requirements.md`, review it, then choose **Approve Spec Document**. Choose **Draft design.md** to start the next model turn. Review the design and repeat for `tasks.md`. Approving tasks leaves execution under your control.

Choose **Later** to pause after approval. To resume, find the file marked **to draft** in **Specs** and choose **Draft Next Spec Document**. The Core checks that the approval still applies and the draft is still missing. If the file already exists, review it. If an approved input changed, review that change first.

When the first draft's session is available, continuation includes the original `/spec` request alongside the approved documents. You can specify a task count or an exact criterion-to-test mapping in that request and review it in the resulting draft.

Requirements define observable behavior. Design explains how the implementation satisfies it. Leaf tasks name concrete work, dependencies and criterion references. Keep IDs stable so later edits do not break links or receipts. `_Requirements:` declares intended coverage; it does not certify that those criteria passed.

Before running project commands, review and confirm the detected project configuration. An executable command in a project file is not permission to run it. Configuration review and command permission checks still apply.

## Run and verify a task

Choose **Mermaide: Run Task** for an eligible leaf task, or **Mermaide: Run All Tasks** for the runner to work through eligible tasks. **Mermaide: Stop Task Run** stops the run. **Mermaide: Show Task Receipt** opens its recorded result.

| Gate | What it establishes |
|---|---|
| Approved documents and prerequisites | The task uses reviewed inputs and is ready to run |
| Task execution | A native or supported external agent attempts the work |
| Build | The confirmed project build passes; a failed build prevents a task pass |
| Tests | A confirmed test filter runs linked tests when available; otherwise the full configured test command runs |
| Typecheck and lint | Configured checks run; unavailable checks are not invented |
| Required independent review | When configured, incomplete or failed review blocks completion |
| Current evidence inputs | The source snapshots match from the start of verification through task completion |

If the checked source changes during verification or a post-task hook changes it before completion, the task stays open. The blocked receipt keeps the individual command results and explains the source problem. Run the task again against stable files to obtain a new verification result.

The runner saves attempt results and receipts, including failures and blocked runs. It does not certify success from the agent's final message. External-agent edits also require their supervised review. See [runner.ts](../core/packages/specs/src/runner.ts) and [verifier.ts](../core/packages/specs/src/verifier.ts) for the gates.

When verification fails and a sandboxed check reports a denied loopback listener, the saved receipt highlights it above the check log.

For independent tasks, use [worktrees](worktrees.md) and the [Task Board](task-board.md). Each worker workspace still needs its own reviews. For findings and captured diffs, see [independent code reviews](code-reviews.md).

## Inspect the Spec Map

Run **Mermaide: Open Spec Map** from the palette or a spec, document or task in the Specs tree. Filter by criterion, task or verification state. Graph and List show the same bounded neighborhood and report omitted items. Select a node or link, then open its current source or receipt.

| Map item | What it means |
|---|---|
| Declared task-to-criterion link | Planned coverage |
| Checked task | Task state, not criterion acceptance |
| Current source-bound receipt | Recorded execution and check evidence for captured inputs |
| Explicit criterion check claim | A particular check is attributed to an acceptance criterion |
| Stale or incomplete evidence | The available record cannot establish a current verified claim |

Spec Map uses the recorded independent review result to verify the task when the review passes and the evidence is current. An incomplete review leaves task verification failed even when all project commands pass. Task checks and review results establish criterion acceptance only when evidence explicitly maps a check to that criterion. When Core observes a saved source change, an open Spec Map rechecks the evidence. Changed checked files make earlier passing evidence stale while the original receipt remains in history. Map previews omit historical tool output and file lists because current exclusions cannot certify those old contents. Use a receipt's scope and captured identities when deciding what it proves.

To attribute a test to a criterion, list the criterion under `_Requirements:_` and add a bullet under the same task, such as `` - Verify R1.1 with `npm test -- value.test.ts` ``. Approve the task document as usual. The runner records the mapping when the verifier executes that exact command as its configured test check and the approved inputs match the checked inputs. Execution still uses the confirmed project configuration and normal permission checks.

When drafting tasks, the Tasks agent follows the configured test command to the relevant assertions. It adds a mapping when those assertions cover the full criterion, including concrete assertions the task plans to add to a suite run by that command. Partial or unknown coverage keeps the criterion in `_Requirements:_` without a verification bullet. Before approving the draft, look for the test file and specific assertion beside each proposed mapping. The task labels planned assertions and names the missing cases or unavailable evidence for each unmapped criterion.

An unverified criterion's details show whether it has a test mapping and whether the mapped command ran. A different test can pass the task while the criterion waits for evidence from its mapped test.

Select a criterion to open its requirement beside Spec Map. The details show each mapped check in view, its command, and its evidence state. **Open receipt** shows the recorded check. After a source edit, the same receipt is available with its evidence marked stale in the map.

The Spec Map receipt preview shows the saved diagnostic for a denied loopback listener and labels ordinary check timeouts separately. Each preview stays tied to its selected check when you open another check or the full task receipt.

## Change the repository's product spec

Update [requirements](../.kiro/specs/mermaide-ide/requirements.md), [design](../.kiro/specs/mermaide-ide/design.md) and [tasks](../.kiro/specs/mermaide-ide/tasks.md) together when accepted behavior changes. Preserve obligations and IDs. The [criterion migration map](../.kiro/specs/mermaide-ide/criterion-migration.md) records earlier splits.

```sh
npm run eval:spec -- --strict
npm run check
```

Strict evaluation checks spec structure and references; it does not prove the implementation satisfies every criterion. Follow [Contributing](../CONTRIBUTING.md#change-the-specs-and-docs) for completion evidence and [status](status.md) for the remaining release gates.

Related: [model roles](models.md), [Git workflow](git-workflow.md), and [all documentation](README.md).
