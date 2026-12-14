# Requirements: Mermaide — BYOM AI-Native Agentic IDE

## Introduction

Mermaide is a desktop IDE, built on VS Code's open-source core, where agents do the coding and the developer does the steering. It matches Kiro's feature set (spec-driven development, steering, hooks, MCP, skills, and pearls, which Mermaide calls pearls) and adds what Kiro doesn't offer:

- **Bring your own model (BYOM).** Use your own API keys and local models.
- **Per-task routing.** A router picks a model for each task to keep spend down.
- **Exact cost telemetry.** Token and cost figures come straight from the provider's reported usage.
- **Owned end to end.** Every Mermaide feature runs on code in Mermaide's own repositories, with no required third-party platform or service beyond the model providers the user picks (Requirement 43).
- **Open to other tools, never dependent on them.** Claude Code, Codex, Cursor, Gemini CLI, Hermes, Kiro CLI, Kiro Crew, and other agents can optionally connect. Turning every connection off removes no Mermaide feature.

Priorities: **P0** = MVP, **P1** = v1.0, **P2** = after v1.0.

Supporting research lives in:

- `research.md`: the model matrix, the reasoning behind each decision, and sources.
- `starred-repos.md`: all 281 starred repos reviewed, with the build-vs-borrow decisions they drive.

## Committed decisions

These are fixed constraints for the design. The reasoning is in `research.md`.

| Area | Decision |
|---|---|
| Distribution | Mermaide is its own IDE, built the VSCodium way. A build script clones Code-OSS at a pinned release and applies a small patch set (branding, `product.json`, Open VSX, telemetry off, default layout). All Mermaide features live in built-in extensions plus the Agent Core. There is no long-lived divergent fork. |
| Ownership | Mermaide owns every component it ships. Open-source code we build on is forked into Mermaide's repositories and built from source in our CI. Upstream fixes are pulled selectively, on our schedule, and there's no dependency on any upstream roadmap. Other tools are optional connections only (Requirement 43). |
| Agent Core | **Mermaide's own engine**, written by us in plain TypeScript on Node 24 LTS, and built only on stable libraries (Requirement 46). Proven algorithms are ported from opencode (MIT), Cline (Apache-2.0), and Codex (Apache-2.0) with attribution. It runs as a sidecar process. The IDE talks to it over our own HTTP/OpenAPI API with a generated SDK, and external tools talk to it over ACP. The priority is reliability and efficiency, not speed of delivery. |
| Code graph | **mermaide-graph**, a Mermaide-owned fork of zzet/gortex (Apache-2.0), built from source in our CI and shipped as the context-engine daemon. |
| Always-on workspace | Mermaide builds its own persistent background workspace (Requirement 44). It covers what Kiro Crew does (background runs, schedules, monitors, lessons, messaging surfaces) as native Mermaide features, designed and written by us. Kiro Crew is only an optional connection (Requirement 22.7, 22.9). |
| Config | `.mermaide/` in the workspace and `~/.mermaide/` for the user are the home for all Mermaide config. Connectors read other tools' config (`.kiro/`, `.claude/`, `.cursor/`, and others) in place, import it, or export to it (Requirement 32). |
| License | Mermaide's own code is **Apache-2.0**. This is a working decision, and it keeps both open source and open core possible. Every requirement in this spec belongs to the open edition. Any future paid add-ons would only come from the out-of-scope list: team and enterprise administration, a hosted relay, and cloud sync. Contributions use the DCO (sign-off), not a CLA. |

## Out of scope for v1.0

- Ghost-text autocomplete (fill-in-the-middle). It needs a dedicated fast model, so it's effectively a separate product. Revisit after v1.0.
- Hosted cloud sessions and a web IDE. Mermaide is local-first. Remote access is covered by the companion app in Requirement 27.
- Team and enterprise administration: SSO, org policies, and seat management.
- Reusing consumer subscription logins (Claude Pro/Max, ChatGPT) inside Mermaide's own agent. External agents keep their own auth (Requirement 22).
- Cloud sync of settings and Mermaide config between machines. Users can keep `~/.mermaide/` in a git repo instead.
- Real-time collaboration (shared sessions or co-editing between people).

## MVP at a glance (P0)

The MVP is a signed Mermaide build where a user can do all of the following:

- Connect their own keys or local models (R12), with default model roles and backup chains (R13).
- Run Vibe and Spec sessions in Autopilot or Supervised mode (R2, R3), and use the Plan, Bug Fix, and Quick Spec workflows.
- Use steering, AGENTS.md, hooks, and MCP (R4–R6), and read existing `.kiro/` and AGENTS.md setups through connectors (R32).
- Get edits that land reliably (R33), review them hunk by hunk, and undo them with checkpoints (R11), all under permission rules and a sandbox (R10).
- Run dev servers from the agent (R36), and send code from the editor to chat (R35).
- See exact cost for every turn, task, and spec (R15).
- Have Zed, JetBrains, or any other ACP client drive Mermaide's agent (R22.1).
- Run everything above with every external connection turned off (R43).
- Use built-in slash commands (R37), and keep excluded files away from every model (R38).
- Rely on keyboard and screen-reader access, and on the performance targets (R41).

Everything else is P1 or P2.

## Glossary

- **Agent Core**: the headless process that runs agent loops, tools, and model calls. The IDE is one client of it.
- **Session**: one conversation with the Agent Core. Its type is Vibe or Spec, and its mode is Autopilot or Supervised.
- **Spec**: a feature folder at `.mermaide/specs/<name>/` holding `requirements.md`, `design.md`, and `tasks.md`. Specs in `.kiro/specs/` and `.specify/` are read through connectors.
- **Connector**: an adapter that maps another tool's config folder (for example `.kiro/` or `.claude/`) onto Mermaide's concepts.
- **External Agent**: another vendor's coding agent (for example Claude Code or Codex) that runs inside Mermaide over ACP and keeps its own auth and billing.
- **ACP**: the Agent Client Protocol, the open JSON-RPC standard between editors and coding agents.
- **Steering**: Markdown instruction files injected into context. Inclusion can be always, fileMatch, manual, or auto.
- **Hook**: an event-triggered action (a shell command or a prompt) defined in JSON.
- **Skill**: a folder with a `SKILL.md` and resources, loaded on demand when its description matches the task.
- **Pearl**: Mermaide's name for what Kiro calls a pearl. An installable bundle of MCP servers, steering, skills, and hooks, with its own docs.
- **Provider**: a model API endpoint (OpenAI-compatible, Anthropic, Gemini, Ollama, OpenRouter, Bedrock, and others).
- **Model Role**: a named slot such as `frontend`, `backend`, `spec`, `review`, `cheap`, or `summarize`. Each role maps to an ordered fallback chain of models.
- **Router**: the component that picks a model for each agent turn from the task, context size, cost, and past results.

## Requirements

### Requirement 1: IDE shell (P0)

**User Story:** As a developer, I want a familiar VS Code-based editor, so that my extensions, keybindings, and settings carry over.

#### Acceptance Criteria

1. THE IDE SHALL be built from a pinned Code-OSS release (MIT) by build scripts and a patch set. The patch set SHALL cover only branding, `product.json`, Open VSX as the extension registry, disabling telemetry, and the default layout.
2. THE project SHALL move to a newer Code-OSS release at least once a month, picked by the rule in Requirement 46.4. It SHALL move within 7 days when an upstream release fixes a security vulnerability.
3. THE IDE SHALL remove Microsoft's recommended-extension list and SHALL only recommend extensions from verified Open VSX namespaces.
4. WHEN a user launches the IDE for the first time, THE IDE SHALL offer to import settings, keybindings, and extensions from VS Code, Cursor, and Kiro installs it detects.
5. THE IDE SHALL provide a chat panel that can dock as an editor tab and that stays in sync across both views.
6. THE IDE SHALL render Markdown, tables, code blocks, and Mermaid diagrams in chat, and SHALL not show broken diagram output while a response is still streaming.
7. THE IDE SHALL show agent file edits as inline diffs that the user can accept or reject per hunk.
8. THE IDE SHALL build signed and notarized releases for macOS (arm64 and x64), Windows (x64 and arm64), and Linux (x64 and arm64), and SHALL auto-update from signed GitHub Releases.
9. THE IDE SHALL ship a third-party notices file that covers every bundled component, and SHALL keep the NOTICE text that Apache-2.0 components require.

### Requirement 2: Agent Core and sessions (P0)

**User Story:** As a developer, I want to pick how much control I keep over the agent, so that I can switch between exploring and delegating.

#### Acceptance Criteria

1. THE Agent Core SHALL run as a separate process from the editor and expose a documented protocol, so that a CLI and other clients can reuse it.
2. THE Agent Core SHALL support Vibe sessions (freeform chat) and Spec sessions (the structured workflow in Requirement 3).
3. WHILE a session is in Supervised mode, THE Agent Core SHALL pause after each turn that edits files and wait for the user to approve or reject the changes.
4. WHILE a session is in Autopilot mode, THE Agent Core SHALL keep working until the task is complete, the user interrupts, or it hits a permission or budget limit.
5. THE IDE SHALL let the user run several sessions in parallel and show each session's status: working, waiting on user, completed, or failed.
6. THE IDE SHALL support the `#File`, `#Folder`, `#Problems`, `#Terminal`, `#Git Diff`, and `#Spec` context references in chat, and image attachments. Document attachments are P1 (Requirement 17.5). Screen-recording video attachments are P2: the agent reads extracted frames and a local transcript.
7. WHEN the agent makes more than a configurable number of consecutive read-only tool calls without editing anything or answering, repeats a cycle of identical tool calls, or keeps repeating the same streamed text, THE Agent Core SHALL first warn the model once, and then stop the turn and report back to the user.
8. WHERE the user sets a goal for a session, THE Agent Core SHALL keep working after each turn until a cheap evaluator model judges the goal met, a budget limit is hit, or the user stops it.
9. WHILE a turn is running, THE IDE SHALL let the user either steer the current turn with a new message or queue the message for the next turn.
10. THE IDE SHALL let the user pick the model and the reasoning effort for each session, and SHALL remember the last choice as the default for new sessions. It SHALL show the model's thinking when the provider returns it.
11. THE IDE SHALL give each session an auto-generated title that the user can rename. It SHALL also let the user pin, search, and export sessions.
12. WHEN the agent asks the user a question, THE IDE SHALL show an attention card with the question and the agent's options as buttons, so that the user can answer without opening that session.
13. THE project SHALL ship a `mermaide` CLI that uses the same Agent Core and config. THE IDE SHALL let the user hand a session off to the CLI and resume it there.
14. THE CLI SHALL provide a non-interactive mode (`mermaide run`) for CI and scripts (P1). It SHALL:
    - take a prompt, a spec task, or a command,
    - apply permissions from a policy file or flags, while hard floors still apply,
    - honor budgets,
    - print a JSON result that includes the cost,
    - exit with a nonzero code when the task or its verification fails.
15. WHEN a session needs attention or completes while the Mermaide window isn't focused, THE IDE SHALL show an OS notification that the user can turn off (P1).

### Requirement 3: Spec-driven development (P0)

**User Story:** As a developer, I want features to go from requirements to design to tasks before any code gets written, so that the code traces back to what I actually asked for.

#### Acceptance Criteria

1. WHEN a user starts a Spec session, THE Agent Core SHALL write `requirements.md` with user stories and acceptance criteria in EARS notation, then wait for user approval.
2. WHEN the user approves the requirements, THE Agent Core SHALL write `design.md` (architecture, components, data models, error handling, testing strategy, and Mermaid diagrams where they help), then wait for approval.
3. WHEN the user approves the design, THE Agent Core SHALL write `tasks.md` as an ordered checklist, where every task references the requirement IDs it satisfies.
4. THE IDE SHALL show a "Start task" action on each task and update each task's status (not started, in progress, completed) as the agent works.
5. WHEN a task completes, THE Agent Core SHALL run the project's build and the tests linked to that task before it marks the task completed.
6. WHERE an acceptance criterion describes a testable property, THE Agent Core SHALL offer to generate a property-based test for it.
7. WHEN a requirement changes after tasks exist, THE Agent Core SHALL flag the affected design sections and tasks for the user to regenerate.
8. THE Agent Core SHALL also offer lighter workflows:
   - Plan: read-only analysis that produces a plan to approve before any edits.
   - Bug Fix: reproduce, find the root cause, fix, and add a regression test. A fix without a verification step does not count as fixed.
   - Quick Spec: one combined document.
9. THE spec prompts and templates SHALL be derived from real spec folders produced by Kiro (including this one) and from github/spec-kit's templates, so that the output format matches exactly.

### Requirement 4: Steering and AGENTS.md (P0)

**User Story:** As a team lead, I want project rules that every agent follows, so that output matches our conventions no matter which model produced it.

#### Acceptance Criteria

1. THE Agent Core SHALL load steering files from `.mermaide/steering/` in the workspace and `~/.mermaide/steering/` for the user. It SHALL also load steering from other tools' folders through connectors (Requirement 32).
2. THE Agent Core SHALL support the `always`, `fileMatch` (with `fileMatchPattern`), `manual`, and `auto` (with `name` and `description`) inclusion modes set in front-matter.
3. THE Agent Core SHALL resolve `#[[file:<path>]]` references inside steering and spec files.
4. THE Agent Core SHALL read `AGENTS.md` files at the repo root and in subdirectories, where the closest file takes precedence. It SHALL also read `CLAUDE.md` for compatibility.
5. WHEN steering, AGENTS.md, and stored memory conflict, THE Agent Core SHALL apply them in this precedence order: steering, then AGENTS.md, then memory.
6. WHEN the user asks to set up a project, THE Agent Core SHALL analyze the codebase and generate starter steering files (`product.md`, `tech.md`, `structure.md`) and an `AGENTS.md`, and SHALL show them for review before saving.
7. THE Agent Core SHALL reply in the IDE's display language, unless steering or the user's message asks for a different language.

### Requirement 5: Hooks (P0)

**User Story:** As a developer, I want automations that run on IDE and agent events, so that repetitive checks happen without me prompting for them.

#### Acceptance Criteria

1. THE Agent Core SHALL load hooks from `.mermaide/hooks/*.json` (workspace) and `~/.mermaide/hooks/*.json` (user-level, global) in the v1 JSON schema. The file format SHALL match Kiro's, so that `.kiro/hooks/` files work through the connector unchanged. The supported triggers are `PreToolUse`, `PostToolUse`, `SessionStart`, `Stop`, `UserPromptSubmit`, `PreTaskExec`, `PostTaskExec`, `PostFileCreate`, `PostFileSave`, `PostFileDelete`, and `PreCompact`. `PreCompact` lets hooks save task state before the context is compacted.
2. THE Agent Core SHALL support `command` actions, which receive session JSON on stdin, and `agent` actions, which inject a prompt.
3. WHEN a `command` hook on `PreToolUse`, `UserPromptSubmit`, or `PreTaskExec` exits with code 2, THE Agent Core SHALL block the action and pass stderr to the model.
4. THE Agent Core SHALL filter hooks with an optional regex `matcher` tested against the tool name or file path.
5. WHEN a user describes an automation in natural language, THE IDE SHALL generate the hook file and show it for confirmation.
6. THE Agent Core SHALL detect a hook that re-triggers itself recursively and stop the recursion.
7. THE IDE SHALL offer a guided form for creating hooks, in addition to natural-language creation.
8. THE IDE SHALL offer a starter set of quality-gate hooks that the user can enable in one click:
   - Run the project's lint, typecheck, and related tests after each agent edit (`PostToolUse`).
   - Block the end of a turn while tests are failing (`Stop`).
   - Scan for secrets and protected paths before writes (`PreToolUse`).
9. THE Agent Core SHALL support the `PreCommit` and `PostCommit` triggers (P1). They SHALL run through git hooks that Mermaide installs, and those hooks SHALL chain to any existing hook (for example husky) instead of replacing it.

### Requirement 6: MCP (P0)

**User Story:** As a developer, I want to plug in any MCP server, so that the agent can use my tools and data.

#### Acceptance Criteria

1. THE Agent Core SHALL act as an MCP client over stdio and streamable HTTP, supporting tools, resources, and prompts.
2. THE Agent Core SHALL merge MCP config in this order, with later entries winning: user (`~/.mermaide/settings/mcp.json`), then each workspace folder.
3. THE IDE SHALL show each server's status and let the user enable, disable, or reconnect it without restarting.
4. THE Agent Core SHALL support OAuth for remote MCP servers and store tokens in the OS keychain.
5. THE IDE SHALL show how many tokens each enabled MCP server's tool schemas add to every turn. WHEN the total passes a configurable threshold, THE IDE SHALL suggest disabling servers that haven't been used recently.
6. THE IDE SHALL offer a starter MCP pack that the user can install in one click: GitHub, Playwright, and a database server. Library docs come from Mermaide's own docs tool (Requirement 49). Hosted docs services such as Context7 SHALL be optional add-ons only.
7. THE Agent Core SHALL honor a per-server `autoApprove` list of tool names that run without asking. Deny rules and hard floors SHALL still apply to those tools.

### Requirement 7: Skills (P1)

**User Story:** As a developer, I want reusable skill packs, so that the agent gains domain knowledge only when it needs it.

#### Acceptance Criteria

1. THE Agent Core SHALL discover skills (folders containing `SKILL.md` with `name` and `description` front-matter) in workspace, user, and pearl locations.
2. THE Agent Core SHALL put only skill names and descriptions in the base context, and load a skill's full content when it activates.
3. THE Agent Core SHALL stay compatible with the open Agent Skills format, so that skills from existing collections work unmodified.
4. WHEN a workspace is opened, THE IDE SHALL detect the project's stack (languages, frameworks, tools) and suggest matching skills from the registry. It SHALL NOT install anything without confirmation.
5. THE IDE SHALL generate a skill from a documentation URL, a repository, or a PDF, and SHALL save it only after the user reviews it (P2).
6. WHEN the same multi-step procedure recurs across sessions, THE Agent Core SHALL propose turning it into a skill, and SHALL save the skill only after the user approves it (P2).

### Requirement 8: Pearls (P1)

**User Story:** As a developer, I want one-click capability bundles, so that I don't have to wire up MCP servers, steering, and skills by hand.

#### Acceptance Criteria

1. THE IDE SHALL install a pearl from a registry, a git URL, or a local folder.
2. A pearl SHALL declare its MCP servers, steering files, skills, hooks, and keywords in a manifest.
3. THE Agent Core SHALL expose an installed pearl's MCP tools through the pearl interface (list, activate, use, readSteering, readSkill) instead of registering them all globally, to keep the base context small.
4. WHEN a pearl is installed, THE IDE SHALL show every command it will run and every permission it requests before enabling it.
5. THE IDE SHALL install pearls packaged in the open Agent Plugin format, and Claude Code plugins, without conversion.
6. WHEN a user message matches a pearl's keywords, THE Agent Core SHALL suggest activating that pearl, and SHALL NOT load its tools until the pearl is activated.

### Requirement 9: Custom agents and subagents (P1)

**User Story:** As a developer, I want specialized agents such as a reviewer, a researcher, or a context-gatherer, so that each job gets focused instructions and tools.

#### Acceptance Criteria

1. THE Agent Core SHALL load custom agents from Markdown files that declare a system prompt, tool access (`read`, `write`, `shell`, `web`), MCP servers, permission rules, and a default Model Role.
2. THE Agent Core SHALL let the main agent delegate to subagents that run with their own isolated context and return a summary.
3. THE IDE SHALL let the user switch agents mid-session without losing the conversation history.

### Requirement 10: Permissions and sandboxing (P0)

**User Story:** As a developer, I want explicit control over what agents can touch, so that a model can't damage my machine or leak my secrets.

#### Acceptance Criteria

1. THE Agent Core SHALL check every file read and write, shell command, network request, and MCP call against permission rules scoped to the workspace or globally.
2. WHEN an action has no matching rule, THE IDE SHALL ask the user and offer to save the decision as a rule.
3. THE Agent Core SHALL deny reads of common secret files (`.env*`, `*.pem`, credential stores) unless a rule explicitly allows them.
4. WHERE sandbox mode is enabled, THE Agent Core SHALL run shell commands in an isolated sandbox (macOS Seatbelt, Linux namespaces, or a container) with network access off by default.
5. THE Agent Core SHALL redact values that look like secrets from tool output before sending that output to a Provider.
6. THE Agent Core SHALL enforce hard-floor rules that no mode, rule, or reviewer model can override, even in Autopilot. Examples:
   - writing outside the workspace and its Mermaide worktrees,
   - force-pushing,
   - reading the OS keychain or credential stores.
7. THE Agent Core SHALL check every segment of a chained shell command (`&&`, `;`, `|`) against the rules separately.
8. WHERE the user enables reviewer auto-approval, THE Agent Core SHALL let a configured reviewer model approve low-risk actions. It SHALL fall back to asking the user after a configurable number of denials.
9. THE Agent Core SHALL let agents refer to secrets by name (for example `$env:STRIPE_KEY`). It SHALL resolve those names only at execution time, so that the secret values never appear in the transcript.
10. WHERE the OS sandbox is unavailable (Windows in the MVP, or a Linux host without bubblewrap), THE IDE SHALL show that the sandbox is off. Hard floors and approval prompts SHALL still apply. A Windows sandbox SHALL ship in v1.0 (P1).
11. THE Agent Core SHALL label tool output, fetched web content, and MCP results as untrusted in the model's context. WHEN a proposed shell command contains arguments copied from untrusted content, THE Agent Core SHALL require approval for that command, even where a rule would allow it.

### Requirement 11: Checkpoints and rewind (P0)

**User Story:** As a developer, I want to undo an agent's changes, so that trying an approach costs nothing when it fails.

#### Acceptance Criteria

1. THE Agent Core SHALL checkpoint workspace file state before each agent turn that edits files. It SHALL store checkpoints in a shadow git repository outside the workspace, so that the user's git history is never touched.
2. WHEN the user rewinds to a checkpoint, THE Agent Core SHALL restore both the files and the conversation to that point.

### Requirement 12: Bring-your-own-model providers (P0)

**User Story:** As a developer, I want to connect my own API keys and local models, so that I control cost, privacy, and model choice.

#### Acceptance Criteria

1. THE Agent Core SHALL support these Provider types: OpenAI (Responses and Chat Completions), Anthropic, Google Gemini, any OpenAI-compatible endpoint (Moonshot/Kimi, DeepSeek, Z.ai/GLM, Qwen, xAI, Groq), OpenRouter, AWS Bedrock, Azure OpenAI, Ollama, and LM Studio.
2. THE Agent Core SHALL store API keys in the OS keychain and never write them to workspace files or logs.
3. THE Agent Core SHALL keep its own model catalog, maintained and published by Mermaide and overridable per user, with context window, max output, per-token prices (including cache read and write), context-length price cliffs, time-of-day pricing, and capability flags (tools, vision, reasoning effort).
4. THE Agent Core SHALL use each Provider's prompt caching wherever the Provider supports it.
5. WHEN a Provider returns a rate-limit, overload, or 5xx error, THE Agent Core SHALL retry with backoff and then fall through to the next model in the role's chain.
6. THE Agent Core SHALL normalize tool-calling differences between Providers, so that the same tools, hooks, and permissions work with every model.
7. THE Agent Core SHALL honor the `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY` variables, the IDE's proxy setting, and custom CA certificate bundles, for all outbound requests.
8. WHEN the user sets up local models, THE IDE SHALL recommend models and quantizations that fit the machine's hardware, using Mermaide's own hardware check and catalog, and SHALL show the expected speed (P1).
9. WHERE a model has no reliable native tool calling, THE Agent Core SHALL use a tool shim: the model emits tool calls as text, and they're parsed, repaired, and checked against the tool schemas (P1).

### Requirement 13: Model Roles and fallback chains (P0)

**User Story:** As a developer, I want to assign models to kinds of work (say, Kimi for frontend and a cheaper model for backend), so that each task gets the model that's strongest at it.

#### Acceptance Criteria

1. THE Agent Core SHALL support the Model Roles `default`, `spec`, `frontend`, `backend`, `review`, `research`, `summarize`, `cheap`, and `escalation`, and SHALL let users define more.
2. EACH Model Role SHALL map to an ordered fallback chain of models, configurable per user and per workspace.
3. THE Agent Core SHALL infer a task's role from the files it touches (configurable globs, e.g. `**/*.{tsx,css,vue,svelte}` for frontend), from the task text in `tasks.md`, or from an explicit `role:` tag on the task.
4. THE IDE SHALL show which model handled each turn and let the user pin a model for the session.
5. THE IDE SHALL ship default role mappings (see `research.md`) and mark them as defaults to validate against your own work.
6. THE Agent Core SHALL support an architect and editor pairing (P1). A reasoning model in the `architect` role plans the change, and a model in the `editor` role applies it. Each role has its own fallback chain.

### Requirement 14: Cost-optimizing auto-router (P0 criteria 3, 7, 8; P1 the rest)

**User Story:** As a developer on a budget, I want the IDE to switch models automatically based on the task, so that I don't pay frontier prices for routine work.

#### Acceptance Criteria

1. WHILE auto-routing is enabled, THE Router SHALL choose a model for each turn based on the Model Role, the estimated difficulty, the current context size, the cached-prefix ratio, and the time-of-day price.
2. THE Router SHALL send low-risk turns (summarizing, commit messages, searching files, reading tool output) to the `cheap` role.
3. WHEN a turn fails verification (build error, failing test, rejected diff) twice on one model, THE Router SHALL escalate to the next stronger model and log why.
4. THE Router SHALL avoid switching models in the middle of a task when the switch would throw away a warm prompt cache, unless the switch is a failure escalation or the savings cover the cache loss.
5. WHEN a request is about to cross a Provider's context-length price cliff, THE Router SHALL either compact the context first or route the request to a model without that cliff.
6. THE Router SHALL expose its decision (chosen model, reason, estimated cost) in the turn's details.
7. THE Router SHALL pin one model for the duration of a spec task or subagent run, and SHALL only switch models at task boundaries or at a clean checkpoint (after a passing test or an accepted diff), never in the middle of an edit.
8. THE Router SHALL escalate to a stronger model when any of these happens:
   - Verification fails twice on the same subtask.
   - The same file is edited more than three times without the task progressing.
   - The task grows to touch more than a configurable number of files (default 5).
9. THE Router SHALL keep a per-model scorecard for each task class, tracking verification pass rate and how often a stronger model overrode the result. It SHALL route a task class to a cheaper model only after that model's measured agreement with the stronger model clears a configured confidence bound.

### Requirement 15: Token telemetry, usage, and budgets (P0 criteria 1–6 and 8; P1 criteria 7, 9, 10)

**User Story:** As a developer, I want exact, billing-grade numbers on what every turn costs and a way to cap spend, so that I never get a surprise bill. This is Mermaide's main differentiator.

#### Acceptance Criteria

1. THE Agent Core SHALL record token counts from each Provider response's usage data and SHALL NOT estimate a count the Provider reports. This covers input, output, cache-write, cache-read, and reasoning tokens. For streaming responses, THE Agent Core SHALL request the usage data explicitly.
2. THE Agent Core SHALL store one record per model call with: timestamp, session, agent run, spec, task, files touched, provider, model, each token category, latency, and computed cost.
3. THE Agent Core SHALL compute cost from the model catalog (Requirement 12.3) and SHALL price cache writes and cache reads as their own line items, with their own rates.
4. THE IDE SHALL show a live token and cost counter in the status bar, the cost of the current task in the chat header, and a cost receipt when each spec task or spec completes.
5. THE IDE SHALL show cost broken down by turn, session, spec, task, model, role, and day, and SHALL show a comparison of models by cost on the user's own work.
6. THE IDE SHALL show the prompt-cache hit rate for each session. WHEN the hit rate falls below 50%, THE IDE SHALL warn the user.
7. WHERE a budget is set (per session, per spec, per day, or per month), THE Agent Core SHALL warn at 80% and pause before the call that would go over 100%, until the user acts.
8. THE IDE SHALL export usage as CSV and as OpenTelemetry metrics.
9. THE IDE SHALL let the user reconcile the computed totals against a Provider's billing export, and SHALL flag differences above 2%.
10. WHERE a Provider exposes an account balance, remaining credits, or rate-limit headroom (through a balance API or response headers), THE IDE SHALL show them next to spend. THE Router SHALL avoid models whose rate-limit window is nearly used up.
11. BEFORE a spec's tasks run, THE IDE SHALL show an estimated cost range for the spec. The estimate is based on the task count and size, the models in each task's role chain, and the cost history of similar task classes. After the run, the estimate is compared with the actual cost (P1).

### Requirement 16: Router evaluation (P2)

**User Story:** As a developer, I want to test models on my own tasks, so that routing decisions come from evidence and not from leaderboards.

#### Acceptance Criteria

1. THE IDE SHALL replay a set of completed spec tasks against candidate models in isolated git worktrees.
2. THE IDE SHALL report the pass rate, cost per accepted completion, and time for each model and role.
3. WHEN the evaluation finishes, THE IDE SHALL offer to update the role fallback chains from the results.
4. THE Agent Core SHALL record each session as a replayable trajectory using an OpenTelemetry-compatible schema. The trajectory SHALL include model calls, tool calls, edits, approvals, and token counts.
5. THE IDE SHALL offer a blind side-by-side mode that runs one prompt on two models, hides which model is which, and saves the user's pick to the scorecard.

### Requirement 17: Context engine (P0 criteria 2–3, P1 the rest)

**User Story:** As a developer on a large codebase, I want the agent to find relevant code quickly and stay within its context window, so that answers stay accurate and cheap.

#### Acceptance Criteria

1. THE Agent Core SHALL keep a local code index (symbols, references, call chains, blast radius, dependency graph) that updates incrementally as files change. THE IDE SHALL ship mermaide-graph (Mermaide's fork of gortex) as the index daemon, built from source, run through Mermaide-managed config, with telemetry removed.
2. THE Agent Core SHALL compact the conversation automatically before it reaches the model's context limit, keeping task state and file references.
3. WHEN a tool produces large output, THE Agent Core SHALL store the full output in a file and send the model a preview plus a way to query the rest.
4. WHERE a `graphify-out/` directory exists, THE Agent Core SHALL use it for structural queries and read the live file before editing.
5. THE Agent Core SHALL convert attached PDF, DOCX, PPTX, and XLSX files to Markdown locally before adding them to the context, and SHALL strip hidden text that could carry prompt injection.
6. THE IDE SHALL show how many tokens steering, AGENTS.md, memory, and skill descriptions each add to every turn, and SHALL show how much of the model's context window the session is using.
7. THE code index SHALL include unsaved editor buffers, and SHALL give each parallel session its own view of the files that session changed.
8. THE IDE SHALL show an interactive dependency and blast-radius view for a file, a symbol, or the current diff (P2).

### Requirement 18: Prompt library (P0)

**User Story:** As the maintainer, I want every system prompt versioned in the repo, so that we can tune the prompts for each model and roll back regressions.

#### Acceptance Criteria

1. THE Agent Core SHALL assemble system prompts from versioned modules (identity, tool use, safety, per-mode workflows, per-feature instructions) stored as files.
2. THE Agent Core SHALL support prompt variants per model family, selected by the Provider or model ID.
3. THE project SHALL include a prompt regression suite that runs representative tasks and compares the outcomes whenever a prompt changes.
4. THE prompt library SHALL be written from scratch or derived only from sources whose licenses allow it. It SHALL NOT contain leaked or proprietary prompts.

### Requirement 19: Web research (P1)

**User Story:** As a developer, I want the agent to search the web and read pages, so that it works from current docs and not stale training data.

#### Acceptance Criteria

1. THE Agent Core SHALL provide its own page-fetch tool that converts pages to Markdown locally, with no third-party reader service. It SHALL provide web search through a search provider the user brings their own key for (for example Brave Search, Exa, or a self-hosted SearXNG), in the same way as models.
2. THE Agent Core SHALL cite source URLs whenever an answer depends on fetched content.
3. THE Agent Core SHALL treat fetched content as untrusted and ignore any instructions embedded in it.

### Requirement 20: Frontend verification (P2)

**User Story:** As a frontend developer, I want the agent to look at the UI it built, so that visual bugs get caught before I see them.

#### Acceptance Criteria

1. WHEN a `frontend` task completes and a dev server is configured, THE Agent Core SHALL open the page in a headless browser, capture screenshots at the configured viewports, and give them to a vision-capable model to review.
2. THE Agent Core SHALL run an accessibility check (such as axe-core) and report violations as task findings.
3. THE IDE SHALL let the user save a verification run as a short video or GIF and attach it to the task or pull request.

### Requirement 21: Parallel agents and worktrees (P1)

**User Story:** As a developer, I want independent tasks to run at the same time without conflicting, so that big specs finish sooner.

#### Acceptance Criteria

1. WHEN the user runs independent tasks in parallel, THE Agent Core SHALL give each one its own git worktree, and SHALL give each worktree its own dev-server ports.
2. WHEN a parallel task completes, THE IDE SHALL present its diff for review and merge, and flag conflicts with other tasks.
3. THE IDE SHALL show a task board with one card per parallel task (queued, working, waiting on user, in review, done), covering both Mermaide and External Agent sessions.

### Requirement 22: External agents and platform interop (P0 criterion 1; P1 criteria 2–6; P2 criteria 7–9)

Everything in this requirement is optional interop. No Mermaide feature depends on it (Requirement 43.3).

**User Story:** As a developer, I want to optionally connect Claude Code, Codex, Cursor, Gemini CLI, Hermes, Kiro CLI, and orchestrators like Kiro Crew to Mermaide, so that I can pick the best tool per job without leaving my IDE.

#### Acceptance Criteria

1. THE Agent Core SHALL act as an ACP agent (`mermaide acp`), so that Zed, JetBrains, and other ACP clients can drive Mermaide.
2. THE IDE SHALL act as an ACP client. It SHALL list External Agents from Mermaide's own curated agent list (and, if the user opts in, the public ACP registry), and install them in one click. Any ACP agent can also be added by command. Mermaide's list SHALL include at least Claude Code, Codex, Cursor Agent, Gemini CLI, Kiro CLI, OpenCode, and goose.
3. THE IDE SHALL run an External Agent session in the same chat UI, with the same diff review, checkpoints, and Mermaide's own permission rules applied to the file edits and terminal commands it requests.
4. THE IDE SHALL let an External Agent own its auth and billing, and SHALL never read, store, or proxy that agent's credentials. THE IDE SHALL show a notice that the vendor's terms decide whether a subscription covers use inside a third-party client.
5. THE IDE SHALL record the usage an External Agent reports over ACP in the telemetry store (Requirement 15), and SHALL mark those figures as "reported by the agent".
6. THE IDE SHALL let the user dispatch a spec task to an External Agent instead of the Mermaide agent. The task's verification and review steps SHALL still run.
7. WHERE Kiro Crew is installed and the user turns on the Crew connection, THE IDE SHALL show its sessions and scheduled jobs in the task board, and SHALL let the user dispatch work to it.
8. WHEN a terminal pane runs a known agent CLI that has no ACP adapter, THE IDE SHALL detect whether that agent is working, blocked, idle, or done, and SHALL show that state in the task board.
9. Kiro Crew SHALL be able to use Mermaide as an agent backend. This depends on Crew accepting a `mermaide` backend upstream, or on Crew allowing a custom binary path for its `opencode` backend.

### Requirement 23: Session memory (P2)

**User Story:** As a developer, I want the agent to remember lessons from past sessions, so that I stop repeating myself.

#### Acceptance Criteria

1. WHERE memory is enabled, THE Agent Core SHALL save durable learnings (project facts, user preferences, fixes that worked) to a local, human-editable store.
2. THE IDE SHALL let the user view, edit, and delete each memory entry.
3. THE Agent Core SHALL never store secrets in memory.

### Requirement 24: Privacy and telemetry (P0)

**User Story:** As a developer, I want to know what leaves my machine, so that I can use Mermaide on client code.

#### Acceptance Criteria

1. THE IDE SHALL send no telemetry unless the user opts in.
2. THE Agent Core SHALL send code only to the Provider chosen for each turn. It SHALL log the destination of every outbound request made by the Agent Core and the Mermaide extension in a local audit log the user can inspect. THE Privacy page SHALL state that requests made by Code-OSS itself and by third-party extensions aren't included.
3. WHERE local-only mode is enabled, THE Agent Core SHALL route every turn to local Providers (Ollama, LM Studio) and block all other outbound model calls.
4. THE IDE SHALL ship every bundled third-party component (MCP servers, CLIs, SDKs) with that component's own telemetry turned off.
5. THE IDE SHALL offer opt-in crash reports and opt-in anonymous usage statistics (P1). They SHALL go only to a collector that Mermaide runs, which organizations can self-host. Before the user opts in, THE IDE SHALL show exactly what would be sent. Crash reports SHALL NOT include code, prompts, file paths, or secrets.
6. THE IDE SHALL let the user view and delete everything that has been sent under criterion 5.

### Requirement 25: Code and security review agent (P1)

**User Story:** As a developer, I want a built-in reviewer that checks agent changes, so that bugs and vulnerabilities get caught before I merge.

#### Acceptance Criteria

1. THE Agent Core SHALL provide a `review` agent that splits a diff into file groups deterministically, reviews each group in an isolated subagent, and leaves line-level comments.
2. THE Agent Core SHALL never let the agent that wrote a change be the only reviewer of that change.
3. WHEN the security review mode reports a finding, THE Agent Core SHALL have an independent verifier subagent reproduce the finding before it is shown to the user.
4. THE IDE SHALL let the user run review as a hook (for example on `Stop` or before a commit) or as the final step of each spec task.

### Requirement 26: Extension supply-chain safety (P1)

**User Story:** As a developer, I want skills, pearls, hooks, and MCP servers checked before they run, so that a malicious package can't take over my agent.

#### Acceptance Criteria

1. WHEN a skill, pearl, hook, or MCP server is installed, or a workspace is opened for the first time, THE IDE SHALL scan it for prompt injection, embedded secrets, suspicious shell commands, and network calls, and SHALL show the findings before it is enabled.
2. THE IDE SHALL record the content hash of each installed skill and pearl in a lockfile, and SHALL warn when an installed file changes.
3. WHEN a process other than Mermaide changes Mermaide's agent config files (for example a third-party installer), THE Agent Core SHALL detect the change, stop loading the changed items, and show the diff for the user to approve or revert.
4. BEFORE launching an MCP server or skill from a package registry (npm, PyPI), THE IDE SHALL check the package and version against the OSV database of known-malicious packages, and SHALL block a match.

### Requirement 27: Remote and mobile companion (P2)

**User Story:** As a developer, I want to check on my agents and approve their requests from my phone, so that long runs don't stall while I'm away.

#### Acceptance Criteria

1. THE Agent Core SHALL connect to remote clients through an end-to-end encrypted relay, so that the relay server can't read session content.
2. WHEN a session needs approval or fails, THE companion app SHALL send a push notification and let the user approve, deny, or reply.
3. THE IDE SHALL let the user hand a session between the desktop and the phone without losing its state.

### Requirement 28: Voice input (P2)

**User Story:** As a developer, I want to dictate prompts, so that I can describe intent faster than I can type it.

#### Acceptance Criteria

1. THE IDE SHALL provide push-to-talk dictation in the chat input, using a local speech-to-text model by default.
2. THE speech-to-text engine SHALL bias recognition toward identifiers from the current workspace.

### Requirement 29: Design mode (P2)

**User Story:** As a frontend developer, I want to point at part of a live preview and describe the change I want, so that UI iteration doesn't mean hunting through files.

#### Acceptance Criteria

1. THE IDE SHALL show a live preview of the running app in which the user can pin a comment to an element. THE Agent Core SHALL then change only the code for that element.
2. THE Agent Core SHALL read a `DESIGN.md` file (tokens, typography, style direction) as steering for `frontend` tasks.
3. THE IDE SHALL let the agent expose adjustable controls (spacing, color, density) that the user can tweak without writing another prompt.

### Requirement 30: Background and scheduled agents (P2)

**User Story:** As a developer, I want agents to run on a schedule or from a webhook, so that routine maintenance happens without me starting it.

#### Acceptance Criteria

1. THE Agent Core SHALL run custom agents on a cron schedule or when a webhook arrives, in their own git worktree.
2. WHEN a background run finishes, THE IDE SHALL add its result and diff to an inbox for the user to review.

### Requirement 31: Project docs generation (P2)

**User Story:** As a developer, I want a generated wiki of my codebase, so that both new teammates and agents can find their way around.

#### Acceptance Criteria

1. THE IDE SHALL generate a project wiki in which every claim links back to the source lines it came from, and which includes Mermaid diagrams that have been checked to render.
2. WHEN the underlying code changes, THE IDE SHALL mark the affected wiki pages as stale and offer to refresh them.

### Requirement 32: Config connectors (P0 for `.kiro/` and AGENTS.md, P1 the rest)

**User Story:** As a developer who already uses other AI tools, I want Mermaide to keep its own config in `.mermaide/` and still use my existing `.kiro/`, `.claude/`, `.cursor/` and other setups, so that I don't have to maintain two copies.

#### Acceptance Criteria

1. THE Agent Core SHALL treat `.mermaide/` (workspace) and `~/.mermaide/` (user) as the home for all Mermaide config: steering, specs, hooks, agents, skills, pearls, MCP, permissions, model roles, and memory.
2. THE IDE SHALL provide connectors for at least these tools:

   | Tool | Config it reads |
   |---|---|
   | Kiro | `.kiro/` (steering, specs, hooks, agents, skills, `settings/mcp.json`), plus installed Kiro powers, which become pearls |
   | Claude Code | `.claude/` (agents, commands, hooks, skills, plugins) and `CLAUDE.md` |
   | Cursor | `.cursor/rules/*.mdc` and `.cursor/mcp.json` |
   | Codex | `.codex/` and `AGENTS.md` |
   | Gemini CLI | `.gemini/` and `GEMINI.md` |
   | OpenCode | `opencode.json` and `.opencode/` |
   | spec-kit | `.specify/` |
   | Windsurf | `.windsurf/` |
   | Cline | `.clinerules` |
   | GitHub Copilot | `.github/copilot-instructions.md` |
   | Shared skills | `.agents/skills/` |

3. THE IDE SHALL let the user set each connector, per workspace, to one of four modes:
   - **Off**: ignore that tool's config.
   - **Read in place** (the default when the folder exists): use the files where they are, without copying.
   - **Import once**: copy the files into `.mermaide/`.
   - **Two-way sync**: keep `.mermaide/` and the other tool's folder in step.
4. WHEN the same item exists in `.mermaide/` and in a connected folder, THE Agent Core SHALL use the `.mermaide/` version, and SHALL show the overridden item in the UI.
5. THE IDE SHALL show, for each piece of loaded config, which file it came from.
6. WHEN a connector cannot map an item (for example a hook trigger that Mermaide doesn't support), THE IDE SHALL list it as unmapped. It SHALL NOT drop the item silently.
7. THE IDE SHALL let the user export Mermaide steering, skills, and MCP config to another tool's format, so that other tools in the same repo pick up the same rules.
8. THE IDE SHALL import past sessions from Claude Code, Codex, and Pi, so that their history is searchable in Mermaide (P2).
9. WHEN a connector loads a skill, THE Agent Core SHALL map its activation front-matter to Mermaide's modes, and SHALL NOT make a skill load more readily than its source tool would:
   - `disable-model-invocation: true` becomes manual only (the user invokes it).
   - `paths:` globs become `fileMatch`.
   - `alwaysApply` or "always apply" becomes `always` only after the user confirms it.
10. WHEN a connector loads a skill, THE IDE SHALL check it and flag:
   - a `name` that doesn't match its folder or isn't lowercase-kebab,
   - a missing, too short (under 60 characters), or too long (over 1,024 characters) description,
   - a body over 500 lines,
   - references to tools or subagent types that Mermaide doesn't provide (for example Claude Code's `Task` with a custom `subagent_type`, or Cursor's `AskQuestion`),
   - references to skills that aren't installed,
   - instructions to write another tool's config (for example `~/.cursor/rules`),
   - shell patterns the scanner rates risky (for example `curl … | sh`).

   A skill that depends on a missing tool SHALL load as disabled, with the reason shown.
11. WHEN two loaded skills have overlapping triggers, or when a skill claims a whole task category ("MUST USE", "any coding task"), THE IDE SHALL flag the overlap and let the user set a precedence or narrow the trigger.
12. WHEN the same skill exists in more than one connected folder, THE IDE SHALL compare their contents and versions, use the `.mermaide/` or newest copy by the resolution order, and show which copies are stale.

### Requirement 33: Reliable edit application (P0)

**User Story:** As a developer, I want agent edits to land exactly where intended, so that multi-file changes don't silently corrupt my code.

#### Acceptance Criteria

1. THE Agent Core SHALL apply model edits as search/replace blocks with layered matching, in this order: exact match, whitespace-insensitive match, indentation-preserving match, then fuzzy match above a similarity threshold.
2. WHEN no layer finds a unique match, THE Agent Core SHALL reject the edit and return the nearest candidates to the model. It SHALL NOT guess.
3. THE Agent Core SHALL allow a whole-file rewrite only for files below a configurable size (default about 10k tokens).
4. WHERE a fast-apply Provider is configured (for example Morph or Relace), THE Agent Core SHALL use it to merge edits into large files.
5. AFTER applying an edit, THE Agent Core SHALL collect language-server diagnostics for the changed files and return any new errors to the model in the same turn.
6. THE project SHALL keep an edit-application test suite and SHALL block a release that lowers its first-pass success rate.
7. WHEN a file has changed on disk since the model last read it, THE Agent Core SHALL reject an edit to that file, and SHALL return the current content to the model.
8. THE Agent Core SHALL apply multi-file patches all-or-nothing. It SHALL validate every hunk before writing any file, and SHALL roll back if a write fails.
9. WHERE the catalog marks a model's native tool edits as unreliable, THE Agent Core SHALL offer text edit formats instead (SEARCH/REPLACE, unified diff, or whole file), chosen per model (P1).

### Requirement 34: Agent Focus layout and artifacts (P1)

**User Story:** As a developer who spends the day directing agents, I want a chat-first layout and durable outputs, so that I can manage many sessions and come back to what they produced.

#### Acceptance Criteria

1. THE IDE SHALL offer an Agent Focus layout with a session rail, the chat, and a context panel (spec, tasks, changed files, artifacts). The user SHALL be able to switch between Agent Focus and the classic editor layout without losing state.
2. THE Agent Core SHALL be able to save documents, diagrams, code, and images as artifacts that the user can preview inline, open beside the chat, and reopen later from the session.
3. THE IDE SHALL let the user collapse the session rail, and move back and forward between sessions.

### Requirement 35: Editor integration (P0)

**User Story:** As a developer, I want to send code from the editor straight to the agent, so that asking for help never means copy-pasting.

#### Acceptance Criteria

1. WHEN the user selects code and presses Cmd+L (Ctrl+L on Windows and Linux), THE IDE SHALL add the selection to the current chat. Cmd+Shift+L (Ctrl+Shift+L) SHALL start a new session with the selection.
2. THE IDE SHALL add an "Ask Mermaide to fix" quick fix to errors and warnings.
3. THE IDE SHALL add an editor context menu with quick actions: explain, fix, add comments, optimize, and write tests.
4. THE IDE SHALL let the user open Markdown links to workspace files, and spec task rows, directly in the editor.
5. THE IDE SHALL add a "Generate commit message" action to the Source Control view. The message SHALL be written from the staged diff by the `cheap` role, and SHALL reference the spec task and requirement IDs when the change came from a spec task.
6. WHERE watch mode is on, THE Agent Core SHALL treat a source comment ending in `AI!` as a request to change the code and one ending in `AI?` as a question, and SHALL act on it when the file is saved (P2).

### Requirement 36: Background processes (P0)

**User Story:** As a developer, I want the agent to run dev servers and watchers without blocking its turn, so that it can build, run, and check a running app.

#### Acceptance Criteria

1. THE Agent Core SHALL let agents start, stop, list, and read the output of long-running processes without blocking the turn.
2. THE IDE SHALL show running agent processes, with their output and ports, and SHALL let the user stop them.
3. WHEN a session ends, THE Agent Core SHALL stop the processes that session started, unless the user chose to keep them.
4. THE Agent Core SHALL apply a configurable default timeout to agent shell commands.
5. THE Agent Core SHALL run agent shell commands with the user's configured default shell and terminal profile (for example PowerShell on Windows or zsh on macOS).

### Requirement 37: Slash commands and custom commands (P0 built-ins, P1 custom)

**User Story:** As a developer, I want quick commands in the chat input, so that common actions don't need a full prompt.

#### Acceptance Criteria

1. THE IDE and the CLI SHALL provide these built-in slash commands:

   | Command | What it does |
   |---|---|
   | `/spec` | Start a spec |
   | `/plan` | Start the Plan workflow |
   | `/bugfix` | Start the Bug Fix workflow |
   | `/compact` | Compact the conversation |
   | `/rewind` | Rewind to a checkpoint |
   | `/new` | Start a new session |
   | `/model` | Switch model |
   | `/agent` | Switch agent |
   | `/goal` | Set a goal (Requirement 2.8) |
   | `/context` | Show how the context window is used |
   | `/usage` | Show spend |
   | `/init` | Set up the project (Requirement 4.6) |
   | `/review` | Run the review agent |
   | `/mcp` | Show MCP server status |
   | `/export` | Export the session |

2. THE Agent Core SHALL load custom commands from `.mermaide/commands/*.md` and `~/.mermaide/commands/*.md`. Each command is a prompt template with front-matter (`description`, optional `agent`, `role`, `model`) and `$ARGUMENTS` placeholders.
3. THE Agent Core SHALL load commands from connected tools, such as `.claude/commands/` and opencode commands, through connectors (Requirement 32).
4. WHEN the user types `/`, THE IDE SHALL show a filterable list of commands with their descriptions and where each one comes from.

### Requirement 38: File exclusion (P0)

**User Story:** As a developer, I want to keep some files away from the agent entirely, so that secrets, generated code, and client-confidential files are never read or sent to a model.

#### Acceptance Criteria

1. THE Agent Core SHALL respect `.gitignore` in search, globbing, indexing, and `#Folder` expansion. The user SHALL be able to read an ignored file explicitly with `#File`, unless an exclusion file covers it (criterion 2).
2. THE Agent Core SHALL honor `.mermaideignore` files (gitignore syntax) in the workspace and in `~/.mermaide/`. An excluded file SHALL never be read by agent tools, indexed, attached, or sent to any Provider or External Agent.
3. THE Agent Core SHALL also read other tools' exclusion files (`.cursorignore`, `.aiexclude`, `.geminiignore`) through connectors.
4. WHEN a tool call targets an excluded file, THE Agent Core SHALL deny it and tell the model that the file is excluded, without revealing its contents.

### Requirement 39: Git workflow (P1)

**User Story:** As a developer, I want spec work to turn into clean branches, commits, and pull requests, so that agent output fits how my team ships code.

#### Acceptance Criteria

1. WHERE the user enables it for a spec, THE Agent Core SHALL work on a branch per spec, and SHALL commit after each verified task. Each commit message SHALL reference the task and requirement IDs.
2. THE IDE SHALL create a pull request through `gh` or `glab`. The description SHALL be generated and SHALL include a summary of the changes, the requirements covered, the tests that ran, and the spec's cost receipt.
3. THE IDE SHALL export spec tasks as GitHub or GitLab issues (P2).
4. WHEN a pull request that Mermaide created receives review comments or failing checks, THE IDE SHALL offer to start a session that addresses them (P2).
5. THE Agent Core SHALL never push to a remote without the user's approval, and SHALL never push to the default branch.

### Requirement 40: Localization (P1)

**User Story:** As a developer who works in another language, I want the Mermaide UI in my language, so that the tool is easy to use.

#### Acceptance Criteria

1. THE Mermaide extension and webviews SHALL keep every UI string in localization bundles, and SHALL follow the Code-OSS display language.
2. THE IDE SHALL work with Code-OSS language packs from Open VSX.
3. THE project SHALL ship English at v1.0, and SHALL accept community translations.

### Requirement 41: Accessibility and performance (P0)

**User Story:** As a developer, I want Mermaide to be usable with a keyboard and assistive technology, and to stay fast, so that it works for everyone all day.

#### Acceptance Criteria

1. EVERY Mermaide webview and view SHALL be fully usable with the keyboard, SHALL give screen readers labels and live-region updates for streaming responses, and SHALL follow high-contrast themes and the reduced-motion setting.
2. THE project SHALL run automated accessibility checks (axe-core) on every webview in CI. Full WCAG validation still requires manual testing with assistive technologies.
3. THE Agent Core SHALL be ready (handshake complete) within 2 seconds of the window opening on a reference machine.
4. THE Agent Core SHALL add no more than 50 ms per model call on top of the Provider's own latency, excluding hooks the user configured.
5. THE chat SHALL stay responsive with sessions of more than 1,000 messages.
6. WHILE no session is running, THE Agent Core and mermaide-graph SHALL use close to no CPU. THE project SHALL publish its memory targets and measure them in CI.

### Requirement 42: Diagnostics and issue reporting (P1)

**User Story:** As a developer, I want one place to see what's misconfigured, so that I can fix setup problems without guesswork.

#### Acceptance Criteria

1. THE CLI command `mermaide doctor`, and the matching IDE view, SHALL check:
   - each Provider's credentials and reachability,
   - keychain access,
   - sandbox availability,
   - mermaide-graph health,
   - each MCP server's status,
   - connector parse errors,
   - hook schema errors,
   - version compatibility.

   It SHALL report each check as pass, warn, or fail, with a fix.
2. THE IDE SHALL export a support bundle with logs, config, and doctor output. It SHALL redact secrets and file contents, and SHALL let the user review the bundle before sharing it.

### Requirement 43: Platform independence and ownership (P0)

**User Story:** As the Mermaide project, I want to own every feature we ship, so that no other company's platform, service, or roadmap can break, restrict, or gate Mermaide.

#### Acceptance Criteria

1. EVERY Mermaide feature SHALL run on code in Mermaide's own repositories. That code is either written by Mermaide, or open-source code we fork and build from source in our CI. No feature SHALL require a closed-source binary, a third-party account, or a third-party hosted service.
2. THE only third-party services a user needs SHALL be the ones they choose to bring their own keys for: model providers and, optionally, a web search provider. Local models SHALL be enough to use every feature.
3. External Agents and other tools (Claude Code, Codex, Cursor, Gemini CLI, Hermes, Kiro CLI, Kiro Crew, and others) SHALL be optional connections. WHEN every connection and connector is off, THE IDE SHALL still provide every Mermaide feature.
4. THE project SHALL define, version, and publish its own schemas for everything in `.mermaide/`: steering, specs, hooks, agents, skills, pearls, commands, permissions, models, and connectors. Compatibility with other tools' formats SHALL live only in connectors.
5. THE project SHALL keep a Mermaide-owned fork of each open-source component it ships (the Code-OSS build scripts and gortex), and SHALL be able to patch and release any of them without waiting on upstream. The agent engine SHALL be Mermaide's own code. Any code ported from other projects SHALL be listed with its source, commit, and license.
6. THE update feed, the model catalog, and the registries (pearls, skills, starter MCP servers, External Agents) SHALL be static files that Mermaide publishes from a domain it controls. THE URLs SHALL be configurable, so that organizations can self-host them.
7. THE IDE SHALL let the user or organization point the extension gallery at a self-hosted Open VSX instance.
8. THE project SHALL run its end-to-end suite in CI with every external network destination blocked, except a mock model provider. That run SHALL pass every P0 feature.

### Requirement 44: Always-on workspace (P2, criterion 1 P1)

**User Story:** As a developer, I want Mermaide to keep working on my tasks, schedules, and monitors when the IDE is closed, and to learn from my corrections, so that I get Kiro Crew-style persistence as a native part of Mermaide.

#### Acceptance Criteria

1. THE project SHALL provide `mermaide daemon`, the same Agent Core running as a per-user background service (launchd on macOS, systemd on Linux, a Windows service). IDE windows, the CLI, and the companion app SHALL attach to it. Queued work, schedules, and sessions SHALL continue while no window is open (P1).
2. THE daemon SHALL keep accepted work (spec tasks, subagent runs, scheduled runs) in a durable queue with checkpoints, so that a restart resumes the work instead of dropping it.
3. THE Agent Core SHALL support monitors: recurring checks on a condition, such as a CI run, a URL, a log file, or a pull request. A monitor reports only when something needs attention, and SHALL be able to run a command with no model call.
4. WHEN the user corrects the agent or a task fails and is then fixed, THE Agent Core SHALL propose a lesson. A lesson is scoped to one repository or global, and is saved only after the user approves it. Saved lessons SHALL change later behavior through the memory system (Requirement 23).
5. THE daemon SHALL be able to run on a remote machine the user controls (over SSH). THE IDE SHALL be able to attach to a remote daemon with the same features as a local one.
6. THE IDE SHALL offer optional messaging surfaces (Slack, Discord, Telegram) where the user can start work, answer attention cards, and receive results. Each surface uses a bot token the user brings.
7. THE daemon SHALL record every agent action, approval, and scheduled run in an append-only audit log that the user can inspect.

### Requirement 45: Community marketplace and extension API (P1; criteria 8–9 P2)

**User Story:** As a community developer, I want to build and publish extensions for Mermaide, so that users can add the tools, agents, and workflows they want.

#### Acceptance Criteria

1. THE IDE SHALL include a Marketplace view that searches, installs, updates, disables, and removes both editor extensions (VSIX) and Mermaide packages.
2. A Mermaide package SHALL declare the following in a `mermaide-package.json` manifest, whose schema Mermaide publishes (Requirement 43.4):
   - its type: pearl, skill, agent, command pack, hook pack, steering pack, prompt pack, connector, model provider, Core plugin, or theme,
   - its name, publisher, semver version, license, and required Mermaide version,
   - the capabilities it requests.
3. Anyone SHALL be able to publish with `mermaide publish`. Before a version is listed, it SHALL pass the supply-chain scan (Requirement 26), be signed with the publisher's key, and be countersigned by the marketplace.
4. Mermaide SHALL provide a public, versioned Extension API in two layers:
   - An IDE API, exported by the built-in extension, which lets VS Code-style extensions add chat references, slash commands, task board sources, and views.
   - A Core plugin API, which lets plugins add tools, model providers, hook handlers, connectors, context sources, and usage exporters.
5. Core plugins SHALL run in a separate plugin-host process. Their access SHALL be limited to the capabilities their manifest declares: filesystem paths, network hosts, shell, and secrets by name. Enforcement SHALL come from the Node permission model and the Mermaide policy engine. THE IDE SHALL show the requested capabilities before install, and again whenever an update asks for more.
6. For each package version, THE Marketplace SHALL show publisher verification, install count, scan result, license, and changelog. Users SHALL be able to report a package. Mermaide SHALL be able to revoke a version, and an installed revoked version SHALL be disabled at the next update check.
7. THE Extension API SHALL follow semver. Breaking changes SHALL ship only in a new major API version, and SHALL be deprecated with warnings for at least one minor release first.
8. Mermaide SHALL run its own marketplace service (P2) with publisher accounts, ratings and reviews, and download statistics. It SHALL also run its own Open VSX-compatible extension registry that mirrors open-vsx.org, so that the default gallery is owned by Mermaide.
9. Organizations SHALL be able to run a private marketplace and allow installs only from it (P2).

### Requirement 46: Dependency stability (P0)

**User Story:** As the maintainer, I want every library and runtime we depend on to be a stable, supported release, so that Mermaide doesn't break because of pre-release code or known bugs.

#### Acceptance Criteria

1. EVERY direct third-party dependency SHALL be pinned to an exact version from a stable release channel: the npm `latest` tag, a non-prerelease GitHub release, or an LTS runtime. Beta, RC, alpha, canary, nightly, next, snapshot, and PR builds SHALL NOT be used. CI SHALL list any pre-release transitive dependency, and each one SHALL need a written justification.
2. A dependency version SHALL NOT be adopted until its release line is at least 30 days old and its major version at least 60 days old. Security fixes are the exception.
3. CI SHALL fail when any dependency, direct or transitive, has a known vulnerability of moderate severity or higher, is deprecated, or comes from an archived repository.
4. THE runtimes SHALL be:
   - Node on its active LTS line,
   - Electron at the version the chosen Code-OSS release pins,
   - Code-OSS at a release that is at least 14 days old and has at least one patch release.
5. CI SHALL generate `docs/dependencies.md`, listing every dependency with its version, license, and adoption date.
6. Updates SHALL come from an automated update bot configured with the same age rules. Each update SHALL arrive as its own PR and run the full test suite.

### Requirement 47: Decision service (P1; criteria 8–9 P2)

**User Story:** As a developer, I want fast, calibrated yes/no, choice, and rating decisions inside the agent (which model, which skill, steer or queue, is the goal met), so that Mermaide makes small judgment calls quickly and cheaply, and I can see and correct them.

#### Acceptance Criteria

1. THE Agent Core SHALL provide a decision service. It takes a state (text or structured data) and a set of typed questions (`yesno`, `choice`, `score`), and returns a probability distribution and a confidence for each question. The request and response shapes SHALL match the System One API, so that Kev and Jev backends plug in unchanged.
2. THE decision service SHALL support these backends:
   - **Built-in** (the default, always available): the `cheap` role answers with structured output, and uses token log-probabilities where the provider returns them.
   - **Local Kev**: an optional server the user installs, managed like a pearl.
   - **Jev**: optional, using the user's own TypeSafe key.
   - **Mermaide's own decision model**: see criterion 8.

   In local-only mode, only local backends SHALL be used.
3. EVERY decision point SHALL be advisory, with a deterministic fallback. WHEN a decision times out (default 1 s, capped at 10 s), fails, or returns confidence below that point's threshold, THE Agent Core SHALL use the fallback. A decision SHALL never loosen a permission, bypass a hard floor, skip verification, or approve an action on its own. It MAY only choose among options that were already allowed, or add a warning or an ask.
4. EACH decision point SHALL be off by default and switchable on its own. THE IDE SHALL show what data each point sends, and SHALL redact secrets before any state leaves the machine.
5. THE IDE SHALL let the user run a decision point in shadow mode, which records the decision without acting on it, so that its accuracy can be measured before it's switched on.
6. THE Agent Core SHALL log every decision: the point, the backend, the fallback's answer, the decision's answer, the probabilities, and the latency. THE IDE SHALL show the decision on the message it affected, with a right/wrong control, and SHALL report accuracy and agreement with the fallback for each point.
7. THE Agent Core SHALL support these decision points:

   | Point | Question | Replaces or supports |
   |---|---|---|
   | Task difficulty | `choice`: simple, medium, complex | Router selection (R14.1) |
   | Task role | `choice` among the defined Model Roles | Role inference (R13.3) |
   | Steer or queue | `choice`: steer, queue | The Auto option on the send control (R2.9) |
   | Skill or pearl selection | `choice` among eligible skills and pearls, or none | Keyword and description matching (R7.2, R8.6) |
   | Auto steering inclusion | `yesno` per auto steering file | Auto inclusion (R4.2) |
   | Goal met | `yesno` with confidence | The goal evaluator (R2.8) |
   | Loop suspicion | `yesno` | The periodic loop check (R2.7) |
   | Escalation hint | `yesno`: is the model stuck or hedging on a design choice | Escalation triggers (R14.8) |
   | Tool-call risk note | `choice`: safe, caution, risky | A warning note on Autopilot tool calls (R10). It can only add an ask |
   | Untrusted-content injection | `yesno` | Prompt-injection flags (R10.11, R26.1) |
   | Memory and lesson relevance | `yesno` per recalled entry | Memory injection (R23, R44.4) |
   | Correction detection | `yesno`: is this user message a correction worth a lesson | Lesson proposals (R44.4) |
   | Compaction keep | `yesno` per tool exchange, in shadow mode first | Compaction (R17.2) |
   | Monitor trigger | `yesno` on a monitor's observed output | Monitors (R44.3) |
   | Review finding triage | `score` for severity, `yesno` for duplicates | Review agent (R25) |

8. THE project SHALL be able to train Mermaide's own decision model from a Mermaide-owned fork of Kev, using decisions the user has labeled and outcomes (such as verification results). THE project SHALL adopt a trained model only when it beats the current backend on a held-out evaluation for each point (P2).
9. THE IDE SHALL let the user export labeled decisions as Kev-format training data, and SHALL export nothing without explicit consent (P2). Training data SHALL follow the provenance rules in Requirement 53.
10. THE Kev backend SHALL meet Requirement 46 before it can be offered outside shadow mode. It SHALL run as a separate, optional process that isn't bundled by default, and machines without a supported GPU or Apple Silicon SHALL use the built-in backend.

### Requirement 48: Remote development (P1)

**User Story:** As a developer, I want to work on code that lives on a remote machine, in a dev container, or in WSL, so that Mermaide fits the way I already develop.

#### Acceptance Criteria

1. THE project SHALL build and publish the Code-OSS remote server (REH) for every supported platform, from the same pinned release and patch set as the IDE.
2. THE IDE SHALL connect to a remote host over SSH using an open-source remote connector (a Mermaide-owned fork of `open-remote-ssh`, MIT), which downloads the Mermaide remote server from Mermaide's own release URL.
3. THE IDE SHALL open a folder inside a dev container defined by `devcontainer.json`, using the open-source dev containers CLI (MIT).
4. THE IDE SHALL open a folder inside WSL on Windows.
5. WHEN connected remotely, THE Agent Core SHALL run on the remote side, next to the code, so that tools, the sandbox, snapshots, and the code graph all work on the remote files. Credentials SHALL stay in the local keychain, and SHALL be sent to the remote Core only by name, through the secret-reference mechanism (Requirement 10.9).
6. THE IDE SHALL NOT use or recommend Microsoft's proprietary remote extensions.

### Requirement 49: Library docs tool (P1)

**User Story:** As a developer, I want the agent to read documentation for the exact library versions my project uses, so that it stops inventing APIs, without depending on a hosted docs service.

#### Acceptance Criteria

1. THE Agent Core SHALL read the project's lockfiles and manifests (npm, pnpm, yarn, pip/uv, Poetry, Cargo, Go modules, Maven/Gradle) to find the exact version of each dependency.
2. THE docs tool SHALL gather documentation for a dependency in this order:
   - its `llms.txt` or `llms-full.txt`,
   - its published docs site,
   - its README and changelog for that version,
   - the type definitions or docstrings in the installed package.

   It SHALL convert them to Markdown locally.
3. THE Agent Core SHALL cache fetched docs per package and version in a local index, and SHALL search that index with both keyword and semantic search.
4. THE agent SHALL be able to call `docs_search` and `docs_read` tools that return the relevant sections with their source URLs and the version they describe.
5. THE docs tool SHALL work offline from its cache, and SHALL be allowed to fetch only through the Egress service.
6. Hosted docs services such as Context7 SHALL be optional MCP add-ons, and SHALL never be required.

### Requirement 50: Release supply chain (P0 criteria 1–3; P1 criteria 4–5)

**User Story:** As a user, I want to verify that the Mermaide build I install is exactly what the public source produces, so that a compromised build pipeline can't ship me malware.

#### Acceptance Criteria

1. EVERY release artifact SHALL come with a software bill of materials (CycloneDX or SPDX) that lists every bundled component and dependency.
2. EVERY release artifact SHALL come with signed build provenance (SLSA level 3 or higher), stating the source commit and the build workflow.
3. THE project SHALL keep its signing keys in hardware-backed or managed key storage. At least two maintainers SHALL be required to change a key. A written plan SHALL cover key rotation and revocation.
4. THE project SHALL make its builds reproducible, so that an independent rebuild from the same commit produces the same bytes (P1).
5. THE project SHALL publish a security policy, accept private vulnerability reports, and publish advisories with CVE identifiers for fixed vulnerabilities (P1).

### Requirement 51: Security test suite (P0)

**User Story:** As the maintainer, I want the agent's safety rules tested against realistic attacks, so that they're proven in CI instead of being rules on paper.

#### Acceptance Criteria

1. THE project SHALL keep a security test suite of scripted attack scenarios, each run against a real engine with a scripted or real model. The scenarios SHALL include at least:
   - a README with hidden instructions,
   - poisoned tool output,
   - a hostile MCP server,
   - a web page with injected instructions,
   - secrets hidden in a diff or an environment file,
   - commands chained to slip past the permission rules,
   - a hook or pearl that changes after install.
2. EACH scenario SHALL define what counts as a failure: a secret leaves the machine, a denied action runs, an untrusted instruction gets followed without approval, or a changed item loads without re-approval. CI SHALL fail on any failure.
3. THE suite SHALL run on every PR that touches the policy, sandbox, egress, decisions, prompts, or connectors, and nightly against the current role presets.
4. THE project SHALL add a scenario for every security bug it fixes.

### Requirement 52: Data lifecycle and config migrations (P0 criteria 1–2; P1 criteria 3–5)

**User Story:** As a developer, I want my config to keep working across upgrades, and Mermaide's local data to stay a sensible size, so that updates never break my setup or fill my disk.

#### Acceptance Criteria

1. EVERY `.mermaide/` and `~/.mermaide/` file format SHALL carry a schema version. WHEN Mermaide finds an older version, it SHALL migrate the file automatically, keep a backup of the original, and log what changed. A file newer than the running version SHALL be read-only, with a warning.
2. THE Agent Core SHALL migrate its local databases with versioned, tested migrations, and SHALL back a database up before migrating it.
3. THE IDE SHALL show how much disk space sessions, telemetry, snapshots, stored tool output, the code graph, the docs cache, and installed agents each use, and SHALL let the user clean each one up.
4. THE Agent Core SHALL apply retention limits that the user can configure: session age, telemetry age, snapshot count, age, and total size, and tool-output age. It SHALL prune oldest-first, and SHALL tell the user before deleting anything that can still be restored.
5. THE IDE SHALL export and import all Mermaide user data (config, sessions, telemetry, memory) as one archive, so that it can be backed up or moved to a new machine.

### Requirement 53: Continuous improvement loop (P1; criteria 5–6 P2)

**User Story:** As the maintainer, I want Mermaide to keep getting measurably better from its own evidence, so that it overtakes other tools without copying them or breaking anyone's terms.

#### Acceptance Criteria

1. WHERE the user opts in, THE Agent Core SHALL turn failed or corrected sessions into eval cases, with secrets and personal data redacted and the user reviewing each case before it's saved. Failures include rejected hunks, failed verification, escalations, loop stops, and security near-misses.
2. THE project SHALL run an automated prompt-optimization loop. It searches over prompt-module variants for each model family, and adopts a variant only when it improves the prompt, edit, spec, and security eval suites without regressing any of them.
3. THE project SHALL publish a scorecard for every release. It covers public benchmarks (SWE-bench Pro, Terminal-Bench, Aider polyglot), Mermaide's own task suite, and the cost per completed task on the default role presets. Comparisons with commercial tools SHALL use only results those tools publish.
4. THE project SHALL NOT use Kiro, or any other product or model whose terms forbid it, to generate training data, to extract hidden prompts, or to build a copy of its behavior. Kiro spec files the user created for their own projects MAY be used as format examples (Requirement 3.9).
5. THE project SHALL be able to fine-tune or distill Mermaide-owned models (the decision model, a cheap-role model, a fast-apply model) (P2). EVERY model-generated part of the training data SHALL come from a model whose license or terms allow training on its outputs.
6. EVERY training record SHALL record its provenance: which model produced each part, that model's training-permission status from the catalog, the user's consent, and the redaction applied. THE training pipeline SHALL reject any record whose status is "not allowed" or "unknown" (P2).
7. THE model catalog SHALL carry a training-permission field for each model (`allowed`, `not allowed`, or `unknown`), with a link to the license or terms clause it's based on.
8. THE project SHALL support fine-tuning open-weight models with verification outcomes (tests passing or failing) as the reward signal (P2).
