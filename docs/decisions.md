# Inspect advisory decisions

Core asks a configured model for advice at specific points in a workflow. The decision service uses the `cheap` model chain, or the default chain when `cheap` is unconfigured. Every point starts **Off**. Saving a setting takes effect the next time an eligible workflow reaches the point.

## Choose a point mode

1. Open **Mermaide: Open Decisions** from the command palette.
2. Read the point's input disclosure, fallback, threshold, and character limit.
3. Choose **Off**, **Shadow**, or **On**. Compaction supports Off and Shadow only.
4. Set a deadline between 1 and 10,000 milliseconds. The default is 1,000 milliseconds.
5. Select **Save**.

Shadow stores a prediction and uses the deterministic fallback. On applies only advice that meets the point's confidence and eligibility rules. Errors, cancellation, timeouts, insufficient confidence, unavailable storage, and an incompatible local-only model chain keep the fallback. A revision conflict preserves your draft. Reload the current setting before saving again.

Core checks existing authority, settings, and ownership before applying an answer. Tool policy sets the minimum restriction, and goal completion requires passing verification. The workspace's local-only setting and the source model's locality can each restrict the decision chain. Every built-in provider attempt passes through the normal spending guard.

```mermaid
flowchart TD
    A["Workflow reaches an eligible point"] --> B{"Point mode"}
    B -->|Off| C["Use the workflow fallback"]
    B -->|Shadow or On| D["Bound and redact the input"]
    D --> E["Check locality and budget, then ask the model"]
    E --> F{"Current, eligible answer above threshold in On mode?"}
    F -->|No| C
    F -->|Yes| G["Recheck source and policy at the action"]
    G -->|Current and allowed| H["Apply advice"]
    G -->|Stale or blocked| I["Record the rejection and use the safe path"]
```

## Decision points

Thresholds and input limits are listed in each point's settings.

| Point | What On mode can change | Fallback |
| --- | --- | --- |
| `task_difficulty` | Use the predicted S, M, or L size in auto routing's estimates. | Estimate size from candidate files and retain normal model selection. |
| `task_role` | Select an available role when auto routing is enabled and the earlier role rules are inconclusive. | Use the explicit selection or file globs, then the default role. |
| `steer_or_queue` | **Auto** can steer the current turn when a plain message updates that turn. | Queue a new turn in the same session. Auto also queues when a submit hook applies to the draft or Core cannot check its applicability. |
| `skill_select` | Recommend one eligible skill or Pearl, or suppress the automatic recommendation. Explicit invocations still apply. | Use description matching. |
| `steering_auto` | Include an approved auto steering file for the current prompt. | Include auto steering when requested. |
| `goal_met` | Complete a goal after current verification passes. | Continue within the goal limits. Off and Shadow keep the original evaluator. |
| `loop_suspect` | Add one advisory warning per turn, including after recovery. | Use deterministic loop detection. |
| `escalation_hint` | Request model escalation at an existing eligible checkpoint. | Use deterministic escalation triggers. |
| `tool_risk` | Require human approval for a caution or risky Autopilot call that policy does not deny. | Keep the policy result. |
| `injection_flag` | Require exact, one-use approval for flagged contextual guidance in a primary turn. | Use rule-based scanning and existing source approvals. |
| `memory_keep` | Filter up to 20 matched memory entries independently. | Keep close matches, including uncertain entries. |
| `correction_detect` | Propose an inactive lesson from an explicit correction when automatic lessons are enabled. | Leave lesson drafting to the user. |
| `compaction_keep` | Record a separate shadow prediction for each of up to 16 recent tool exchanges using redacted inputs and output byte counts. | Use the existing compaction survival rules. |
| `monitor_trigger` | Withhold an eligible action only when the explicit `withhold` question receives yes probability of at least 0.8. | Follow the confirmed monitor condition. |
| `review_triage` | Rank findings and mark possible duplicates in the review list. | Show every finding in its original order. |

The contextual injection check applies to guidance prepared for primary turns. Auxiliary requests such as titles and summaries have their own input and admission paths. Flagged guidance remains untrusted after the exact approval is used. See [skills and agent configuration](skills.md).

Code review triage asks about the first ten findings at most. Core runs up to four triage operations at a time and keeps up to 64 display projections in memory. The review list still exposes every finding and its original severity and evidence. Saved reviews, revisions, individual review reads, and verification receipts use the canonical findings. Restart clears the display hints and retains the decision log. See [independent code reviews](code-reviews.md).

## Inspect a result

The Decisions page lists workspace records, including failed and shadow decisions. **Load older decisions** pages through earlier records. **Decision details** shows the prediction, effective answer, fallback, mode, reason, latency, model, and probability evidence.

Routing advice uses the admitted prompt, injected steering and recent dialogue. The router reads original text from stored messages so it can redact it before taking an excerpt. If the prompt has yet to pass admission, the router uses its ordinary role chain. When advice influences selection, each provider in the chain must still match the live routing configuration when it dispatches.

When a record names a message, its strip appears only on the matching session, turn, and message ordinal. Auto classifies a draft before it has a stored message, so its record appears in Decisions without a message strip. Restoring history cannot transfer feedback to a replacement turn with a reused ordinal. Session switches and Core resets invalidate pending reads.

If a point or its source changes before Core uses accepted advice, Core records the rejection. History shows the fallback alongside the original probabilities. A rejection does not create a feedback label. If Core cannot store that rejection, it blocks the action that depended on the advice.

For memory batches, an uncertain entry keeps its fallback without suppressing confident advice for other entries. Question details show individual fallback reasons when the batch is partially applied.

The log keeps metadata, outcome identifiers, hashes, probabilities, and feedback. Source text, instructions, and dynamic criterion descriptions stay in the request only. The disclosure lists the categories of input sent to the model. For a downgrade across the rejection-receipt migration, see [telemetry schema recovery](storage.md#restore-telemetry-for-a-version-5-core).

## Label a prediction

Expand **Decision details**, then choose **Right** or **Wrong** for a named question. A wrong vote records a verdict without inventing a correct class. If you know the class, select **Correct class (optional)** and choose **Save class label**. Labels never authorize actions.

Feedback belongs to the stored decision, question, session, and message. Stale revisions require a reload. Automatic outcome labels remain distinct from user labels.

Accuracy uses labeled predictions as its denominator. Fallback agreement compares predictions with deterministic fallbacks. Failures have their own count. The confidence histogram counts predicted questions, so an unavailable prediction does not become a zero-confidence answer.

## Understand probability evidence

- **Stated, uncalibrated** means the model supplied the probability distribution.
- **Token log-probabilities** means the provider supplied a complete, aligned distribution over the declared answer codes. Incomplete evidence falls back to the stated distribution.
- **Temperature** means a compatible set of user class labels supported a fitted correction that improved held-out log loss.

Temperature fitting requires at least 200 distinct compatible labels, with the older 80 percent used for fitting and the newer 20 percent held out. Different workspaces, points, schemas, backends, models, backend identities, and probability sources remain separate. The fit uses original probabilities rather than already corrected probabilities. A wrong multiclass vote alone cannot supply a calibration class.

Model-stated distributions are estimates. These checks do not establish live-provider accuracy. Optional Kev and Jev backends remain task 22.3. Training and admissible source export remain tasks 23.1 and 26.1, with separate consent and provenance requirements.

## Local verification limits

Verification uses scripted local backends and loopback provider fixtures. It does not spend provider credit. Linux, Windows, manual screen-reader use, and live-provider quality require separate evidence.
