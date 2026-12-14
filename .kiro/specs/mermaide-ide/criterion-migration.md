# Criterion split map, 2026-11-02

This map splits 122 compound acceptance criteria into independently referenced obligations. All 316 original IDs remain; 162 appended IDs bring the specification to 478 criteria. An original ID now identifies its first obligation. Its other obligations retain the original priority under the IDs below. Unsplit criteria retain their wording apart from expanded cross-references.

Task `_Requirements` lists expand each original reference to its complete set below, including completed tasks. This preserves planned coverage; it does not claim fresh acceptance evidence. The design expands explicit criterion references in the same way. Historical task status notes and test fixtures retain their original references and can be interpreted using this map.

No requirement was removed to satisfy the one-behavior rule. Keep this map when adding later criteria so that old audits and references remain interpretable. Do not reuse an ID for an unrelated obligation.

| Original criterion | Current criteria | Original subject |
|---|---|---|
| R1.1 | R1.1, R1.10 | be built from a pinned Code-OSS release (MIT) by build scripts and a patch set |
| R1.2 | R1.2, R1.11 | move to a newer Code-OSS release at least once a month, picked by the rule in Requirement 46.4 |
| R1.3 | R1.3, R1.12 | remove Microsoft's recommended-extension list and SHALL only recommend extensions from verified Open VSX… |
| R1.6 | R1.6, R1.13 | render Markdown, tables, code blocks, and Mermaid diagrams in chat, and SHALL not show broken diagram… |
| R1.8 | R1.8, R1.14 | build signed and notarized releases for macOS (arm64 and x64), Windows (x64 and arm64), and Linux (x64 and… |
| R1.9 | R1.9, R1.15 | ship a third-party notices file that covers every bundled component, and SHALL keep the NOTICE text that… |
| R2.10 | R2.10, R2.16, R2.17 | let the user pick the model and the reasoning effort for each session, and SHALL remember the last choice… |
| R2.11 | R2.11, R2.18 | give each session an auto-generated title that the user can rename |
| R2.13 | R2.13, R2.19 | ship a `mermaide` CLI that uses the same Agent Core and config |
| R2.14 | R2.14, R2.20, R2.21, R2.22, R2.23, R2.24 | provide a non-interactive mode (`mermaide run`) for CI and scripts (P1) |
| R4.1 | R4.1, R4.8 | load steering files from `.mermaide/steering/` in the workspace and `~/.mermaide/steering/` for the user |
| R4.4 | R4.4, R4.9 | read `AGENTS.md` files at the repo root and in subdirectories, where the closest file takes precedence |
| R4.6 | R4.6, R4.10 | analyze the codebase and generate starter steering files (`product.md`, `tech.md`, `structure.md`) and an… |
| R5.1 | R5.1, R5.10 | load hooks from `.mermaide/hooks/*.json` (workspace) and `~/.mermaide/hooks/*.json` (user-level, global)… |
| R5.9 | R5.9, R5.11, R5.12 | support the `PreCommit` and `PostCommit` triggers (P1) |
| R6.5 | R6.5, R6.8 | show how many tokens each enabled MCP server's tool schemas add to every turn |
| R6.6 | R6.6, R6.9 | offer a starter MCP pack that the user can install in one click: GitHub, Playwright, and a database server |
| R6.7 | R6.7, R6.10 | honor a per-server `autoApprove` list of tool names that run without asking |
| R7.4 | R7.4, R7.7 | detect the project's stack (languages, frameworks, tools) and suggest matching skills from the registry |
| R7.5 | R7.5, R7.8 | generate a skill from a documentation URL, a repository, or a PDF, and SHALL save it only after the user… |
| R7.6 | R7.6, R7.9 | propose turning it into a skill, and SHALL save the skill only after the user approves it (P2) |
| R8.6 | R8.6, R8.7 | suggest activating that pearl, and SHALL NOT load its tools until the pearl is activated |
| R10.8 | R10.8, R10.12 | let a configured reviewer model approve low-risk actions |
| R10.9 | R10.9, R10.13 | let agents refer to secrets by name (for example `$env:STRIPE_KEY`) |
| R10.10 | R10.10, R10.14, R10.15 | show that the sandbox is off |
| R10.11 | R10.11, R10.16 | label tool output, fetched web content, and MCP results as untrusted in the model's context |
| R11.1 | R11.1, R11.3 | checkpoint workspace file state before each agent turn that edits files |
| R12.8 | R12.8, R12.10 | recommend models and quantizations that fit the machine's hardware, using Mermaide's own hardware check… |
| R13.1 | R13.1, R13.7 | support the Model Roles `default`, `spec`, `frontend`, `backend`, `review`, `research`, `summarize`,… |
| R14.7 | R14.7, R14.10 | pin one model for the duration of a spec task or subagent run, and SHALL only switch models at task… |
| R14.9 | R14.9, R14.11 | keep a per-model scorecard for each task class, tracking verification pass rate and how often a stronger… |
| R15.1 | R15.1, R15.12, R15.13 | record token counts from each Provider response's usage data and SHALL NOT estimate a count the Provider… |
| R15.3 | R15.3, R15.14 | compute cost from the model catalog (Requirement 12.3) and SHALL price cache writes and cache reads as… |
| R15.5 | R15.5, R15.15 | show cost broken down by turn, session, spec, task, model, role, and day, and SHALL show a comparison of… |
| R15.6 | R15.6, R15.16 | show the prompt-cache hit rate for each session |
| R15.9 | R15.9, R15.17 | let the user reconcile the computed totals against a Provider's billing export, and SHALL flag differences… |
| R15.10 | R15.10, R15.18 | show them next to spend |
| R16.4 | R16.4, R16.6 | record each session as a replayable trajectory using an OpenTelemetry-compatible schema |
| R17.1 | R17.1, R17.9 | keep a local code index (symbols, references, call chains, blast radius, dependency graph) that updates… |
| R17.5 | R17.5, R17.10 | convert attached PDF, DOCX, PPTX, and XLSX files to Markdown locally before adding them to the context,… |
| R17.6 | R17.6, R17.11 | show how many tokens steering, AGENTS.md, memory, and skill descriptions each add to every turn, and SHALL… |
| R17.7 | R17.7, R17.12 | include unsaved editor buffers, and SHALL give each parallel session its own view of the files that… |
| R18.4 | R18.4, R18.5 | be written from scratch or derived only from sources whose licenses allow it |
| R19.1 | R19.1, R19.4 | provide its own page-fetch tool that converts pages to Markdown locally, with no third-party reader service |
| R21.1 | R21.1, R21.4 | give each one its own git worktree, and SHALL give each worktree its own dev-server ports |
| R22.2 | R22.2, R22.10, R22.11, R22.12, R22.13 | act as an ACP client |
| R22.4 | R22.4, R22.14, R22.15 | let an External Agent own its auth and billing, and SHALL never read, store, or proxy that agent's credentials |
| R22.5 | R22.5, R22.16 | record the usage an External Agent reports over ACP in the telemetry store (Requirement 15), and SHALL… |
| R22.6 | R22.6, R22.17 | let the user dispatch a spec task to an External Agent instead of the Mermaide agent |
| R22.7 | R22.7, R22.18 | show its sessions and scheduled jobs in the task board, and SHALL let the user dispatch work to it |
| R22.8 | R22.8, R22.19 | detect whether that agent is working, blocked, idle, or done, and SHALL show that state in the task board |
| R24.2 | R24.2, R24.7, R24.8 | send code only to the Provider chosen for each turn |
| R24.5 | R24.5, R24.9, R24.10, R24.11 | offer opt-in crash reports and opt-in anonymous usage statistics (P1) |
| R26.1 | R26.1, R26.5 | scan it for prompt injection, embedded secrets, suspicious shell commands, and network calls, and SHALL… |
| R26.2 | R26.2, R26.6 | record the content hash of each installed skill and pearl in a lockfile, and SHALL warn when an installed… |
| R26.4 | R26.4, R26.7 | check the package and version against the OSV database of known-malicious packages, and SHALL block a match |
| R29.1 | R29.1, R29.4 | show a live preview of the running app in which the user can pin a comment to an element |
| R32.4 | R32.4, R32.13 | use the `.mermaide/` version, and SHALL show the overridden item in the UI |
| R32.6 | R32.6, R32.14 | list it as unmapped |
| R32.9 | R32.9, R32.15 | map its activation front-matter to Mermaide's modes, and SHALL NOT make a skill load more readily than its… |
| R32.10 | R32.10, R32.16 | check it and flag: - a `name` that doesn't match its folder or isn't lowercase-kebab, - a missing, too… |
| R33.2 | R33.2, R33.10 | reject the edit and return the nearest candidates to the model |
| R33.6 | R33.6, R33.11 | keep an edit-application test suite and SHALL block a release that lowers its first-pass success rate |
| R33.7 | R33.7, R33.12 | reject an edit to that file, and SHALL return the current content to the model |
| R33.8 | R33.8, R33.13, R33.14 | apply multi-file patches all-or-nothing |
| R34.1 | R34.1, R34.4 | offer an Agent Focus layout with a session rail, the chat, and a context panel (spec, tasks, changed… |
| R35.1 | R35.1, R35.7 | add the selection to the current chat |
| R35.5 | R35.5, R35.8, R35.9 | add a "Generate commit message" action to the Source Control view |
| R35.6 | R35.6, R35.10 | treat a source comment ending in `AI!` as a request to change the code and one ending in `AI?` as a… |
| R36.2 | R36.2, R36.6 | show running agent processes, with their output and ports, and SHALL let the user stop them |
| R38.1 | R38.1, R38.5 | respect `.gitignore` in search, globbing, indexing, and `#Folder` expansion |
| R38.2 | R38.2, R38.6 | honor `.mermaideignore` files (gitignore syntax) in the workspace and in `~/.mermaide/` |
| R39.1 | R39.1, R39.6, R39.7 | work on a branch per spec, and SHALL commit after each verified task |
| R39.2 | R39.2, R39.8, R39.9 | create a pull request through `gh` or `glab` |
| R39.5 | R39.5, R39.10 | never push to a remote without the user's approval, and SHALL never push to the default branch |
| R40.1 | R40.1, R40.4 | keep every UI string in localization bundles, and SHALL follow the Code-OSS display language |
| R40.3 | R40.3, R40.5 | ship English at v1.0, and SHALL accept community translations |
| R41.1 | R41.1, R41.7, R41.8 | make every Mermaide webview and view fully usable with the keyboard, SHALL give screen readers labels and… |
| R41.6 | R41.6, R41.9 | use close to no CPU |
| R42.1 | R42.1, R42.3 | check: - each Provider's credentials and reachability, - keychain access, - sandbox availability, -… |
| R42.2 | R42.2, R42.4, R42.5 | export a support bundle with logs, config, and doctor output |
| R43.1 | R43.1, R43.9 | run every Mermaide feature on code in Mermaide's own repositories |
| R43.2 | R43.2, R43.10 | be the ones they choose to bring their own keys for: model providers and, optionally, a web search provider |
| R43.3 | R43.3, R43.11 | offer External Agents and other tools (Claude Code, Codex, Cursor, Gemini CLI, Hermes, Kiro CLI, Kiro… |
| R43.4 | R43.4, R43.12 | define, version, and publish its own schemas for everything in `.mermaide/`: steering, specs, hooks,… |
| R43.5 | R43.5, R43.13, R43.14, R43.15 | keep a Mermaide-owned fork of each open-source component it ships (the Code-OSS build scripts and gortex),… |
| R43.6 | R43.6, R43.16 | be static files that Mermaide publishes from a domain it controls |
| R43.8 | R43.8, R43.17 | run its end-to-end suite in CI with every external network destination blocked, except a mock model provider |
| R44.1 | R44.1, R44.8, R44.9 | provide `mermaide daemon`, the same Agent Core running as a per-user background service (launchd on macOS,… |
| R44.3 | R44.3, R44.10 | support monitors: recurring checks on a condition, such as a CI run, a URL, a log file, or a pull request |
| R44.4 | R44.4, R44.11 | propose a lesson |
| R44.5 | R44.5, R44.12 | be able to run on a remote machine the user controls (over SSH) |
| R45.3 | R45.3, R45.10 | let anyone publish with `mermaide publish` |
| R45.5 | R45.5, R45.11, R45.12, R45.13 | run Core plugins in a separate plugin-host process |
| R45.6 | R45.6, R45.14, R45.15, R45.16 | show, for each package version, publisher verification, install count, scan result, license, and changelog |
| R45.7 | R45.7, R45.17, R45.18 | follow semver |
| R45.8 | R45.8, R45.19 | run its own marketplace service (P2) with publisher accounts, ratings and reviews, and download statistics |
| R46.1 | R46.1, R46.7, R46.8, R46.9 | pin every direct third-party dependency to an exact version from a stable release channel: the npm… |
| R46.6 | R46.6, R46.10 | receive updates from an automated update bot configured with the same age rules |
| R47.1 | R47.1, R47.11 | provide a decision service |
| R47.2 | R47.2, R47.12 | support these backends: - **Built-in** (the default, always available): the `cheap` role answers with… |
| R47.3 | R47.3, R47.13, R47.14 | treat every decision point as advisory, with a deterministic fallback |
| R47.4 | R47.4, R47.15, R47.16 | keep every decision point off by default and switchable on its own |
| R47.6 | R47.6, R47.17, R47.18 | log every decision: the point, the backend, the fallback's answer, the decision's answer, the… |
| R47.8 | R47.8, R47.19 | be able to train Mermaide's own decision model from a Mermaide-owned fork of Kev, using decisions the user… |
| R47.9 | R47.9, R47.20, R47.21 | let the user export labeled decisions as Kev-format training data, and SHALL export nothing without… |
| R47.10 | R47.10, R47.22, R47.23 | meet Requirement 46 before it can be offered outside shadow mode |
| R48.5 | R48.5, R48.7, R48.8 | run on the remote side, next to the code, so that tools, the sandbox, snapshots, and the code graph all… |
| R49.2 | R49.2, R49.7 | gather documentation for a dependency in this order: - its `llms.txt` or `llms-full.txt`, - its published… |
| R49.3 | R49.3, R49.8 | cache fetched docs per package and version in a local index, and SHALL search that index with both keyword… |
| R49.5 | R49.5, R49.9 | work offline from its cache, and SHALL be allowed to fetch only through the Egress service |
| R49.6 | R49.6, R49.10 | support hosted docs services such as Context7 as optional MCP add-ons, and SHALL operate without those… |
| R50.3 | R50.3, R50.6, R50.7 | keep its signing keys in hardware-backed or managed key storage |
| R51.1 | R51.1, R51.5 | keep a security test suite of scripted attack scenarios, each run against a real engine with a scripted or… |
| R51.2 | R51.2, R51.6 | define for each scenario what counts as a failure: a secret leaves the machine, a denied action runs, an… |
| R52.1 | R52.1, R52.6, R52.7 | identify every `.mermaide/` and `~/.mermaide/` file format with a schema version |
| R52.2 | R52.2, R52.8 | migrate its local databases with versioned, tested migrations, and SHALL back a database up before… |
| R52.3 | R52.3, R52.9 | show how much disk space sessions, telemetry, snapshots, stored tool output, the code graph, the docs… |
| R52.4 | R52.4, R52.10, R52.11 | apply retention limits that the user can configure: session age, telemetry age, snapshot count, age, and… |
| R53.3 | R53.3, R53.9 | publish a scorecard for every release |
| R53.5 | R53.5, R53.10 | be able to fine-tune or distill Mermaide-owned models (the decision model, a cheap-role model, a… |
| R53.6 | R53.6, R53.11 | record each training record's provenance: which model produced each part, that model's training-permission… |

The normative text is in [requirements.md](requirements.md), with implementation responsibilities in [design.md](design.md) and delivery/evidence in [tasks.md](tasks.md).
