# Terminal chat and session handoff

For non-interactive prompts, verified spec tasks, shared commands, budgets and JSON exit results, see [Run Mermaide in CI](ci.md).

The IDE composer and terminal share the Core's built-in and reviewed custom commands. The terminal requires an interactive TTY and Node 24. The examples below use the bundled Core built by `npm run build:core` from the repository root.

## Start or resume terminal chat

Run `node core/dist/mermaide.mjs chat --workspace /absolute/workspace` to open terminal chat. It attaches to the workspace's running Core, or starts one when none exists. Add `--session <id>` to resume a persisted session.

To attach without starting a Core, run `node core/dist/mermaide.mjs attach --workspace /absolute/workspace --session <id>`. If the Core uses a custom data directory, pass the same `--data-dir <directory>`. For `chat` and `attach`, this flag overrides `MERMAIDE_CORE_DATA_DIR`, which overrides the default `~/.mermaide/data`.

In the IDE, select a chat session and choose **Open in CLI** from the chat header or **Mermaide: Open Session in CLI** from the command palette. The integrated terminal uses the IDE's bundled Node, workspace, data directory, and session ID. Messages and attention answers update the same session in both clients.

Use **Ctrl+D** to disconnect. A CLI that started its own Core closes that Core when it exits. A CLI attached to an existing Core leaves it running. An IDE-owned Core stops when its owning extension host exits. To resume its persisted session afterward, use `chat --session <id>` with the same workspace and data directory.

With an installed [user daemon](daemon.md), terminal chat and the IDE attach to its Core, and disconnecting leaves accepted work running. An explicitly stopped daemon must be started again; clients do not replace it with another Core.

## Use commands and attention prompts

Type `/` to discover commands with descriptions and source labels. Use the arrow keys to select a command and Tab to complete it. In the IDE, Enter accepts a menu selection first. Press Enter again after completion to submit. In the terminal, Enter submits an exact command name or completes a partial name. Escape clears terminal input and closes the IDE menu. The IDE menu also supports composition input.

The built-ins are `/spec`, `/plan`, `/bugfix`, `/compact`, `/rewind`, `/new`, `/model`, `/agent`, `/goal`, `/context`, `/usage`, `/init`, `/review`, `/mcp`, and `/export`. Workflow commands with missing arguments print their usage. For example, `/spec project-search Add repository search` starts a requirements-first workflow. `/review` queues independent read-only review workers and returns a review ID. It leaves the source session's pending change decisions intact. Open **Mermaide: Code Reviews** for findings and captured diff comments; see [independent code reviews](code-reviews.md) for model separation, security evidence, optional task checks and pre-commit use.

Reviewed [custom commands](custom-commands.md) appear in the terminal's shared catalog with their descriptions and source labels. The catalog refreshes after configuration changes; invocation uses the same templates, defaults, and review gates as the IDE.

Use `/goal <objective>` to continue through normal agent turns until the cheap evaluator and verification agree, a limit is reached, or you stop it. Use `/goal status` to inspect the goal and `/goal stop` to stop it. Goals are limited to 30 turns, pause on repeated gaps, and retain normal permission and budget controls. Restarting the Core does not resume goal automation.

Use `/compact` when the session is idle. It uses the configured summarize role and the same protected-state validation as automatic compaction. A refusal preserves the original conversation. See the [compaction comparison](../evals/compaction/README.md) for validation and limits.

When an attention card appears, enter an option number or ID. Text answers are accepted only when the card allows them. No permission option is selected automatically.

Use Page Up and Page Down to scroll, **Ctrl+R** to display the session diff, and Escape to clear the input. **Ctrl+C** requests cancellation of an active turn. If no turn is active, it disconnects. On an attached Core, disconnecting during manual compaction or goal evaluation leaves that operation running. To stop a goal between turns, use `/goal stop`.

## Resolve attachment failures

Use the same workspace and data directory as the owning Core. Safe ancestor aliases such as macOS `/var` are canonicalized after checking the private data root. Attachment refuses incompatible protocol versions, invalid credentials, changed launch identities, and unsafe local endpoint or storage permissions. A stale run file cannot supply a credential by itself.

On POSIX systems, attachment exchanges the credential through a private local socket. Windows uses a native local named pipe that verifies owner, DACL, peer process user and logon identity, and the advertised Core PID. The run file stores only its hash. Core traffic goes directly to loopback without environment proxies. The new CLI launch uses an anonymous pipe for the startup credential. Credentials are absent from CLI arguments, terminal history, and webview messages. These controls do not isolate processes running as the same OS user.

Windows attachment requires the verified native privacy binding and private local storage. Windows Git hook installation and execution through the hook broker remain disabled; automatic task commits refuse active repository hooks before staging and recheck during approval. Windows SCM hosting, SSH transport, sandbox support, manual screen-reader use, and live-provider quality remain separate verification work. Use [Doctor](doctor.md) for diagnostics and support bundles.

## Build and submit packages

Use `mermaide pack` to sign explicitly selected files and `mermaide publish` to preview a registry proposal. Submission requires the reviewed archive digest and opens a pending PR. The [package guide](packages.md) covers key handling, confirmation, signature trust and recovery limits.

## Durable work

Use `mermaide jobs list|pause|resume` or `mermaide jobs cancel <id>` on an existing Core. Pause persists across restart and drains active spec work to a verified task boundary. Commands accept the same `--workspace`, `--data-dir` and `--json` options. See [durable jobs](jobs.md) for lease recovery, cancellation and uncertain-effect limits.

## Connect through SSH

Terminal chat accepts `--ssh`, `--remote-core`, `--remote-data-dir` and `--ssh-config`. The workspace remains an absolute remote path. See [remote daemons](remote-daemons.md) for setup, credential boundaries and reconnect behavior.
