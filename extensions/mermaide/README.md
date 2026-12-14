# Mermaide built-in extension

Ships inside Mermaide. The extension starts or attaches to the Core that owns the workspace, then relays its events to the views. A Core it launches uses a fresh token and supervised restart with backoff. Attaching to an existing Core preserves its sessions and ownership. The status bar shows Core health and opens its logs.

The extension owns editor interactions and webview route grants; Core owns agent execution, permissions and persistence. See [architecture and data flow](../../docs/architecture.md), [Core packages](../../core/README.md), and [all documentation](../../docs/README.md).

| Surface | Responsibility |
|---|---|
| Native editor and commands | Source navigation, diff review, terminals, setup and trusted host actions |
| Feature webviews | Chat, settings, usage, specs, board and other focused panels |
| Host bridge | Validate requests, attach/start Core, relay events and enforce route grants |
| Agent Core | Run agents and tools, apply policy, verify tasks and retain evidence |

- `src/bridge/`: the VS Code–free parts (supervisor, event stream, webview relay), tested in `test/`.
- `src/chat/`: the one chat store (zustand) fed by Core events, and `ChatSync`, which mirrors it into every chat view in 16 ms batches.
- `src/changes/`: change review (R1.7). `ChangesModel` follows the chat's session and keeps its checkpointed turns and hunks current from Core events; `ui.ts` adds the Changes tree view, `mermaide-snapshot:` documents (the diff's left side), CodeLens to accept or reject each hunk, gutter marks, and the commands (Accept/Reject Change at Cursor are Cmd/Ctrl+Alt+Y and Cmd/Ctrl+Alt+N).
- `src/webviews/`: the webview panels and the chat surfaces (a view in the secondary sidebar, and the same chat docked as an editor tab).
- `webview/`: the React apps, built with Vite (`chat/`, `usage/`, `settings/`, `connectors/`, `hooks/`, `privacy/`, `skills/`, `spec-map/`, and shared components). UI strings go through `@vscode/l10n`; `npm run l10n:export` writes `l10n/bundle.l10n.json`.
- `src/extension.ts`: status bar, commands, and settings.

Open **Mermaide: Open Spec Map** from the command palette or a spec, document, or task in the Specs tree. Filter by criterion, task, or verification state. **Graph** and **List** show the same bounded neighborhood, including omitted-item counts. Select a node or link with Enter or Space, then open its source or receipt. Source navigation checks the current snapshot, exclusions, workspace boundary, and editor content before selecting the lines.

Declared links describe intended coverage. A checked task or an old receipt without captured input identities stays unverified. Current task evidence includes commands, platform, time, and approved-input and source hashes. Criterion acceptance requires an explicit check claim. Ordinary task checks do not create those claims. Source changes conservatively make prior evidence stale across the spec. Map receipt previews omit historical output and file lists because their contents cannot be checked against current exclusions.

The chat header’s context gauge shows the approximate last assembled request, model window, output reserve, and compaction threshold. Expand it for prompt-layer and individual-section counts. The window stays unknown when the catalog lacks a budget. The Core compacts with the `summarize` role while keeping task state, prohibitions, approvals, file distinctions, and output IDs outside model-written narrative.

Open **Mermaide: Open Skills and Agent Config** to inspect sources, activation, shadows, stack suggestions, and findings. **Mermaide: Review Agent Config** opens pending workspace and external-edit reviews. Install, update, activation, export, and offline restore all require a reviewed plan. See the [Skills guide](../../docs/skills.md) for invocation syntax, first-workspace review, and supported source limits.

Open **Mermaide: Open Pearls** to review original capability bundles in the shared panel. Folder, pinned public GitHub, and bundled-registry sources use the same exact-plan gate. Install does not start MCP servers. A session explicitly activates a reviewed bundle through `pearls`, receives its schemas in that result, and calls a returned tool through `use`. See [Pearls](../../docs/pearls.md) for source limits, foreign-format support, permission namespaces, disable/restore, and unverified platforms.

Select code and press Cmd/Ctrl+L to add its file range to the current chat. Cmd/Ctrl+Shift+L starts a new chat with that selection. The editor's Mermaide submenu offers Explain, Fix, Add comments, Optimize, and Write tests. Errors and warnings offer **Ask Mermaide to fix** through Quick Fix.

Workspace Markdown links and spec task rows open in the native editor after path and exclusion checks. The Source Control **Generate Commit Message** action uses the configured `cheap` role and the admitted staged diff. It adds available spec-task and requirement references, fills the input, and preserves text you type while generation is pending. Review the message before committing. Repositories with external Git metadata or alternate object stores are refused, including linked worktrees whose metadata is outside the open workspace.

The **Processes** view shows agent commands, their PID, elapsed time, OS-reported listening ports, and redacted output. Use its actions to stop a process, open output, or keep it when ending its session. **End Session** stops non-kept processes and aborts active turns while retaining chat history. Completing an ordinary turn keeps background processes running. Core shutdown stops all processes, and keep does not bypass the timeout.

`mermaide.shell.defaultTimeoutSec` defaults to 120 seconds, with a 600-second call cap. Shell and background calls use the configured terminal shell and profile. `mermaide.agent.maxRewriteTokens` defaults to 10,000 estimated tokens for whole-file rewrites.

The composer discovers all 15 shared built-ins when you type `/`. Use **Open in CLI** to continue the selected session in the integrated terminal. See the [terminal guide](../../docs/cli.md) for commands, attention prompts, and Core ownership.

Use **Prepare Task Worktree**, **Open Task Worktree**, and **Open Task Terminal** for independent changes. Native review and merge commands show the exact task diff before an explicitly confirmed local merge or squash. See [task worktrees](../../docs/worktrees.md) for ports, queue capacity, safe cleanup, and recovery. **Open Task Board** shows the five-column board, explicit worker operations, advisory inactivity alerts and execution-bound Stop. Queue approved independent tasks, then open and review each worker workspace before it runs. See [using the board](../../docs/task-board.md).

Tests: `npm run test:core` runs the unit and store-sync tests (against a real Core). `npm run test:webviews` builds the webviews and runs each one in headless Chromium under its real CSP, in every default theme, with axe-core and the chat's streaming, live-region, keyboard, and long-session checks (`test/a11y/webviews.mjs`; `test/a11y/capture-themes.mjs` refreshes the theme colors from a built app).

Build from the repository root: `npm run build:extension`. `extensions/mermaide/build.mjs` uses esbuild for the extension host and Vite for the webviews; the IDE build also runs it. To run against a source checkout, set `mermaide.core.path` to `core/packages/cli/src/main.ts`.

Agent Focus reuses the editor chat with a collapsible session rail and source-bound context. Use **Mermaide: Toggle Agent Focus** in the palette or title bar. Session artifacts support safe document, Mermaid, code and PNG previews, including read-only open-beside. See [the Focus guide](../../docs/agent-focus.md).


## Billing and metrics

Open **Mermaide: Open Usage**, then **Billing, balances and metrics** for provider CSV mapping, preview/confirmation, contributing-call receipts, reported account balances and rate-limit headroom. Optional workspace OTLP metrics stay off until the collector destination is reviewed and saved. **Store Billing Credential…** uses native password entry; secret values stay outside the webview. See [billing and metrics](../../docs/billing-and-metrics.md) for scope, currencies, freshness, consent, export limits and unknown-cost behavior.

## Independent code reviews

Open **Mermaide: Code Reviews** for source selection, group progress, separate unconfirmed findings, opt-in automatic reviews and Stop. Confirmed findings open a captured read-only diff with native VS Code comments. The panel has narrow review routes; source reads and comment creation stay in the host. See [code reviews](../../docs/code-reviews.md).
