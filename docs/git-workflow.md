# Use the Git workflow

Task 15.1 adds opt-in spec branches, commits after verified tasks, reviewed push and PR actions, and chained Git hooks. These controls are available through **Mermaide: Git Workflow** and a spec's context menu.

## Enable spec branches and task commits

1. Open a normal repository root with an existing commit. Configure `user.name` and `user.email` in its local Git config. Mermaide does not invent an author or load global Git executable helpers.
2. Finish or save your existing edits and staged changes. Select the local branch named in the spec's `baseBranch` setting. Branch-per-spec automation requires a normal root and does not run inside linked or managed task worktrees; use one branch strategy at a time.
3. Run **Mermaide: Git Workflow**, choose the spec, then **Configure branch-per-spec commits**.
4. Choose **Enable branch-per-spec and verified-task commits**, enter the base branch, and review the complete settings preview. Apply that exact action.
5. Run a spec task normally. Mermaide creates `mermaide/spec/<spec ID>-<root hash>` before the model edits files. Later tasks reuse that branch.

The settings remain in the spec's `spec.json`:

```json
"git": {
  "branchPerSpec": true,
  "commitPerTask": true,
  "baseBranch": "main"
}
```

Branch-per-spec includes verified-task commits. To disable automation, use the same command and choose **Disable automated Git workflow**. Stop active task runs before changing these settings.

After verification and any configured final review pass, the cheap role generates a commit subject. Core appends `Refs: spec/<name> task <id>, Req <IDs>`. Only admitted files reported as touched by that task are staged and committed. A task with no file edits needs no commit or commit-message call.

Pre-existing edits in a touched file, a staged index, changed HEAD, excluded paths, ambiguous branch state, or stale verification stop the commit. Unrelated working files remain untouched. The task stays unchecked when preparation or committing fails. If Git or a hook has already created a commit, Mermaide reports the failure without rewriting history. Inspect that commit, index, and retained changes before retrying.

Task commits are checked against the verified file blobs, modes, parent commit, and changed paths. Evidence records the new commit revision only when the verified source content and approved inputs still match. This is deliberately conservative: mixed manual and agent edits may require manual review and another task run.

## Review a push or pull request

Push and PR creation are separate actions. Neither enabling task commits nor creating a PR authorizes a push.

Use a credential-free HTTPS `origin` URL. Its local `refs/remotes/origin/HEAD` must identify the remote default branch. Mermaide refuses unknown destinations, the default branch, `main`, and `master`. Refresh remote metadata yourself when the hosting configuration changes. SSH publication is not supported by this sandboxed workflow.

Choose **Configure Hosting Credential** in Git Workflow to save or replace the appropriate environment reference through Mermaide's secret controls:

| Operation | Secret entry |
|---|---|
| GitHub CLI or a github.com HTTPS push | `env:GH_TOKEN` |
| GitLab CLI or a gitlab.com HTTPS push | `env:GITLAB_TOKEN` |
| HTTPS push to another host | `env:MERMAIDE_GIT_TOKEN` |

Environment references also resolve from the Core's environment when no keychain value exists. Mermaide's sandbox does not read the hosting CLI's protected credential files or perform a login. Tokens enter only the child environment. Push uses a temporary askpass script containing no token value. CLI output is redacted before it reaches the result.

Choose **Push Current Branch**, **Create GitHub Pull Request**, or **Create GitLab Merge Request**. Read the full preview, then apply it. Plans expire after ten minutes and can be used once. Changed Git state, settings, or receipt evidence require a new preview. A push also waits for a single-use Core permission answer even if a standing shell rule allows it, and sends the approved commit SHA to the named branch without force.

PR creation requires the chosen CLI to be installed. It runs through the current permission policy and uses the network sandbox where available, with explicit head/base arguments and a private body file. The [GitHub command](https://cli.github.com/manual/gh_pr_create) uses `--head` to suppress implicit pushes; the [GitLab command](https://docs.gitlab.com/cli/mr/create/) uses `--push=false`. The body includes task summaries, requirement IDs from the spec task commit trailers, recorded verification commands, and the spec's observed cost receipt. It scans at most 500 commits after the base; a manual commit without those trailers supplies no requirement claim. Missing costs stay unavailable; incomplete totals say “at least.” Recorded task verification does not certify later manual edits.

Completion requires a CLI confirmation in standard output. Git must report the approved push ref, and the hosting CLI must return a pull or merge request URL. If confirmation is missing, check the remote before retrying.

On Windows, publication requires the Bash executable included with Git for Windows. The permission policy and push approval still apply with the OS sandbox off. Publication pushes run with Git hooks disabled on Windows.

## Install and restore chained hooks

Choose **Install Chained Git Hooks** and inspect the scripts and previous hook contents before applying. Mermaide installs `pre-commit` and `post-commit` in the effective local `core.hooksPath`, or `.git/hooks` when none is configured. Use local Git hook configuration inside this repository. External or linked hook directories are refused; global hook overrides are not supported. The installer accepts bounded UTF-8 hook files. Existing hooks are retained as `<name>.mermaide-prev`; POSIX shell hooks keep their original `$0`, including Husky's entry-name lookup.

Each shim calls `mermaide hook-run PreCommit` or `PostCommit`, then the previous executable hook. A blocking PreCommit result prevents the commit and does not run the previous hook. PostCommit feedback cannot undo an existing commit. Automated commits use temporary hook dispatchers that preserve the active hooks and record PostCommit's exit independently, because Git itself ignores that exit status. A failure keeps the task incomplete and reports the retained commit for review. Recursive or concurrent Core Git hook invocations are refused.

The owning Core must already be running. A shim calls a separate, trigger-only private broker bound to that workspace launch. It cannot obtain a bearer token, call Core HTTP, or answer permission cards. For automated commits, the macOS sandbox grants only that hook socket and its required metadata access. Other private brokers remain unreadable; ordinary tools receive no hook-socket grant.

Choose **Restore Previous Git Hooks** to remove unchanged Mermaide shims and restore their saved originals, including modes. A recovery journal is written before installation starts. If installation is interrupted, review a restore plan. Entries are moved into `.mermaide-retained-*` recovery files before removal, so a concurrent replacement stays recoverable. These copies are not deleted automatically. If a shim or retained original was edited afterward, automatic restoration refuses to overwrite it; inspect the journal and `.mermaide-prev` files manually. Do not delete a retained original or overwrite someone else's newer hook to clear an error.

The standalone `mermaide review --install-hook` remains an independent staged-review gate. It refuses existing hooks and custom hooksPath values. The generic Git workflow can preserve that existing gate as its previous pre-commit hook.

## Verification limits

Verification uses disposable repositories, local fake providers, memory-only credentials, and fake hosting CLIs. Live remote pushes, real hosting-account permissions, SSH publication, Linux, Windows, and real OS-keychain use are not established by these local checks. Linux and Windows remain tracked in the platform backlog. A Git server changing its default branch after local metadata was recorded requires refreshed metadata and a new plan.

No project commit, push, PR, merge, dependency change, or real model request is needed to run these implementation checks.
