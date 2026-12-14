# Independent code reviews

Open **Mermaide: Code Reviews** to review session changes, staged changes, a local branch diff, or a locally available PR ref. `/review` queues a review of the active session and returns its review ID. Reviews use the existing `review` model role, permissions, exclusions, local-only settings and budget admission. They can consume credits.

Configure the `review` chain in Models and Providers before starting. Known author models are excluded. If any contributing authorship is unknown, including external-agent edits or staged/branch changes, review requires two distinct model IDs. Missing independent capacity produces an error, never a clean result. A fresh `security-verifier` session checks each security candidate; it prefers another eligible review model. Model quality and independence beyond configured model identities remain a judgment for the user.

## Source and results

Session reviews compare the original checkpoints with current files. Accepting a hunk in Changes does not remove it from that review. Select a turn through the API when a whole session is too large. Branch reviews resolve local refs to immutable commits. PR review reads `refs/pull/<number>/head` locally and does not fetch it.

Groups use stable directory/file ordering and at most 1,500 changed lines. Graph impact is explicitly unavailable while the licensed graph integration is blocked. Reviews admit at most 200 text files, 64 groups and 2 MiB of captured source. Binary files, linked or excluded sources, opaque diffs, unsupported modes and missing data make coverage incomplete. The restricted Git reader also refuses linked worktrees with a `.git` file and Git configurations it cannot admit. Checkpoint-based session review remains available in managed worktrees.

The summary separates confirmed findings from unconfirmed security candidates, shows group progress and reviewer identities, and offers Stop for active runs. Model output is untrusted text. Security confirmation requires an independent structured trace with distinct source and sink locations checked against admitted source. This implementation does not execute model-authored tests, exploit code or proof-of-concept requests. For staged, branch and PR reviews, supporting evidence outside the captured changed files remains unconfirmed rather than mixing in current working-tree bytes. Checked anchors support review evidence; they do not prove that every claimed vulnerability is exploitable.

**Open native comment** opens captured, read-only before/after documents in the diff editor, with an anchored VS Code comment. Unconfirmed security candidates cannot create native comments. Source or review-setting changes invalidate results; disk changes clear open comments. History contains the latest ten saved results and does not recapture source. Individual review reads, native comment opening and task certification check freshness; history refreshes do not certify currentness. Neither review nor its comments accept changes, grant permissions or commit files.

Runs and redacted captured source live in the workspace database. Unfinished runs become interrupted after a Core restart; paid work is not replayed automatically. Review history is bounded to 5,000 runs and 64 MiB, including growing result metadata. Space is reserved for failure and restart receipts. Removing a review's owning session removes its stored runs.

With `review_triage` on, the review list can reorder findings and flag possible duplicates. Every finding remains visible with its original severity and evidence. Saved findings, individual review reads, and task certification use the canonical review. Core keeps display hints in memory until restart. See [Decisions](decisions.md).

## Optional automatic reviews

Both settings start off:

- **Review after Stop** queues an advisory review after an ordinary source turn ends. Review workers do not recursively trigger reviews or configured command hooks.
- **Review as final spec task check** runs after the project's normal verifier. Incomplete coverage, unavailable or stale evidence, and confirmed P0–P2 findings block task completion. P3 findings remain advisory. Currentness is checked again after post-task hooks before the receipt and checkbox are saved.

Choose the automatic review focus and save the settings explicitly. When final task review is enabled, a task session does not also queue a duplicate Stop review.

## CLI and pre-commit review

The CLI privately attaches to the workspace's existing Core. Start the IDE or terminal chat first. It does not start a Core implicitly for a pre-commit check.

```sh
mermaide review --staged --workspace /path/to/project
mermaide review --base main --head HEAD --security
mermaide review --pr 42 --base main --json
```

Use `--session <id>` for checkpoint changes, `--timeout <seconds>` for a 1–7,200 second wait, and `--data-dir <dir>` when the owning Core uses a custom data directory. A completed, current review without blocking findings exits zero. Incomplete review or blocking findings exit nonzero. Cancellation uses the operation identity even if the start response is lost, with separate bounded cleanup transport. A server deadline bounds work if the CLI disappears. If cancellation cannot be confirmed, the CLI reports that explicitly and exits nonzero.

Preview the optional hook before installing it:

```sh
mermaide review --install-hook --workspace /path/to/project
mermaide review --install-hook --workspace /path/to/project --approve <displayed-hash>
```

The preview contains the exact executable, CLI entry, workspace and data-directory paths. Installation stages and syncs complete bytes in a process pinned to the admitted hook directory, then publishes without replacing a destination. It requires the displayed hash and refuses an existing `pre-commit` hook, linked Git metadata or a custom `core.hooksPath`. It does not change Git configuration or perform a commit. Use the separate [Git workflow](git-workflow.md) for reviewed integration with existing Husky/custom hooks. Private CLI attachment is not available on Windows yet.

## Verification limits

Local checks use authored fake providers and memory credentials. `npm run smoke:providers` and `npm run test:os-keychain` are not run because they require live credentials or the real OS credential store. `npm run check:linux` and `npm run check:windows` are not run for this macOS verification; those platforms remain unverified. Live provider quality, actual exploit reproduction and manual assistive-technology use also require separate evidence. Review output remains advice; a passing review is not a release or security certification.
