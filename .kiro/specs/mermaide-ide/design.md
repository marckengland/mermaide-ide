# Design: Mermaide — BYOM AI-Native Agentic IDE

Criterion references include the separated obligations from the [2026-11-02 split map](criterion-migration.md). Existing criterion IDs retain their first obligation; appended IDs carry the remaining obligations. Requirement-level references cover all criteria in that requirement.

## Overview

This design covers all 53 requirements in `requirements.md`:

- **P0 (MVP) and P1** are designed down to components, interfaces, data formats, and error behavior.
- **P2** gets interfaces and the key decisions, so that the MVP doesn't box it in.

The committed decisions it builds on:

- **IDE:** Mermaide is its own IDE, built from Code-OSS using VSCodium's approach (build scripts plus a patch set).
- **Agent Core:** Mermaide's own engine, written by us in plain TypeScript on Node 24 LTS and run as a sidecar process. Proven algorithms are ported from opencode (MIT), Cline (Apache-2.0), and Codex (Apache-2.0), with attribution.
- **Code graph:** gortex.
- **Config:** `.mermaide/`, with connectors to other tools' config folders.

The reasons and tradeoffs are in [decisions.md](decisions.md).

**Ownership rule (R43).** Every component Mermaide ships lives in Mermaide's repositories and is built from source in our CI:

- `core/`, the agent engine, is written by Mermaide.
- `build/` (derived from VSCodium's scripts) and `graph/` (a gortex fork) are Mermaide-owned forks.
- Upstream fixes are reviewed selectively. Code-OSS updates still follow R1.2, R1.11: at least monthly, and within 7 days for security fixes.
- Mermaide defines and publishes its own `.mermaide/` schemas.
- The catalog, the registries, and the update feed are static files published from a domain Mermaide controls, and can be self-hosted.

Other tools (Claude Code, Codex, Cursor, Gemini CLI, Hermes, Kiro CLI, Kiro Crew) connect only through optional adapters: ACP, connectors, and the Crew bridge. CI proves that turning them all off leaves every feature working.

**One architectural rule runs through everything.** Every agent capability lives in the Agent Core, and the IDE is a client of it. That's why the same features work in the IDE, in the `mermaide` CLI, and for Kiro Crew, Zed, or JetBrains driving Mermaide over ACP. It's also why an External Agent's edits pass through the same permissions, snapshots, and telemetry as Mermaide's own.

**No Mermaide-run backend service is needed for P0 or P1.** Models are called with the user's keys, updates come from GitHub Releases, and the pearl and skill indexes are static JSON in a GitHub repo. The first hosted component is the optional, self-hostable relay for the phone companion (P2, R27).

### Document status and implementation contracts

This document describes the target architecture. A component or route listed here is not necessarily implemented. Use [tasks.md](tasks.md) for delivery evidence, [requirements.md](requirements.md) for acceptance criteria, and the source for the current runtime contract.

The following choices are already reflected in the implementation:

| Concern | Contract | Source |
|---|---|---|
| API client | The server, OpenAPI output, and typed client share route definitions. There is no separate generated SDK package | `core/packages/protocol/src/routes.ts`, `client.ts` |
| Core ownership | One Core holds the workspace lock. A second Core cannot claim the same workspace; client attachment is described in tasks 1.8 and 6.7 | `core/packages/cli/src/runfile.ts`, task 1.6 |
| Webview messages | The extension host owns the Core token. Webviews use the shared protocol through the host | `core/packages/protocol/src/webview.ts`, task 1.8 |
| Verification | Local macOS checks establish development completion. CI scheduling, other platforms, and release publication need separate evidence | `.kiro/steering/verification.md`, tasks 8.1–8.8 and 27 |

The [completed-task review](../../../docs/task-review.md) records the original gaps and their repairs, including redirect policy, exclusion enforcement, turn-specific rejection, verification, and migration safety. The review reopened ten tasks. All nine findings now have local repair evidence in that review. Planned features below remain subject to their own tasks and gates.

Changes to these contracts need matching requirement and task updates. Future module names in the repository layout are planned locations, not claims that those packages exist.

### Repair gate before recommendation work

The [current implementation order](tasks.md#current-implementation-order-2026-11-02) puts all nine review findings before the Spec Map, then compaction, then skill updates. The table below states the repair contracts; the [completed-task review](../../../docs/task-review.md) retains reproductions and required regression evidence. These repair contracts address gaps in existing obligations. The review records their subsequent completion evidence.

| Finding | Required contract | Existing owner |
|---|---|---|
| FT1 | Egress checks current policy and audits every redirect hop; bound the chain and preserve redirect method/body semantics | 2.2 |
| FT2 | Apply file exclusions before collecting aggregate diff or diagnostic attachments | 3.2, 4.8 |
| FT3 | Reject only the reviewed turn's changes, or refuse an unsafe rejection; preserve later agent and manual edits | 3.5 |
| FT4 | Missing/skipped required checks leave the task unverified and unchecked | 5.5 |
| FT5 | Refresh approved input hashes before each task and before accepting its result; stale input stops Run All | 5.5 |
| FT6 | Every sync write, deletion, and conflict resolution uses the newer-format write guard | 4.10 |
| FT7 | Production usage records carry real task/spec identity; task headers and receipts use attributed totals | 2.6, 2.7 |
| FT8 | Unreported billable cache categories remain unknown; cost completeness distinguishes them from documented non-applicable categories | 2.5, 2.6 |
| FT9 | Protect the full regression artifact set, including indirect tests; refuse incomplete pin sets | 5.6 |

### Historical upstream research (2026-09-26)

These observations describe the research date, not current versions or guarantees. Check the pinned manifests and the relevant upstream contract before implementing an integration.

| Fact | Where it's used |
|---|---|
| opencode's HTTP API (OpenAPI 3.1 plus SSE, with session, prompt, abort, fork, revert, diff, and permission-reply routes) is a proven shape for a server-first agent | The reference for our own Core API |
| opencode's snapshots are a shadow git repo (`--git-dir` under the data path, `--work-tree` set to the project) | The design we reimplement for R11 |
| opencode's edit tool runs a chain of replacers (exact, line-trimmed, block-anchor, whitespace, indentation, escape, context-aware…) and rejects ambiguous matches | Ported with attribution for R33 |
| opencode depends on Effect 4 beta and Drizzle 1.0 RC. It stores API keys in `auth.json` and has cloud features built in | Why we don't fork it (R46, R24, R12.2) |
| The ACP v1 method list is fixed. The agent side has `initialize`, `authenticate`, and `session/new`, `load`, `prompt`, `cancel`, `set_mode`, `set_config_option`, `list`, `resume`, `close`. The client side has `session/request_permission`, `session/update`, `fs/read_text_file`, `fs/write_text_file`, `terminal/*`, and `elicitation/*` | R22 |
| gortex serves a Unix-socket daemon, an HTTP `/v1/*` API, and MCP Streamable HTTP at `/mcp`. It has overlay tools (`overlay_register`, `overlay_push`, `overlay_drop`…) and resolves a view per worktree | R17 |
| The latest Code-OSS release is 1.139.1 (2026-09-25). Code-OSS now ships a minor release every week. The pin follows R46.4 (currently 1.136.2). VSCodium (MIT) ships about 40 ordered patches plus `product.json` and build scripts | R1 |

---

## Architecture

### System context

```mermaid
flowchart LR
  subgraph IDE["Mermaide IDE (Code-OSS build)"]
    WB["Workbench and editors"]
    EXT["Built-in extension: mermaide"]
    WV["Webviews: chat, focus, board, usage, settings"]
  end
  subgraph CORE["Agent Core: mermaide serve (Mermaide engine on Node 24 LTS)"]
    API["HTTP and SSE API on loopback with token"]
    LOOP["Session loop, agents, tools"]
    ML["Mermaide layer: router, telemetry, specs, hooks, connectors, permissions"]
    ACPS["ACP agent: mermaide acp"]
    ACPC["ACP client for external agents"]
    DB[("SQLite: sessions, telemetry")]
    SNAP[("Shadow git snapshots")]
  end
  GX["mermaide-graph daemon (gortex fork)"]
  PROV["Model providers with user keys"]
  LOCAL["Ollama and LM Studio"]
  MCPS["MCP servers"]
  EXTAG["External agents: Claude Code, Codex, Cursor, Gemini CLI, Kiro CLI"]
  DRV["Kiro Crew, Zed, JetBrains"]
  KC["OS keychain"]
  WV <-->|postMessage| EXT
  EXT <-->|HTTP and SSE| API
  API --- LOOP
  LOOP --- ML
  LOOP --> PROV
  LOOP --> LOCAL
  LOOP <-->|MCP| MCPS
  LOOP <-->|MCP over HTTP| GX
  ACPC <-->|ACP over stdio| EXTAG
  DRV <-->|ACP over stdio| ACPS
  ML --> DB
  LOOP --> SNAP
  ML --> KC
```

### Processes and trust boundaries

| Process | Runs | Talks to | Trust notes |
|---|---|---|---|
| Mermaide app (Electron main, renderer, extension host) | Per window | Agent Core over loopback HTTP | Code-OSS telemetry is patched off. Webviews never reach the Core directly |
| Agent Core (`mermaide serve`) | One per workspace, protected by an exclusive workspace lock. IDE windows and the CLI attach to that Core | Providers, MCP servers, gortex, External Agents, keychain | The API binds only to `127.0.0.1`, on a random port. Every request needs a per-launch token, and Host and Origin headers are checked (to block DNS rebinding) |
| mermaide-graph daemon | One per user, supervised by the Core | Local files only | Our fork, with telemetry and the config-rewriting `init`/`install` commands removed. Launched with Mermaide-managed config |
| MCP servers | Per config | Anything | Third-party code. Launched only after workspace trust and the R26 scan. Can run inside the sandbox |
| External Agents | Per session | Their own vendor | Third-party code with the user's privileges. Their auth is their own. File edits and terminal use that go through ACP are mediated by the Core. What they do directly on disk is caught by the turn snapshot diff, and they can run sandboxed (see the External agents section) |
| Hook commands | Per event | Anything | Code that comes from the repo's config. Gated by workspace trust and the R26 scan |

### Repository layout (monorepo)

```
mermaide/
  build/                        # VSCodium-derived build system (MIT; NOTICE kept)
    upstream.json               # pinned Code-OSS tag + commit, Electron version
    patches/NN-*.patch          # ordered patch set (see Build and distribution)
    product.json                # branding, Open VSX gallery, update URL, built-in extensions
    scripts/                    # get-upstream, apply-patches, bundle-binaries, build, sign, notarize, package, release
  extensions/mermaide/          # the single built-in extension (TypeScript)
    src/
      bridge/                   # Core lifecycle, SDK client, SSE relay, auth token
      chat/  focus/  review/  specs/  board/  usage/  editor/  processes/
      onboarding/  settings/  connectors/  mcp/  pearls/  hooks/  permissions/
    webview/                    # React apps bundled by extensions/mermaide/build.mjs
      chat/  focus/  board/  usage/  settings/  shared/
  core/                         # Mermaide's own agent engine (see Agent Core)
    PORTED.md                   # every file ported from another project: source, commit, license
    packages/protocol/          # zod schemas -> OpenAPI document + typed TypeScript client from the same route table
    packages/engine/            # session loop, turn state machine, agents, subagents, compaction
    packages/providers/         # AI SDK adapters, usage normalizers, caching, retries, tool-call repair
    packages/tools/             # built-in tools
    packages/<module>/          # policy, sandbox, egress, keychain, storage, snapshot, worktree, lsp,
                                # mcp, acp, config, steering, hooks, specs, router, catalog, telemetry,
                                # context, pearls, external, review, scan, goal, plugin-host, ...
    packages/server/            # Fastify HTTP + SSE
    packages/cli/               # `mermaide` CLI and TUI
  prompts/                      # versioned prompt modules and variants (R18)
  graph/                        # mermaide-graph: Mermaide-owned fork of gortex (Go), built in CI (R17, R43)
  catalog/                      # Mermaide's model catalog, published as a static feed; role presets (R12, R13, R43)
  registry/                     # static indexes we publish: pearls, skills, starter MCP pack, external agents
  evals/                        # prompt regression, edit corpus, router bake-off, spec conformance
  tests/e2e/                    # Playwright-Electron tests against a built app
  docs/
```

### Technology stack

**What it's like.** The IDE is built the same way as VS Code, Cursor, Kiro, and Windsurf: Code-OSS on Electron, written in TypeScript. The agent engine is a TypeScript sidecar process, like Claude Code, Gemini CLI, and Cline. Codex is written in Rust, so we're closer to Claude Code than to Codex. Claude Desktop is also Electron. ChatGPT is a chat app rather than an IDE, so it isn't a useful comparison.

**Version rule (R46).**

- Exact pins, from stable channels only.
- A release line is adopted only once it's 30 days old and its major version is 60 days old.
- No known vulnerabilities.
- Runtimes: Node LTS, and the Electron version that the chosen Code-OSS release pins.

The versions below were checked against the npm registry and GitHub on 2026-09-26. `npm audit` on the npm set reported 0 vulnerabilities.

| Layer | Package or runtime | Pinned version | Notes |
|---|---|---|---|
| IDE base | Code-OSS | **1.136.2** (2026-09-08) | Newest release that's at least 14 days old and has a patch release. 1.139.1 came out a day ago |
| | Electron | 42.10.0 | Pinned by Code-OSS 1.136.2. Still inside Electron's supported window (the 3 latest majors) |
| | Node (build toolchain) | 24.18.0 | From Code-OSS `.nvmrc` |
| Core runtime | Node LTS (the official binary, bundled with the app for the Core and CLI) | **24.21.0** (Krypton LTS) | One runtime for the IDE sidecar and the standalone CLI, with a single native-module ABI and no dependence on Electron internals. Replaces Bun |
| Languages and build | TypeScript | 6.0.3 | Matches Code-OSS, which is on TS 6. TS 7 (the native compiler) will be adopted after Code-OSS moves to it |
| | esbuild | 0.28.2 | |
| | Vite, @vitejs/plugin-react | 8.2.4, 6.1.1 | Security patch on the existing Vite 8.2 line |
| Webviews | React, react-dom | 19.2.8 | 19.3 came out 17 days ago |
| | @vscode-elements/elements, react-elements | 2.5.1, 2.4.0 | MIT, actively maintained (last push 2026-09-25) |
| | react-markdown, remark-gfm | 10.1.0, 4.0.1 | |
| | shiki | 4.4.3 | |
| | mermaid | **12.2.0** | Security update permits patched KaTeX; reviewed age exception under R46.2 |
| | zustand | 5.0.15 | Extension-host store for webview state |
| | @vscode/l10n | 0.0.18 | Microsoft's official l10n helper. The 0.x version number is how it's versioned, not a sign of instability |
| Core | Agent engine | Mermaide's own code | Written in plain TypeScript with no framework runtime. Built only on the stable libraries in this table. The reasons are in `decisions.md` |
| | CLI TUI: ink | 7.1.1 | React for terminals |
| | LSP client (headless and CLI): vscode-jsonrpc, vscode-languageserver-protocol | 9.0.3, 3.18.4 | Microsoft's official packages. Inside the IDE, the extension forwards diagnostics from Code-OSS instead |
| | File watching: @parcel/watcher | 2.6.0 | The same watcher Code-OSS uses. Event-driven, no polling |
| | Search: @vscode/ripgrep | 1.18.0 | Bundled ripgrep binary |
| | Tool-call JSON repair: jsonrepair | 3.15.0 | For models that emit malformed tool arguments |
| | Logging: pino | 10.3.1 | Structured logs with rotation |
| | Token estimates: gpt-tokenizer | 3.4.0 | Used only for "approx." counts. Billing numbers always come from the provider (R15.1, R15.12, R15.13) |
| | Web fetch: @mozilla/readability, linkedom, turndown | 0.6.0, 0.18.13, 7.2.4 | Our own page-to-Markdown pipeline (R19) |
| | Tracing: @opentelemetry/api, sdk-trace-base, exporter-trace-otlp-http | 1.9.1, 2.10.0, 0.221.0 | Reserved for optional tracing/trajectories. Task 13.3 metrics use OTLP HTTP/JSON through Egress without installing these packages; this prevents a separate exporter transport from bypassing network controls. |
| | TOML (Codex config connector): smol-toml | 1.8.0 | |
| Core | AI SDK: `ai` | 7.0.116 | The 7.x line is 92 days old |
| | @ai-sdk/anthropic, openai, google, openai-compatible, azure, amazon-bedrock | 4.0.65, 4.0.78, 4.0.82, 3.0.57, 4.0.82, 5.0.97 | Ollama and LM Studio go through `openai-compatible`, so there's no community provider dependency |
| | @modelcontextprotocol/sdk | 1.32.2 | Security update |
| | @agentclientprotocol/sdk | **1.4.0** | 1.5 came out too recently |
| | zod | 4.6.7 | Security update |
| | HTTP server: fastify, @fastify/swagger | 5.12.7, 9.8.2 | Fastify 5 has been stable since 2024-09. Serves the OpenAPI document |
| | SQLite: better-sqlite3 | 13.0.3 | Plain SQL migrations. No ORM, since Drizzle 1.0 is still an RC |
| | Keychain: @napi-rs/keyring | **1.3.0** | 2.x came out 26 days ago |
| | Shell parsing: web-tree-sitter, tree-sitter-bash | 0.26.13, 0.25.1 | 0.27 is too new |
| | Proxy and HTTP: undici | 8.12.3 | Security update; reviewed age exception under R46.2 |
| | Utilities: yaml, picomatch, diff, nanoid, ws | 2.9.1, 4.0.7, 9.0.0, 6.0.1, 8.21.3 | |
| | DOCX: mammoth | 1.12.3 | |
| | PTY: node-pty | 1.1.0 | The npm `latest` tag. The Code-OSS tree bundles its own node-pty 1.2.0-beta for the editor terminal. That comes with the Code-OSS pin, and is listed as an accepted upstream exception in `docs/dependencies.md` |
| Graph | mermaide-graph (gortex fork) | Forked from the newest gortex tag that's at least 30 days old when the fork is made | Built with the latest stable Go toolchain |
| Tests | vitest | **4.1.12** | Security patch on the existing Vitest 4.1 line |
| | fast-check | 4.9.0 | |
| | @playwright/test | 1.62.1 | |
| | @vscode/test-electron | 3.1.0 | |
| | axe-core, @axe-core/playwright | 4.13.0 | |
| Packaging | ovsx, @vscode/vsce | 1.1.1, 3.9.2 | vsce 4.0 came out 12 days ago |
| Marketplace service (P2) | Node 24 LTS, Fastify 5, PostgreSQL (current stable major), S3-compatible storage. Open VSX server at the newest release that meets the rule | | Self-hostable |

**Enforcement (R46):**

- **`deps-policy` CI job.** It fails when a direct dependency isn't an exact pin, comes from a pre-release channel, is too young for the age rule, is deprecated, or comes from an archived repository. It also lists pre-release transitive dependencies, and each one needs a justification entry.
- **Vulnerability scanning.** `npm audit` and OSV-Scanner run on every PR and every night.
- **Update bot.** Renovate, which is open source and run from our CI, with `minimumReleaseAge: 30 days` and one PR per update.
- **Inventory.** `docs/dependencies.md` is generated with each dependency's version, license, and adoption date.


---

## Build and distribution (R1)

### Upstream pin and patch set

`build/upstream.json` records the Code-OSS tag, the commit SHA, and the Electron and Node versions. The `get-upstream` script shallow-clones that exact commit, then `apply-patches` applies `build/patches/*.patch` in order. A patch that fails to apply fails the build. There is no long-lived fork branch.

| Patch group | Contents | Based on |
|---|---|---|
| 00-brand | Name, icons, data folder names (`~/.mermaide-app`), URL protocol `mermaide://` | VSCodium `brand-remove-branding` |
| 00-telemetry | Disable all Code-OSS telemetry and crash reporting endpoints | VSCodium `telemetry-disable` |
| 00-gallery | Open VSX gallery in `product.json`, and remove Microsoft's recommended-extension list (R1.3, R1.12) | VSCodium `settings-gallery` |
| 00-cloud | Remove Settings Sync to Microsoft, tunnels, and the vscode.dev links; keep scoped Code-OSS sandbox/proxy dependency security pins in its desktop/remote manifests and locks (R46.3, R1.11) | VSCodium `cloud-remove`, `tunnel-disable-recommendation`; Mermaide security dependency patch |
| 10-update | Update from signed GitHub Releases, with a cooldown | VSCodium `update-use-github-release`, `update-add-cooldown` |
| 20-layout | Default layout: the Mermaide activity bar container, the secondary sidebar hosting chat, and a title-bar toggle for Agent Focus (R34.1, R34.4) | New |
| 30-builtin | Register `extensions/mermaide` as a built-in extension. Allow the proposed APIs it declares, through `extensionEnabledApiProposals` | New |

**Proposed APIs.** Built-in extensions can use proposed APIs, but each one used must be listed in `extensions/mermaide/PROPOSED_APIS.md` with a reason and a fallback. The MVP design uses only stable APIs. Proposed APIs are an escape hatch for R34, not a dependency.

**Recommended extensions (R1.3, R1.12).** The build replaces the upstream list with `registry/recommended-extensions.json`. It contains only publishers verified on Open VSX, which closes the namespace-squatting hole.

### Bundled binaries

| Binary | Source | Location in the app |
|---|---|---|
| `mermaide` (Agent Core + CLI/TUI) | `core/`, bundled by esbuild and shipped with the official Node 24 LTS binary for each target | `resources/app/bin/mermaide` |
| `mermaide-graph` | Built from `graph/` (the gortex fork) in our CI, with telemetry code removed, for each target | `resources/app/bin/mermaide-graph` |

- The IDE and the Core ship in lockstep: the version the IDE bundles is the version it runs.
- The CLI checks `/v1/health` and the authenticated `/mermaide/v1/status` against the run file before attachment. It refuses to attach to a Core outside its supported range. Homebrew, scoop, and npm distribution remain release work.

### Signing, notarization, and targets (R1.8, R1.14)

| Target | Signing |
|---|---|
| macOS arm64, x64 | Developer ID. Hardened Runtime with `allow-jit` for Electron and the bundled Node binary. Each nested binary is signed, notarized with `notarytool`, and stapled |
| Windows x64, arm64 | Authenticode (OV certificate with a hardware-held key). The installer and every nested binary are signed |
| Linux x64, arm64 | `.deb`, `.rpm`, and AppImage, with detached signatures and checksums |

CI runs the build matrix on every tag, then runs the E2E smoke suite on each built artifact and publishes to GitHub Releases. Auto-update reads the release feed.

### Rebase cadence (R1.2, R1.11)

The release automation is designed to run weekly. Automatic triggers are currently disabled (task 27.13); a manual run is not evidence of scheduled coverage. When enabled, it picks the newest Code-OSS release that satisfies R46.4, bumps `upstream.json`, re-applies the patches, and runs the full test suite. The result is either a green PR or a PR listing which patches failed. The pin moves at least monthly, and within 7 days for upstream security fixes (R1.2, R1.11).

---

## Agent Core

### Engine principles

The engine is Mermaide's own code, designed around this spec's requirements rather than retrofitted onto someone else's engine. Four rules shape it:

1. **Server-first.** The HTTP and SSE API is the engine's only interface. The IDE, the TUI, the ACP adapter, the daemon's messaging surfaces, and `mermaide run` are all clients of it.
2. **One pipeline for model calls, one for tool actions.** Every feature plugs into these two paths instead of patching around them.
3. **Durable before acting.** Every state change is written to SQLite (WAL mode) before its side effect happens, so a crash never leaves the engine unsure what already ran.
4. **Plain TypeScript.** No framework runtime. Dependencies are passed in through constructors, and errors are typed result values. That keeps the code easy to read, test, and profile, and the startup small.

**Model-call pipeline:**

```
resolve role → Router.select → budget reservation → prompt assembly (cache-stable)
→ provider adapter (retries, fallback) → stream → usage capture → telemetry + decision record
```

**Tool-action pipeline:**

```
exclusion check → policy (hard floors → deny → allow/mode → reviewer → ask)
→ PreToolUse hooks → snapshot/journal → sandboxed execution (with timeout)
→ redaction → PostToolUse hooks → result to model
```

### Turn state machine and crash safety

```mermaid
stateDiagram-v2
  [*] --> Queued
  Queued --> Preparing
  Preparing --> CallingModel
  CallingModel --> RunningTools: tool calls
  CallingModel --> Completed: final answer
  RunningTools --> CallingModel: tool results
  RunningTools --> AwaitingUser: ask or question
  AwaitingUser --> RunningTools: answered
  CallingModel --> AwaitingReview: supervised and files edited
  AwaitingReview --> Completed: all hunks decided
  CallingModel --> Failed: unrecoverable error
  RunningTools --> Interrupted: crash or abort
  CallingModel --> Interrupted: crash or abort
  Interrupted --> Preparing: resume
```

- **Write-ahead.** Every transition and every tool call is written with an idempotency key before it runs. Tool results are written before the next model call.
- **Recovery.**
  - After a crash, turns that were `CallingModel` resume by calling the model again with the saved context.
  - Read-only tool calls are re-run.
  - Non-idempotent tool calls (shell, writes) are **never** re-run automatically. The turn stops at `Interrupted`, and the user sees what ran and chooses Resume.
- **Timeouts.** Every model call has a time-to-first-token timeout (default 60 s) and a stream-idle timeout (default 90 s). Every tool has its own timeout (R36.4). One `AbortController` per turn cancels the provider stream, running processes, and pending hooks together.
- **Bounded resources.**
  - A queue per session, with a maximum number of concurrent sessions per workspace.
  - A cap on concurrent tool processes.
  - Output caps, after which output is stored and read back with `output_query`.
  - A size-capped SSE replay buffer.
- **Fault-injection tests.** Scripted scenarios check for correct recovery with no duplicate side effects:
  - `kill -9` mid-stream and mid-tool
  - a provider 5xx error mid-stream
  - a network drop
  - a full disk
  - a keychain that's locked
  - a corrupted snapshot repo

### Efficiency

- **Bundling.** Each entry point (serve, cli, acp, plugin-host) is bundled into one JS file with esbuild and run on the bundled Node 24 LTS binary. Code that only some sessions need (MCP clients, the LSP client, gortex supervision, the sandbox backends) loads on first use.
- **Event-driven.** File changes come from `@parcel/watcher` and graph changes from gortex SSE. Nothing is polled while idle (R41.6, R41.9).
- **Tokens are the main cost.** The cache-stable prompt layout, tool-output previews with `output_query`, lazy tool schemas for pearls and MCP, and compaction before price cliffs all cut tokens.
- **Storage.** better-sqlite3 prepared statements, one connection per process in WAL mode, and batched telemetry inserts.
- **Budgets checked in CI.** Handshake under 2 s, overhead p95 under 50 ms per model call, idle CPU near zero (R41).

### Best-of map: what we take from each engine

We don't fork one engine. Nine open-source agents were audited against the same 15 areas: opencode, Kilo Code, Cline, Codex, Open Interpreter, Gemini CLI, goose, Aider, and Codewhale. For each area we take the strongest implementation and fill its gaps from the others. The map below records the selected approaches. [PORTED.md](../../../core/PORTED.md) records actual ports, source revisions, and license attribution; exploratory comparison reports are maintained separately.

Every source is MIT or Apache-2.0. Rust (Codex, Codewhale, goose) and Python (Aider) logic is translated to TypeScript.

**Porting rules:**

1. Port the algorithm, its constants, and its tests. Don't port the surrounding structure.
2. Keep the license header and NOTICE, and add a `core/PORTED.md` entry with repo, commit, and license. Carry through any upstream credits the source itself owes (for example, Codewhale's arity table came from opencode).
3. The port must meet R46. Effect, Drizzle, Bun, and pre-release SDK code are rewritten in plain TypeScript.
4. Each port arrives with our tests. Golden fixtures are ported too, wherever the source has them.

| Area | Primary source | Filled in from | What we take |
|---|---|---|---|
| **A1 Agent loop** | Codex `ToolCallRuntime` | Cline `AgentRuntime`, Gemini `LoopDetectionService`, Codewhale, Aider | Codex: a read/write-lock gate for parallel tool calls, eager start with in-order results, an abort tree that returns synthetic "aborted" outputs, a durable interrupt marker, and a steering signal. Cline: the recovery ladder (retry only if nothing was emitted, compact and retry on overflow or max-tokens). Gemini: 3-tier loop detection (cycles of repeated calls, repeated text, a periodic model check) that warns once and then stops. Codewhale: retry on an empty stop, and one final report after the step budget runs out. Aider: continue past max-tokens by prefilling the partial reply |
| **A2 Providers** | AI SDK 7 (transport) + goose plumbing | Kilo/opencode `ProviderTransform`, Cline middlewares, Open Interpreter, Codex, Aider, Codewhale | goose: `CacheSemantics` breakpoints (including a second anchor about 20 blocks back), the pricing precedence and usage ledger, the 3-stage tool shim for models without tool calls, `ThinkFilter`, JSON-schema normalization, `Retry-After` parsing. Kilo: message normalization for each provider's quirks, and retry delays. Cline: retry when a response comes back empty, usage normalization, tool-call JSON repair. Open Interpreter: keeping tool results next to their calls (`convert_request`), and per-host lists of fields to strip, stored as data. Codex: backoff with `Retry-After` stored as an absolute deadline. **Catalog seed data** (reviewed into our own catalog, R43): Aider's `model-settings.yml` (357 models), Open Interpreter's LiteLLM-derived compatibility catalog, and Codewhale's capability model, where each fact is yes/no/unknown and records its source |
| **A3 Edits** | Kilo/opencode replacer cascade | Codex `apply_patch`, Gemini edit cascade, Codewhale safety envelope, Aider formats | Kilo: 9 replacers, a guard against matches that are far bigger than the search text, a lock per file, BOM and encoding preservation. Codex: the `apply_patch` grammar, the 4-tier `seek_sequence`, and pinned golden fixtures. The initial corpus has 25 upstream scenarios plus one authored atomic-failure case. We make it all-or-nothing. Gemini: an LLM fixer for failed edits with a `noChangesRequired` result, a detector for placeholders like "rest of code…", and a hash check for files changed outside the agent. Codewhale: `expected_hash`, all-or-nothing multi-file writes, a syntax gate that only rejects newly broken files, and verifying the file on disk after writing. Aider: the SEARCH/REPLACE and udiff parsers, the error feedback ("did you mean", "already present"), and the table of which edit format suits which model, for models without reliable tool calls |
| **A4 Context** | Cline budget and compaction pipeline | Codex, goose, Codewhale, Gemini, Kilo, Aider | Cline: budget projection, and batching stale-read rewrites so the cache survives. Codex: the compacted-history rebuild (a 20k budget for recent user messages), call/output normalization before every request, and AGENTS.md discovery with its path guards. goose: compaction that hides old messages from the model instead of deleting them, a tool-output removal ladder (0/10/20/50/100%), a structured summary, and a per-turn context block with the time rounded to the minute for cache stability. Codewhale: a written list of what must survive compaction, a summary request that reuses the turn's prefix so the cache still applies, and replacing the old summary instead of stacking another. Gemini: newest-first spill to files, a second pass that checks the summary, and a guard against summaries that grow the token count. Kilo: loading nested AGENTS.md files once per message. Aider: the PageRank repo map as a fallback and as a repo summary |
| **A5 Permissions & sandbox** | Codewhale authorization order + Gemini `PolicyEngine` | Codex execpolicy and sandboxes, Kilo arity, goose, Open Interpreter guardian | Codewhale: 9 layers where later layers can only tighten, deny rules checked against every command in a chain, allow rules that never cover chained commands, and project config that can only tighten. Gemini: priority tiers, `stable-stringify` argument matching, recursive tree-sitter decomposition, downgrading to ask on redirection, safe and dangerous command tables, trusted folders, and policy integrity hashes. Codex: prefix rules whose examples are checked at load time, the flow from sandbox denial to escalation, the `.sbpl` profiles, bwrap arguments, and an SSRF-safe egress proxy. Kilo: an arity table that suggests "always allow" patterns. Open Interpreter: a guardian prompt that separates trusted from untrusted evidence, used for reviewer auto-approval. **Windows sandbox:** Gemini `WindowsSandboxManager` and Codex `windows-sandbox-rs` |
| **A6 Checkpoints & git** | Codewhale snapshot repo | Cline restore transaction, Gemini, Kilo, Aider | Codewhale: commits made with git plumbing in a separate repo (so the user's commit hooks never run), a safety snapshot before every restore, path and ID validation, size, age, and count limits, and pruning that tells the user. Cline: compare-and-swap restore with rollback. Gemini: isolated git config for the shadow repo. Kilo: `WorktreeManager`. Aider: an optional "git mode" (commit the user's dirty files first, safety checks on undo, attribution) |
| **A7 Shell & processes** | Codex unified exec | Codewhale, Cline, Gemini, Kilo | Codex: `HeadTailBuffer`, environment filtering (`*KEY*`, `*SECRET*`, `*TOKEN*`), process groups, exit codes 124 and 128+n, yield-time limits, a session cap, stripping `LD_*`, `DYLD_*`, and `NODE_OPTIONS`. Codewhale: background jobs that report completion once to their owner, detecting processes that have gone quiet, admission control for heavy commands. Cline: detaching long commands to a log, and the OSC 633 shell-integration parser. Gemini: background promotion. Kilo: port detection |
| **A8 Protocol, MCP, hooks** | Codewhale Thread/Turn/Item runtime protocol | Codex, goose, Gemini, Cline | Codewhale: an event envelope (`seq`, `previous_seq`, `schema_version`), single-use approval IDs separate from tool-call IDs, a reported result for each steering message, idempotent `operation_key`, hook verdicts where deny beats ask beats allow, and repo hooks that load only after trust plus approval of their exact contents. Codex: the hooks engine and MCP tool-name hashing. goose: checking MCP packages against OSV for malware before launch, MCP elicitation, and ACP server and client breadth. Gemini: localhost port protection. Cline: a subprocess sandbox for plugins |
| **A9 Subagents, goals, plans** | Kilo `task` tool | Codex agent registry, Codewhale goal, Gemini plan mode, Aider architect, Open Interpreter cron | Kilo: background subagents with resume, a depth limit, and cost roll-up. Codex: an agent registry with mailbox delivery. Codewhale: `/goal` needs proof of verification to finish, and pauses when the same gaps come back. Gemini: plan mode written as policy rules, and `complete_task` with a grace turn. Aider: a reasoning model plans and a second model edits. Open Interpreter: a cron scheduler that merges missed runs and adds stable jitter per task |
| **A10 Persistence** | Codewhale durable event log semantics | Codex, goose, Cline | Codewhale: commit markers, restart recovery, and repairing tool calls left without a result. We store these semantics in SQLite WAL, not JSONL. Codex: a single writer, and the interrupt marker written before the event. goose: the `usage_ledger` schema, and session importers for Claude Code, Codex, and Pi. Cline: `writeFileAtomic` |
| **A11 Prompts** | Kilo per-model prompt files | Gemini, Open Interpreter, Aider, Codex, Codewhale | Kilo: prompt selection per model. Gemini: tool descriptions per model family, with snapshot tests. Open Interpreter: harness profiles (wire format × harness), using clean-licensed prompts only, and prompt sections that appear only when their tools are present. Aider: where reminders go, and the "lazy" and "overeager" reminders. Codex: the compaction prompts. Codewhale: a smaller tool set for weaker models |
| **A12 Tests & evals** | Codex mock-SSE + prompt snapshots | Kilo, Cline, Gemini, Aider, goose, Open Interpreter | Codex: `mount_sse_sequence`, and snapshots of exactly what the model sees. Kilo: a scripted `TestLLMServer`. Cline: fetch-level record and replay, and pass@k. Gemini: behavioral evals marked ALWAYS or USUALLY, and a recording content generator. Aider: the polyglot benchmark design (two tries, hidden tests, rate of well-formed replies). goose: the harbor runner that compares harnesses. Open Interpreter: parity tests |
| **A13 LSP, search, watch** | Kilo LSP client | Codewhale, Aider, Gemini | Kilo: a registry of 38 language servers and a wait for diagnostics. Codewhale: diagnostics in the edit tool's result. Aider: lint results with surrounding code, and watch mode for `AI!` and `AI?` comments. Gemini: a crawl cache and the ripgrep wrapper |
| **A14 Security** | Gemini untrusted-input defenses | Codewhale, goose, Codex, Open Interpreter, Cline | Gemini: `<untrusted_context>` wrapping, `findUntrustedFlags` (flags command arguments copied from untrusted output), environment sanitization, and tracking of changed build files. Codewhale: redaction, and hooks that need trust plus content approval. goose: destructive-command patterns and extracting outbound destinations. Codex: refusing unauthenticated binds on non-loopback addresses. Cline: constant-time comparison of tokens |
| **A15 IDE UX** | Cline virtual-document diff preview | Kilo | Cline: a native diff preview and a diagnostics delta. Kilo: streamed tool input with partial-JSON parsing, which gives live +/- counts while the model is still writing |

**Where sources disagree:**

- **Fuzzy edit matching.** Kilo and Gemini use Levenshtein. Codewhale and Aider deliberately don't (Aider's is dead code). We keep the Levenshtein tier behind the uniqueness rule, the disproportion guard, and the 0.9 threshold. We report to the model when it was used, and the edit eval gate (R33.6, R33.11) decides whether it stays on by default.
- **Log format.** Codewhale and Codex use append-only JSONL. We use SQLite WAL so telemetry queries are cheap, but keep their commit-marker and recovery semantics.

**Do not port:**

- Open Interpreter's client impersonation. It fakes Claude Code, ZCode, and Kimi user agents, billing headers, and OAuth client IDs, and embeds Claude Code's proprietary prompts.
- goose's `RepetitionInspector`, which does nothing as shipped.
- Gemini's file-keychain key, which is derived from hostname plus username.
- Aider's disabled edit-distance code.
- Codex's `apply_patch` exactly as it is. It can leave a patch half-applied, so we make it atomic.
- Any gateway, account, telemetry, or cloud code: Cline hub and remote-config, Kilo gateway, PostHog, and Langfuse.

**Weaknesses found in all or most of these engines, fixed in Mermaide:**

| Weakness | Fix |
|---|---|
| Edits aren't rejected when a file changed since the model last read it | Stale-read guard (R33.7, R33.12) |
| Tool and web output isn't labeled untrusted | Untrusted labeling (R10.11, R10.16) |
| Local servers compare tokens in non-constant time | Constant-time token checks |
| goose runs parallel edits without serializing them | The read/write gate and the per-file lock |

### Engine modules (`core/packages/`)

| Module | Responsibility | Requirements |
|---|---|---|
| `protocol/` | zod schemas for every route and event, the OpenAPI document, and the typed SDK used by the extension, the CLI, and plugins | R2.1, R45.4 |
| `server/` | Fastify HTTP and SSE, auth, Host and Origin checks, event replay | R2.1, R24 |
| `engine/` | Session loop, turn state machine, agents, subagents (the `task` tool), compaction, goal mode, churn breaker | R2, R9, R17.2 |
| `storage/` | better-sqlite3, migrations, sessions, messages, parts, jobs, telemetry tables | R2, R15, R44.2 |
| `providers/` | AI SDK adapters, usage normalizers, prompt caching, retries and fallback, tool-call repair | R12, R15.1, R15.12, R15.13 |
| `tools/` | read, write, edit, apply_patch, grep, glob, ls, shell, process_*, lsp, webfetch, websearch, question, todo, task, output_query, steering_load, pearls | R33, R36, R19 |
| `snapshot/`, `worktree/` | Shadow-git checkpoints and revert. Worktrees and port blocks | R11, R21 |
| `lsp/` | Headless LSP client for the CLI and daemon. In the IDE, diagnostics come from Code-OSS | R33.5 |
| `mcp/` | MCP client manager (stdio and Streamable HTTP, OAuth tokens in the keychain) | R6 |
| `acp/` | ACP agent adapter (`mermaide acp`) and the ACP client for External Agents | R22 |
| `keychain/` | Credentials through `@napi-rs/keyring`. Never stored in plaintext | R12.2 |
| `config/` | Config compiler, connectors, provenance, the config write guard | R32, R26.3 |
| `steering/` | Loading steering, deciding inclusion, resolving `#[[file:]]` references, counting tokens | R4, R17.6, R17.11 |
| `hooks/` | Hook loading, trigger mapping, runner, recursion guard | R5 |
| `specs/` | Spec state machine, `tasks.md` parser and writer, task runner, verifier | R3 |
| `project/` | Detecting project commands (`.mermaide/project.json`) | R3.5, R5.8, R20, R21 |
| `router/` | Role resolution, model selection, escalation, scorecard | R13, R14 |
| `catalog/` | Loads Mermaide's catalog feed and user overrides: prices, price cliffs, schedules, capability flags | R12.3, R43.6, R43.16 |
| `telemetry/` | Pricing, rollups, budgets, export, reconciliation, balances | R15 |
| `policy/` | Exclusion, hard floors, rule engine, shell segmenting, reviewer, secret references, redaction | R10, R38 |
| `sandbox/` | Seatbelt, bubblewrap and Landlock profiles, egress proxy | R10.4 |
| `egress/` | Outbound audit log, proxy support, local-only enforcement | R24, R12.7 |
| `context/` | gortex supervisor and client, overlays, tool-output query, attachment converters | R17 |
| `commands/` | Built-in and custom slash commands | R37 |
| `pearls/` | Pearl install, manifest, lazy MCP, the `pearls` tool, keyword suggestions | R8 |
| `plugin-host/` | Capability-limited plugin processes | R45.5, R45.11, R45.12, R45.13 |
| `external/` | External agent registry, installer, session bridge, Kiro Crew bridge, terminal agent detection | R22 |
| `review/`, `scan/` | Review agent and security verifier. Supply-chain scanner and lockfile | R25, R26 |
| `decisions/` | Decision service, backends, decision points, calibration, decision log | R47 |
| `cli/` | `mermaide` CLI and TUI (ink): chat, attach, run, doctor, daemon, publish | R2.13, R2.19, R2.14, R2.20, R2.21, R2.22, R2.23, R2.24, R42, R44, R45 |
| `daemon/`, `surfaces/`, `memory/`, `relay/`, `scheduler/`, `wiki/`, `verify-ui/` | P1 and P2 features | R20, R23, R27, R30, R31, R44 |

### IDE ↔ Agent Core protocol

**Startup.**

1. The extension generates a 256-bit token.
2. It spawns `mermaide serve --hostname 127.0.0.1 --port 0 --handshake`, passing the token in the environment.
3. The Core replies on stdout with one JSON line: `{"port":…,"version":…,"protocol":N,"pid":…}`.
4. The Core writes the same information, plus a hash of the token, to `~/.mermaide/data/run/<workspace-hash>.json` (mode 0600). The run file identifies a launch but cannot authenticate a client by itself (R2.13, R2.19).
   - The run file is also the workspace's single-instance lock. It is created atomically (a private temp file hard-linked into place). If it exists and its process is alive, the new Core exits with code 3. A file left by a dead process is taken over.
   - Each workspace has its own session database, `~/.mermaide/data/workspaces/<workspace-hash>/core.db`. The lock matters because startup recovery treats every unfinished turn as crashed, which is only true when no other Core owns the workspace.
   - The Core reads `MERMAIDE_CORE_TOKEN` once and removes it from its environment, so tools and hooks it starts never inherit it.
5. On POSIX, the Core creates a private attachment broker before publishing the run file. The directory is mode 0700 and the socket is mode 0600, owned by the current user. Clients reject symlinks, unsafe modes, replaced endpoints, incompatible protocols, and mismatched launch identity or token hash. A nonce binds the bounded, timed response to its request. The credential remains in memory and the private socket exchange. Model file access and sandbox profiles exclude the broker directory. On Windows, the Core creates a local named pipe with an explicit protected DACL for the current user, refuses remote clients, and verifies the pipe owner and DACL on opened handles. Client and server verify the peer process user and logon identity; the client pins the server PID to the advertised Core. The native transport enforces the same 4,096-byte frames and two-second deadline. Windows file discovery verifies real regular files, local ACL-capable volumes, owners and DACLs, rejects reparse points and hard links, and rechecks launch identity before using the credential.
6. A CLI that starts a Core sends its credential through an anonymous pipe using `--token-fd`. Its SDK and SSE transport use direct loopback HTTP with environment proxying disabled. No credential enters CLI arguments, webview messages, or the run file. These controls trust the OS user account. Windows attachment requires the native privacy binding and fails closed if private storage or pipe identity cannot be verified. Windows Git hook installation and hook-broker execution remain disabled pending verified hook isolation.

**Stop.** The extension holds the write end of the Core's stdin and never writes to it. To stop the Core it closes the pipe. With `--handshake`, the Core treats EOF on stdin as a graceful shutdown: it records a clean run, removes the run file, and releases its locks. This works on every OS (on Windows `kill("SIGTERM")` is TerminateProcess, so a signal handler never runs), and it adds no network surface: only the parent can close the pipe. An extension host that dies closes it too. The extension force-kills a Core that hasn't exited 5 s after the pipe closed. SIGTERM and SIGINT still shut the Core down on POSIX.

**Authentication.** Every request carries `Authorization: Bearer <token>`. The server rejects:

- requests without the token,
- a `Host` header other than `127.0.0.1:<port>`,
- any `Origin` header that isn't allowlisted,
- CORS (`--cors` is never set).

**API surface.**

- **Core routes** under `/v1/`:
  - sessions: create, list, get, update, delete, fork, abort, revert, unrevert, diff, messages, prompt, prompt_async, command, shell
  - permission replies
  - files and find (text, file, symbol)
  - MCP status and add
  - agents, commands, config
  - `/v1/event`, the SSE stream
  - `/v1/doc`, the OpenAPI document
- **Mermaide routes** under `/mermaide/v1/`:

| Route group | Examples |
|---|---|
| `specs` | `GET /specs`, `POST /specs` (new), `POST /specs/{id}/approve/{phase}`, `POST /specs/{id}/tasks/{taskId}/run`, `POST /specs/{id}/tasks/{taskId}/cancel`, `GET /specs/{id}/status` |
| `config` | `GET /config/effective` (with provenance), `GET /config/unmapped`, `PUT /connectors/{id}` (mode), `POST /connectors/{id}/export` |
| `hooks` | `POST /hooks/events` (IDE file events), `GET /hooks`, `POST /hooks` (create from a form or natural language) |
| `router` | `GET /roles`, `PUT /roles`, `GET /decisions?session=…`, `PUT /sessions/{id}/pin` |
| `telemetry` | `GET /usage?group=…&from=…`, `GET /usage/live`, `GET /cache-hit?session=…`, `GET /export.csv`, `POST /reconcile` |
| `budgets` | `GET/PUT /budgets`, `POST /budgets/{id}/override` |
| `editor` | `PUT /editor/buffers/{path}` (unsaved buffer content), `DELETE /editor/buffers/{path}` |
| `review` | `GET /sessions/{id}/changes`, `GET /sessions/{id}/turns/{turn}/diff`, `GET .../snapshot?path=`, `POST .../hunks/{hunkId}/accept`, `POST .../hunks/{hunkId}/reject`, `POST .../accept-all`, `POST .../reject-all` |
| `external` | `GET /external/registry`, `POST /external/{agentId}/install`, `POST /external/sessions` |
| `board` | `GET /board` (Mermaide, External Agent, and Kiro Crew items) |
| `pearls`, `skills`, `mcp-meter`, `scan`, `processes` | CRUD and status |
| `sessions/{id}/artifacts` | Immutable save/list, with content read through `/{artifact}` |

**Events.** `/v1/event` (SSE) carries session and message events and Mermaide events: `mermaide.task.status`, `mermaide.router.decision`, `mermaide.usage.call`, `mermaide.budget`, `mermaide.hook.run`, `mermaide.attention`, `mermaide.config.changed`, `mermaide.external.update`.

Every event has a monotonic `seq`. SSE ids are `<epoch>-<seq>`, where the epoch is random per Core process, so an id from an earlier Core is never mistaken for one from this Core. On reconnect the extension sends `Last-Event-ID`, and the Core replays from a ring buffer of 10k events. If the buffer no longer covers the gap, or the id belongs to another Core, it sends a `server.reset` event instead, and the client refetches the snapshot endpoints.

**Why the webviews don't call the Core directly.** Doing so would expose the token in a webview and would mean loosening the webview's content security policy. Instead, the extension host is the only SDK client. Webviews exchange typed messages with it (`@mermaide/protocol` types are shared), and it relays SSE events to whichever webviews are subscribed.

---

## Frontend (the built-in `mermaide` extension)

### Surfaces

| Surface | Kind | Contents |
|---|---|---|
| Chat | Webview view in the secondary sidebar, dockable as a `WebviewPanel` editor tab (R1.5) | Session tabs, messages, composer, attention cards |
| Agent Focus | Full-window `WebviewPanel` together with layout commands (R34) | Session rail, chat, and a context panel (spec, tasks, changed files, artifacts) |
| Changes | Tree view + diff editor + CodeLens | Per-turn changed files, accepting and rejecting hunks (R1.7) |
| Specs | Tree view + CodeLens and hovers in `tasks.md` | Specs, phases, "Start task" (R3.4) |
| Task board | Webview panel | Kanban of parallel and external work (R21.3, R22.7, R22.18) |
| Usage | Webview panel + status bar item | Live counter, receipts, breakdowns, cache hit rate (R15) |
| Agent settings | Webview panel | Providers, roles, connectors, MCP, pearls, hooks, permissions, budgets |
| Processes | Tree view | Agent-started processes, their output, ports, and a stop action (R36.2, R36.6) |
| MCP, Pearls, Hooks, Steering | Tree views in the Mermaide activity bar container | Status, enable and disable, provenance badges |

All surfaces read from the same extension-host store, which is fed by SSE. That keeps the sidebar chat and the docked chat tab in sync (R1.5).

### Agent Focus and artifacts (R34.1–R34.4)

Focus wraps the existing editor chat bundle and ChatSync; it does not create another session store. The chat subtree stays mounted during layout changes, and hidden chat surfaces retain their DOM. Group-20 native commands persist a workspace snapshot of part visibility and editor-group sizes before entering Focus, restore surviving groups without closing tabs or dirty buffers, and recover the snapshot after a window reload. The title-bar action and palette command use the same serialized transition controller. A closed chat editor or failed entry restores the classic layout. Sidebar drafts stay in the sidebar composer; cross-surface draft transfer is separate work.

The rail tracks session history and pending attention, with collapse, Back and Forward controls. Context reads admitted spec roots and bounded Spec Map task declarations, session review-file history, and saved artifacts. Late responses are discarded after a session/source change or Core reset. Context reads never invoke model analysis; omitted Spec Map nodes remain explicit.

Session artifacts are immutable SQLite rows added by migration 14, with session/turn foreign keys, session-scoped retry keys, content fingerprints, count and decoded-byte quotas. Supported content is redacted Markdown, guarded Mermaid, highlighted inert code and validated bounded PNG. Text is limited to 256 KiB, PNG to 4 MiB and 16,777,216 pixels, and each session to 100 artifacts/32 MiB. HTML, SVG and animated PNG are refused. Text/title redaction applies before persistence and again on read; images have no OCR guarantee. `artifact` tool calls bind the owner and turn to Core context, and save retries return the original entry. Lists/events expose metadata; content loads on demand.

`GET/POST /mermaide/v1/sessions/{id}/artifacts` and `GET /mermaide/v1/sessions/{id}/artifacts/{artifact}` use the authenticated Core boundary. Inline previews reuse chat renderers and CSP. Native open-beside accepts opaque IDs, re-reads ownership in the host, fences the originating port lifetime and Core generation, and creates a read-only preview with no tool/route grants or workspace writes. Session deletion cascades to artifacts, portable backups include their database, and compaction preserves artifact IDs. Pre-upgrade backup recovery is tested; older binaries refuse the newer schema rather than silently deleting artifacts. See `docs/agent-focus.md` for limits and recovery.

### Chat and sessions (R2, R34)

**Webview component tree:**

```
SessionHeader   (title, rename, model and effort picker, agent picker, mode toggle, cost of current task)
MessageList     (virtualized)
  UserMessage | AssistantMessage[TextPart, ReasoningPart(collapsible), ToolPart, DiffSummaryPart, ArtifactPart]
  AttentionCard (question + option buttons; also used for permission asks and budget pauses)
Composer        (#-reference picker, attachments, steer/queue toggle, voice button [P2])
```

- **Streaming render (R1.6, R1.13).** Markdown renders incrementally. A Mermaid block renders only once its code fence has closed and `mermaid.parse()` succeeds. Until then the last good render stays in place, or the source shows as code.
- **Clear replies and useful visuals (R2.25–30).** Native prompts include versioned shared communication defaults from `prompts/base/communication.md`, declared by the manifest's optional `rules` list. The prompt builder keeps these with language and precedence in the stable prefix, without replacing an agent's identity or tools. User formats, structured schemas and safety remain authoritative. Use prose for simple answers, tables for comparisons, Mermaid for processes and `xychart-beta` for supplied numeric series. Charts include units, a textual reading and their underlying values. Missing measurements stay explicit. Rendering keeps the existing CSP, SVG-image boundary and invalid/streaming source fallback. Task 5.10 adds opt-in real OpenAI/Core checks on synthetic examples, with bounded calls and output, private usage reports and production-component rendering. No repository files or DeepSeek credentials enter those prompts.
- **References (R2.6).** `#File` and `#Folder` resolve through workspace APIs. `#Problems` comes from `languages.getDiagnostics`, `#Terminal` from the active terminal's recent output (via the shell integration API), `#Git Diff` from the git extension API, and `#Spec` from the Core. Each resolves to a content part with its source attached.
- **Steer or queue (R2.9).** The default is Queue. Cmd/Ctrl+Enter sends the other way. Steer calls `POST /v1/sessions/:id/steer`; queue creates the next turn (`POST /v1/sessions/:id/turns`). The engine saves the steering message and injects it at the next tool boundary: after the running tools' results, or, when the model answers without tools, in one more model call. A turn that ends first marks it dropped, and a 409 (nothing running) makes the IDE queue it instead.
- **Model, effort, and thinking (R2.10, R2.16, R2.17).** The picker lists catalog models that have credentials. The effort options come from the catalog's capability flags. Reasoning parts render collapsed by default.
- **Titles, pinning, search, export (R2.11, R2.18).** Titles are generated by the `cheap` role. Pinning and search go through a Mermaide index over session metadata. Export writes Markdown or JSON.
- **Attention cards (R2.12).** The `question` tool, permission asks, Supervised reviews, budget pauses, and hook "ask" decisions all show up as `mermaide.attention` events. They appear in the chat, the Focus rail, and the board, and answering one anywhere resolves it everywhere.
  - Each card is stored (the `attention` table) in the same transaction as the wait it stands for, once per source, with an unguessable single-use id (`att_…`). The event carries the whole card, whether it was raised, answered, or cancelled.
  - `GET /mermaide/v1/attention` lists them and `POST /mermaide/v1/attention/{id}/answer` answers one. The first answer resolves the card together with what it unblocks (an approval, a question call, a review). The same answer again returns the card, and a different one is a 409. A card is cancelled when its turn stops.
  - Budget pauses (13.2) and hook asks (4.5) raise cards through `raiseAttention` and learn the answer from `whenResolved`. While such a card is pending, the session shows as waiting on the user.
- **CLI handoff (R2.13, R2.19).** "Open in CLI" runs `mermaide attach --session <id>` in an integrated terminal. The CLI validates the run file and authenticates through the private attachment broker. The native terminal launch uses the bundled Node and separate arguments for the entry point, workspace, data directory, and session ID. Detaching leaves an existing Core running. The IDE retains ownership of its Core lifetime; persisted sessions can later resume with `chat --session`.

### Review, diffs, and checkpoints (R2.3, R1.7, R11)

**Edits go to disk immediately**, so that builds, tests, and LSP diagnostics see them. Before a turn's first call that may change files, the Core takes a snapshot in a shadow git repo (R11): the `snapshot/` package, ported from opencode, with `--git-dir` at `data/snapshot/<workspace hash>` and `--work-tree` the workspace, so it works without a git repo and never touches the user's `.git`. It needs the system `git`; without one, or when the snapshot fails, the call doesn't run and the turn fails with the reason. Ignored files and new files over 2 MB aren't snapshotted, so review and rewind leave them alone. Review then shows, for each file the turn edited, the difference between its review base (the snapshot, plus what the user accepted since) and what's on disk now.

- **Shell edits.** Inside the tool's write gate, Core takes a shadow Git baseline for each command. After the command exits, even on a nonzero exit, Core combines the watcher's events with the paths changed since that baseline. This catches missed events and both sides of a rename. The turn's original checkpoint remains the undo target. Read restrictions filter filenames in model output without removing files from local review. If the baseline fails, the command stays unrun. If comparison fails, Core preserves observed paths and asks the user to inspect the workspace. Either failure stops queued calls and fails the turn.
- **Changes view.** For each turn, a tree of files with +/- counts. Opening a file shows a diff editor between `mermaide-snapshot:/<session>/<turn>/<path>` (read-only, served by the extension) and the file on disk.
- **Per-hunk actions.** CodeLens above each hunk offers Accept or Reject. Reject calls `POST …/hunks/{id}/reject`, and the Core applies the reverse of that hunk to the file. Accept applies the hunk to the review base, so it leaves the diff as reviewed. Hunk ids come from the hunk's changed lines, so they stay the same while other hunks are decided. "Accept all" and "Reject all" apply to the whole turn. The Changes tree and "Accept/Reject Change at Cursor" (with keybindings) do the same from the keyboard.
- **Gutter decorations.** Lines changed by the agent get a gutter mark in normal editors until the user accepts them.
- **Supervised mode.** After a turn that edits files, the session enters `awaiting_review` and the loop stops, with a review card. It continues when every hunk is accepted or rejected, or when the user sends a message, which implicitly accepts what's left. `POST /v1/turns/{id}/review` with `{decision: "approve" | "reject"}` decides the whole turn. A rejection first undoes the changes through the `ReviewGate` (the turn's snapshot, from task 3.5), and the next turn's prompt tells the model its changes were undone. Without checkpoints, the card offers only Approve.
- **Autopilot mode.** Changes pile up unreviewed. The Changes view keeps the history, and the user can review later.
- **Rewind (R11.2).** The "Restore to here" action on any user message calls `POST /v1/sessions/:id/revert` with that turn. The Core first snapshots the workspace as it is (a safety snapshot), then restores the files that turn and every later one changed from their checkpoints, and hides those turns from the chat and from the model's history. `unrevert` restores those files from the safety snapshot and shows the turns again. Sending the next message makes the rewind final.

Cline's diff UI (Apache-2.0) is a reference. Any code we copy keeps its NOTICE.

### Specs UI (R3)

- **Specs tree.** Lists `.mermaide/specs/*` plus specs read through connectors, marked with a badge (for example `.kiro/specs`). Each shows its phase and progress.
- **`tasks.md` CodeLens.** Each task line gets "Start task", "Run with…" (to pick an External Agent), "Open session", and "Retry" actions. Hovering shows the requirement IDs, role, last run, and cost.
- **Approve bar.** A notification-style bar on `requirements.md` and `design.md` while that phase waits for approval, with "Approve" and "Request changes".
- **Stale banner.** Shown when an approved file has changed since approval (R3.7). It offers "Regenerate affected sections".

### Spec Map (R3.10–R3.17, P1)

Task 5.9 adds a read-only view over the existing spec parsers, approval state, impact analysis, and verifier receipts. The Core serves a bounded projection through `getSpecMap`; the IDE renders native SVG columns and an equivalent list without a layout dependency. Requirement traceability is the underlying practice. Markdown remains authoritative; the map does not create a second task store or infer acceptance from a checkbox.

Each node uses a stable identity within its spec: criterion ID, design heading plus source anchor, task ID, or receipt ID. Declared edges retain their source file and location. A declared design/task link describes intended coverage. Evidence edges point to executed checks and state the criteria those checks actually validate. Unmapped check results stay unmapped rather than certifying every referenced criterion. The runner records no criterion claims by default. Only explicit criterion/check claims in captured evidence can verify criterion acceptance.

A task's `Verify R1.1 with` bullet names the exact configured test command in inline code. The runner archives a claim only for a criterion referenced by the task, with approved requirement and task text matching the checked inputs, stable source, and the exact mapped test command recorded in the final attempt. The claim uses the existing evidence format and the verifier's ordinary permission checks.

An immutable evidence archive supplements authoritative `spec.json` task runs with approved requirement/design/task hashes, checked source revision plus working-tree content identity, commands, platform, timestamp, and pass/fail/skipped outcomes. Legacy receipts without captured identities stay unverified. Map reads do not refresh approvals or invoke models. The workspace watcher signals source changes without sending file paths or contents. The open map discards its snapshot and reloads the same selection and filters against current source. An affected input change makes the evidence stale; if impact cannot be established, conservatively mark the affected spec's evidence stale. Missing receipts, missing checks, skipped checks, current failures, and stale passes have distinct labels. Shell checks need a passing status and a zero exit code. Independent review uses the status derived from its verdict and records no exit code. Only current passing evidence can display verified acceptance.

Start with the selected criterion/task neighborhood, bounded node count, and filters by criterion, task, and state. Show omitted nodes explicitly. Selecting a node or edge opens its source location or receipt. A synchronized keyboard-accessible list exposes equivalent information. Apply file exclusion to displayed and exported content. Map receipt previews use admitted verification metadata and identities, omitting historical output and file lists that cannot be re-admitted safely. Source opens revalidate the snapshot, canonical workspace boundary, exclusions, file hash, and editor-buffer hash.

Opening a criterion shows its requirement beside the map. Its details use the projected evidence edges to show mapped commands and their states. Receipt actions reuse the current snapshot's edge IDs, including for stale evidence.

[React Flow](https://github.com/xyflow/xyflow) is a candidate renderer; fixed columns can avoid an initial layout dependency. [CodeFlow](https://github.com/braedonsaunders/codeflow) informs graph navigation, not a replacement for Mermaide's graph engine. Adoption still requires R46 review. Read-only rendering keeps approval and Markdown ownership simple, but makes future drag-to-edit authoring a separate project.

Verify missing task links, tasks without tests, skipped checks, stale approval/source identities, current failures, and valid receipts. Check exact source navigation, keyboard/list parity, excluded content, and responsiveness on this full specification. Task 5.9 depends on the repair gate; the map must not disguise an unresolved verification defect.

### Task board (R21.3, R22.7, R22.18)

Columns are Queued, Working, Waiting on you, In review, and Done. Each card shows the source (Mermaide, an External Agent's name, Kiro Crew, or a terminal agent), the spec and task, the worktree, the model, cost so far, and elapsed time. Actions are open, stop, review diff, and merge. The data comes from `GET /mermaide/v1/board` plus live events.

The native Task Board panel receives only board read/queue/stop routes. Open, review and merge pass an opaque card ID to the host, which checks a fresh workspace snapshot before invoking the existing native worktree command. Missing usage remains unknown; incomplete costs remain lower bounds. Optional external transports can contribute trusted metadata without granting the webview registration or control over external sessions.

Queue requests explicitly acknowledge independent leaf tasks with merged prerequisites. The board persists an execution UUID and full approved-input identity before dispatch, under the existing machine-local worktree tree. Branch groups include source-root/spec identity and a job UUID, preserving original spec/task IDs on cards. Dependency waves alone do not authorize parallelism. Workers run in user-opened worktree Cores through the existing private attachment broker, after their own configuration review and project-command confirmation. A read-only full-input hash endpoint avoids the chat-reference content limit; the runner rechecks that identity before model calls. Interrupted starts are observed through the active execution or durable receipt, never blindly replayed. Conditional stop matches the execution UUID. Exact imported task approval is archived before managed checkbox changes. Verified receipts move queued work to In review; reviewed merges move it to Done. Manual worktrees retain their existing review semantics without fabricated verification. Windowless worker startup and external transport adapters remain separate work. See [using the board](../../../docs/task-board.md).

### Usage UI (R15)

- **Status bar.** Session cost, today's cost, and cache hit rate. Clicking opens the Usage panel.
- **Chat header.** Cost of the current task. A receipt card when a task or spec completes (R15.4).
- **Usage panel.** Breakdowns by turn, session, spec, task, model, role, and day (R15.5, R15.15). A model-vs-model table on the user's own tasks, with cost per accepted completion. A cache hit rate chart with a warning under 50% (R15.6, R15.16). Budget editor. Export (R15.8). Reconciliation import (R15.9, R15.17).

### Editor integration (R35)

| Feature | Implementation |
|---|---|
| Cmd/Ctrl+L, Cmd/Ctrl+Shift+L | Commands `mermaide.addSelectionToChat` and `mermaide.newSessionWithSelection`, with keybindings. The selection becomes a `#File` range reference |
| "Ask Mermaide to fix" | A `CodeActionProvider` for every language with `QuickFix` kind. It sends the diagnostic, its range, and surrounding code to a new or current session |
| Context menu | An editor `submenu` with Explain, Fix, Add comments, Optimize, and Write tests. Each uses a prompt template from the prompt library |
| Links | Typed chat messages open admitted workspace files and spec task rows with a selection range. The host rechecks canonical paths, exclusions, and bounds before opening the native editor |
| Commit messages | The authenticated Core reads the staged Git diff, checks admission per file, redacts it, and calls only the `cheap` role. Spec-task receipts add task and requirement references for matching changed paths. The SCM command fills the input and preserves text typed while generation is pending |

Commit generation also admits the repository's Git metadata, index, object store, and references before reading the staged diff and again before model egress. Inherited Git path overrides, filesystem-monitor commands, and lazy fetching of missing blobs are disabled. Missing staged objects cause refusal without invoking remote helpers. External Git metadata, alternate object stores, and metadata scans over the inspection limit are refused. Linked worktrees whose metadata is outside the open workspace need separate trusted-metadata support in future work.

### Onboarding and settings (R1.4, R12)

**First run:**

1. Import settings, keybindings, and the extension list from detected stable/default installs of VS Code, Cursor, and Kiro. The known per-OS paths are listed in `extensions/mermaide/src/onboarding/paths.ts`. A read-only preview admits supported editor preferences and native shortcuts, preserves existing Mermaide choices, and binds apply to unchanged source/target bytes. Credentials and executable settings are excluded. Open VSX metadata uses a fixed-host, authenticated Core route through audited Egress; local-only mode disables registry lookup even when the host is allowlisted. Explicitly selected, verified, pinned universal extensions with no dependency/pack expansion can be installed. Missing, unverified, dependency-bearing, platform-specific, or ambiguous entries are listed for manual review. Live policy is checked before each lookup and install; a startup custom gallery remains disallowed for this import path.
2. Add providers. Keys go to the Core, which stores them in the keychain. Each key is validated by listing the provider's models, which costs nothing.
3. Pick a bundled role preset, keep the current roles, or use one validated model for the built-in user roles. The single-model choice comes from matching the provider's model list against the current catalog and excluding deprecated entries and entries that declare no tool support. It writes the existing user role configuration on selection and retains custom roles and reviewed workspace overrides.
4. Review the detected connectors and choose each one's mode.
5. Workspace trust and the R26 scan of any repo config (hooks, MCP servers). Native workspace trust stays separate from exact-content agent-config approval. Setup may finish with pending content disabled; it never grants approval itself.

The built-in extension offers the native five-step flow once per profile when Core becomes healthy and registers `Mermaide: Set Up Mermaide` for later use. Read-only preview documents and dirty-buffer checks protect profile imports. Per-file atomic replacement and rollback do not promise process-crash atomicity across files. See `docs/onboarding.md` and `docs/migration.md`.

---

## Sessions and the agent loop (R2)

- **Session kinds.** Every session has a type (`vibe` or `spec-*`), a mode (`autopilot` or `supervised`), an agent, and an optional pinned model. These are stored on the session row.
- **Parallel sessions (R2.5).** The engine runs sessions concurrently, each with its own queue. Status is `working`, `awaiting_user`, `awaiting_review`, `completed`, `failed`, or `interrupted`, derived from the turn state machine.
- **Read-only churn breaker (R2.7).** `goal/` counts tool calls in a row whose kind is read-only (`read`, `grep`, `glob`, `lsp`, `find`, and gortex read tools). After N of them (default 15) it injects a system reminder asking the model to act or answer. After 2N it ends the turn with a summary card: "Stopped: 30 read-only calls without progress." Any other call, a `question` to the user, or a steering message starts the count over.
- **Loop detection (R2.7).** `goal/loop-detection.ts` is Gemini's `LoopDetectionService` with its constants as defaults: a cycle of 1 to 5 identical calls repeated 5 times, a 50-character chunk of streamed text repeated 10 times close together (skipping code, tables, lists, and headings), and, from 30 model calls on, a model check every 5 to 15 calls. The check asks the `cheap` role and needs a confidence of at least 0.9, confirmed by the turn's own model. A session pinned to a local model, and local-only mode, keep both passes on local models, and the check's calls are tagged with negative steps in telemetry, apart from the turn's calls.
  - Each guard warns once, then stops the turn the next time it trips. The warning is text after the step's tool results, like steering. A repeated cycle's calls don't run again, and repeating text cuts the stream off. The IDE shows each warning as an inline notice.
  - A stopped turn ends `failed` with a typed `stop` (`{kind: "loop_guard", guard, readOnlyStreak, tool, detail, summary}`, where the summary counts the model calls, tool calls by tool, and edited files). The stop goes out on the `turn.state` event and is stored on the turn (migration 7). The chat shows it as a summary card on the reply, with its text built and translated in the IDE. It isn't an attention card, since nothing waits for an answer: the user's next message is the answer.
  - Settings: `mermaide.agent.loopGuards.*` (on/off, N, the cycle and text repeat counts, and the model check), passed to the Core as `MERMAIDE_LOOP_*` variables. The guards' counters live in memory for each running turn, so a restart starts them over.
- **Goal mode (R2.8).** `/goal <objective>` starts normal policy-controlled turns. After each completed turn, the `cheap` role receives redacted goal text, the last assistant message, todos, and verification results as untrusted data. It returns `{met: boolean, reason, next_step}`. Completion requires both `met` and passing verification. A session with no file edits records that no file verification applies. Edited sessions use the existing verifier; unavailable or skipped verification cannot establish completion. Local-only policy constrains the evaluator too. The loop stops at budget limits, 30 turns, cancellation, or repeated gaps, and waits at user attention or review. `/goal status` reports state and `/goal stop` stops it. Goals are runtime-scoped and do not resume automatically after a Core restart.

Task 15.2 reuses that controller's changed callback to emit bounded, redacted `session.goal` events. `GET /mermaide/v1/sessions/:id/goal` reads the current public runtime state without starting or evaluating work. The chat's goal region hydrates from that read-only route, rejects stale or foreign-session updates, and sends Stop through the existing host command path. It adds no second evaluator. Spending reservations remain task 13.2's responsibility.

Background notifications (R2.15) use one extension-host controller and the application-level `mermaide.notifications.enabled` setting. Only current attention and completion events qualify, with goal completion distinguished from intermediate turns. Payloads contain a generic kind and opaque deduplication key; user content stays out of OS notifications. The `20-layout` command bridge reuses the pinned Code-OSS native toast service, rechecks focus and opt-out, and focuses the window after a click. The extension then selects the session; no notification can answer an approval. See [goals and notifications](../../../docs/goals-and-notifications.md).
- **Plan workflow (R3.8).** A built-in `plan` agent with read-only permissions. Its output is a plan artifact with an "Approve and execute" action, which starts a `build` turn with the plan attached.

---

## Spec engine (R3)

### Files

```
.mermaide/specs/<spec-name>/
  requirements.md     # EARS acceptance criteria (Kiro format)
  design.md
  tasks.md            # Kiro-compatible checklist (source of truth for task status)
  spec.json           # workflow, phase, approval hashes, run metadata (never task status)
```

**`tasks.md` grammar.** It's a superset of Kiro's format, and the parser is round-trip safe (a property test covers this):

```
- [ ] 1. Top-level task title
  - [ ] 1.1 Sub-task title
    - free-form detail lines
    - _Requirements: 3.1, 3.4_
    - _Role: backend_              # optional Mermaide tag (R13.3)
  - [ ]* 1.2 Optional task (asterisk = optional; skipped by "Run all")
```

The status markers are `[ ]` (not started), `[-]` (in progress), and `[x]` (completed).

**`spec.json`:**

```json
{
  "version": 1,
  "workflow": "feature | bugfix | quick",
  "phase": "requirements | design | tasks | executing | done",
  "approvals": {
    "requirements": { "sha256": "…", "at": "2026-09-26T10:00:00Z" },
    "design": null,
    "tasks": null
  },
  "runs": {
    "1.1": [{ "sessionId": "…", "executor": "mermaide | external:claude-code",
              "model": "…", "role": "backend", "attempts": 2, "costUsd": 0.41,
              "verification": "passed | failed", "at": "…" }]
  }
}
```

### Phase state machine

```mermaid
stateDiagram-v2
  [*] --> Requirements
  Requirements --> RequirementsReview: draft written
  RequirementsReview --> Requirements: changes requested
  RequirementsReview --> Design: approved
  Design --> DesignReview: draft written
  DesignReview --> Design: changes requested
  DesignReview --> Tasks: approved
  Tasks --> TasksReview: draft written
  TasksReview --> Tasks: changes requested
  TasksReview --> Executing: approved
  Executing --> Done: all required tasks completed
  Executing --> Stale: approved file changed
  Done --> Stale: approved file changed
  Stale --> Design: regenerate affected sections
  Stale --> Tasks: regenerate affected tasks
```

- **Approval** records the file's SHA256. The IDE offers to draft the next missing document immediately or resume from the Specs tree. Both use `startSpecPhase` with `afterApproval`, the preceding approved hash. The Core checks the current phase, input freshness and target absence before starting a separate phase session. The previous phase's selected model and effort carry forward when available. This action cannot regenerate stale documents or start task execution.
- **Staleness (R3.7).** A file watcher compares an approved file's current hash with the recorded one. When they differ, the Core runs a cheap-role diff analysis that maps changed requirement IDs to the design sections and tasks that reference them. It flags those items and doesn't regenerate anything until the user asks.
- **Workflow agents.** Each phase is an agent in the prompt library: `spec-requirements`, `spec-design`, `spec-tasks`, `spec-task-exec`, `bugfix`, `quick-spec`, and `plan`. The templates are derived from real Kiro spec output (this spec folder is a fixture) and from spec-kit templates (R3.9).
- **Property-based tests (R3.6).** When a criterion has the shape "for all inputs, X holds", `spec-tasks` adds an optional task to generate a property test. The framework is detected from `project.json`: fast-check, Hypothesis, proptest, or jqwik.

### Task execution

```mermaid
sequenceDiagram
  actor U as User
  participant X as Extension
  participant S as Spec engine
  participant H as Hooks
  participant R as Router
  participant L as Session loop
  participant V as Verifier
  U->>X: Start task 2.1
  X->>S: POST tasks/2.1/run
  S->>H: PreTaskExec
  H-->>S: allow
  S->>S: mark task in progress in tasks.md
  S->>R: resolve role, pin model for this task
  R-->>S: model and decision record
  S->>L: child session with spec context and task
  loop agent turns
    L->>L: model call, tools, edits, snapshot per turn
  end
  L-->>S: task complete claim
  S->>V: build, linked tests, optional review
  alt verification passes
    V-->>S: pass
    S->>H: PostTaskExec
    S->>S: compare source snapshots and record the receipt
    S->>S: mark the task completed only if evidence is current
  else verification fails
    V-->>S: failures
    S->>R: report failure
    R-->>S: same model or escalate at checkpoint
    S->>L: send failures back as next attempt
  end
  S-->>X: task status and cost receipt over SSE
```

- **Task context.** The child session's first message holds: `requirements.md` (the referenced criteria in full, the rest summarized when over budget), `design.md`, the task subtree, a list of completed tasks, and the files touched by earlier tasks. The session's `cwd` is the workspace, or its own worktree when the task runs in parallel.
- **Verifier (R3.5).**
  1. Run `project.json`'s `build` command.
  2. Run the tests linked to the task: files named in the task, tests created during the session, or the `test` command filtered by a pattern.
  3. Run `typecheck` and `lint` if they're configured.
  4. Run review if it's enabled for the spec (R25.4).

  Results are fed back to the model on failure. After `maxAttempts` (default 3) the task is marked failed and an attention card is raised.
- **Bug Fix workflow.** Phases: reproduce (write a failing test, or record reproduction steps), root cause (written into `bugfix.md`), fix, then the verifier. The fix counts only if the reproduction now passes and the rest of the suite still passes.
- **"Run all".** The current runner selects required leaf tasks, orders them by the `Task Dependency Graph` waves, and uses document order within a wave. A parent selects its subtree; it is not a separate execution step. Tasks absent from the graph run after its waves. The graph orders work but does not infer prerequisites or filter by release priority. Scope runs to the intended task group. Parallel execution is P1 (R21).

### Repaired execution boundaries

Task execution compares the approved document hashes captured for its context with the current approval identities at every execution and completion boundary. A fresh eligible phase alone is insufficient: editing and reapproving a document requires a new run with new context. Skipped verification remains blocked and unchecked. The task runner also compares complete source snapshots taken before verification, after checks, and before completion after post-task hooks. A mismatch or an incomplete snapshot blocks completion while retaining the individual check results. Only a finalized passing task counts as successful verification for routing.

Bug Fix reproduction resolves static package and lifecycle scripts, shell includes, and directory artifacts. A `Files:` declaration in backticks supplies explicit regression artifacts for unsupported or dynamic delegation. More than 200 artifacts fails closed; the resolver never silently truncates the protected set. Fixing and verification recheck both hashes and completeness.

Production usage binds task sessions before their first model call. Stored spec IDs use `<root>/<spec>` and task IDs use `<root>/<spec>#<task>` to avoid collisions; user-facing Markdown task IDs remain unchanged. Cost cards additionally filter by workspace and session. Unknown billable cache or reasoning allocations remain incomplete, and ambiguous charges are omitted from the known monetary subtotal so its lower-bound label remains truthful.

Aggregate attachments declare source paths for Core admission. The extension checks exclusions before collecting diff or diagnostic content and uses the Git executable selected by the editor. Client-declared provenance does not certify arbitrary opaque text beyond the existing file-reference trust boundary. Change rejection uses post-edit fingerprints and refuses unknown or changed baselines, including process-local state lost on restart.

### Project commands (`.mermaide/project.json`)

```json
{ "build": "npm run build", "test": "npm test --", "typecheck": "npx tsc --noEmit",
  "lint": "npm run lint", "dev": { "command": "npm run dev", "port": 5173, "ready": "Local:" },
  "testFilter": "{test} -t \"{pattern}\"" }
```

The file is generated on first use from `package.json`, `Makefile`, `Cargo.toml`, `pyproject.toml`, `go.mod`, or `build.gradle`. The user confirms it, and can edit it.

---

## Config system and connectors (R32)

### `.mermaide/` layout

```
.mermaide/                       ~/.mermaide/  (same shape, user scope)
  steering/*.md                    steering/
  specs/<name>/                    —
  hooks/*.json                     hooks/
  agents/*.md                      agents/
  skills/<name>/SKILL.md           skills/
  pearls/<name>/                   pearls/
  settings/mcp.json                settings/mcp.json
  permissions.yaml                 permissions.yaml
  models.yaml                      models.yaml
  connectors.yaml                  connectors.yaml
  project.json                     —
  memory/ (P2)                     memory/ (P2)
  wiki/ (P2)                       —
  lock.json                        lock.json
                                   data/   # not config: sessions DB, telemetry.db, snapshot/, tool-output/,
                                           # agents/ (external installs), gortex/, logs/, run/, audit
```

### The config item model

Every loaded piece of config becomes a `ConfigItem`:

```ts
type ConfigKind = "steering" | "spec" | "hook" | "agent" | "skill" | "pearl"
                | "mcp" | "permission" | "command" | "instructions";
interface ConfigItem {
  kind: ConfigKind;
  id: string;                 // stable key, e.g. "steering:tech" or "mcp:github"
  scope: "workspace" | "user";
  source: { connector: "mermaide" | ConnectorId; path: string; line?: number };
  data: unknown;              // normalized Mermaide shape for the kind
  overriddenBy?: string;      // id+source of the winning item (R32.4, R32.13)
}
interface Unmapped { connector: ConnectorId; path: string; reason: string }  // R32.6, R32.14
```

### Resolution order

Items are grouped by `kind + id`. When several share a key, the first in this order wins:

1. Workspace `.mermaide/`
2. Workspace connectors, in the priority order set in `connectors.yaml` (default: kiro, claude, cursor, codex, gemini, opencode, windsurf, cline, copilot, agents-skills, spec-kit)
3. User `~/.mermaide/`
4. User-level connectors (`~/.kiro/`, `~/.claude/`, …)

Workspace beats user because project rules are more specific. Within a scope, `.mermaide/` always wins (R32.4, R32.13). Losing items stay visible in the UI with an "overridden by" badge.

Two kinds merge instead of overriding:

- **MCP** servers merge per server name, following the same order.
- **Permissions** merge rule lists, and a `deny` from any source is kept.

### The connector interface

```ts
interface Connector {
  id: ConnectorId;                              // "kiro" | "claude" | "cursor" | …
  detect(root: string): Promise<boolean>;       // folder/file presence
  load(root: string, scope): Promise<{ items: ConfigItem[]; unmapped: Unmapped[] }>;
  watch(root: string, onChange: () => void): Disposable;
  exportItems?(items: ConfigItem[], root: string): Promise<ExportResult>;  // R32.7
  aliases?: ToolAliasMap;                       // e.g. Kiro "fs_write" -> "write" for hook matchers
}
```

What each connector maps (unsupported items are reported as unmapped):

| Connector | Reads |
|---|---|
| kiro | `steering/*.md` (front-matter kept as-is), `specs/*`, `hooks/*.json` (same schema), `agents/*`, `skills/*`, `settings/mcp.json`, `permissions.yaml`. A Kiro tool-name alias table keeps hook matchers working |
| claude | `CLAUDE.md` becomes instructions. `.claude/agents/*.md`, `commands/*.md`, `skills/*`. Hooks in `settings.json`: supported events map to Mermaide triggers, and the rest are unmapped. `.claude-plugin/` becomes a pearl |
| cursor | `.cursor/rules/*.mdc` becomes steering (`alwaysApply` maps to always, `globs` to fileMatch, a description only to auto). `.cursor/mcp.json` |
| codex | `AGENTS.md` (shared) and `.codex/config.toml` MCP entries |
| gemini | `GEMINI.md` becomes instructions. `.gemini/settings.json` MCP entries |
| opencode | `opencode.json` agents and MCP, `.opencode/agents`, `.opencode/skills` |
| spec-kit | `.specify/` specs, plans, and tasks become read-only specs. The constitution becomes steering |
| windsurf, cline, copilot | Their rules files become steering |
| agents-skills | `.agents/skills/*` |

### Skill imports (R32.9, R32.15, R32.10, R32.16, R32.11, R32.12)

Skills from other tools are the connector input most likely to hurt precision. The checks below were found by auditing a real Claude Code and Kiro skill set (2026-09-26): 61 skills in iCloud and 17 in Kiro.

| Source front-matter or content | Mermaide behavior |
|---|---|
| `disable-model-invocation: true` | Manual only. In the audit, 46 of 61 Claude skills had this flag, including `unslop` ("Must always apply") and all 23 principle skills. Loaded as auto skills, they would all compete for every task |
| `paths: [globs]` | `fileMatch` with those globs |
| `alwaysApply: true`, "must always apply" | `always` only after the user confirms. Until then it's manual |
| `subagent_type`, `AskQuestion`, `cursor-team-kit`, and other host-specific tools | Disabled with the reason "needs <tool> from <host>". In the audit, 15 skills depended on Claude Code or Cursor tools |
| References to skills that aren't installed | A warning, listing the missing names |
| Writes to another tool's config (`~/.cursor/rules/*`, `settings.json`) | Disabled until approved, and the write goes through the config write guard (R26.3) |
| Risky shell (`curl … \| sh`, `sudo`) | The R26 scanner decides |
| `name` that doesn't match the folder, or has capitals or spaces. Descriptions under 60 or over 1,024 characters. Bodies over 500 lines | A quality warning |
| "MUST USE" or "any coding task" style descriptions | An overlap warning, with an option to narrow the trigger or set a precedence |
| The same skill in several folders with different content or versions | The newest copy by resolution order is used, and the others are shown as stale. In the audit, graphify was 0.9.46 in Kiro and 0.9.50 elsewhere |

The Skills view shows these results per skill, with one-click fixes: set manual only, narrow the trigger, set a precedence, or update from the newer copy.

### Reviewed skill updates (R7.10–R7.15)

Tasks 10.1 and 10.5 expose one update plan backed by task 14.2's scanner, lockfile, and write guard. The plan contains source repository/ref, resolved revision, content hashes, changed files, activation changes, shadowed copies, unresolved conflicts, missing tools, and scan results. Preparing the plan does not mutate installed skills. Origin and activation mode are separate fields.

Approval binds the entire reviewed plan. Stage and scan new content, recheck the approved inputs and target hashes, then apply through the existing version/write guard. A mismatch refuses the plan without partial changes. An apply failure restores the prior installation. A failed fetch leaves the trusted installed version available. Locked restore uses approved cached content with exact source, hash, and activation identity; missing content fails without changing the installation.

Preserve manually maintained skills until explicit conflict resolution. Resolve precedence using Mermaide's rules; equal-rank ambiguity requires a choice, never directory enumeration order. Connector one-click fixes produce the same plan. Manual-only content cannot become automatic as a side effect of refresh. Archive imports, if supported, also need traversal, symlink-escape, and resource-limit checks.

The current implementation supports bounded UTF-8 folders, public GitHub repositories resolved to immutable commits and blob identities, and bundled authored stack suggestions. Private repositories, other repository hosts, archives, and hosted registries require a reviewed local folder or later source adapter. Native skill roots load direct child skill folders; nested plugin or synced collections stay unmapped until explicitly imported. Pearl skills retain their explicit nested discovery path.

The Skills view uses `/mermaide/v1/skills` and the reviewed plan routes under `/mermaide/v1/skills/plans`. Activation overrides live in private approval metadata without rewriting source front-matter. A preview exposes compatibility warnings and exact source/target hashes. Offline restore verifies cached bytes, original scope, source subpath, and activation. Plans expire after 15 minutes or a Core restart. The [Skills guide](../../../docs/skills.md) documents the user flow and source limits.

[Vercel Skills](https://github.com/vercel-labs/skills) provides prior art for dry-run plans, frozen content hashes, and conflict handling. Mermaide retains its own config paths, trust boundary, and opt-in egress policy. Frozen restores require deliberate lock refreshes when upstream changes, which makes unattended updates harder. Verify stale plans, partial failures, offline restore, manual content, activation changes, and newer read-only targets.

### Modes (R32.3)

| Mode | How it works |
|---|---|
| Off | Not loaded |
| Read in place | The default when the folder exists. Loaded live and watched. Edits made from the Mermaide UI are written to the original file |
| Import once | Items are copied into `.mermaide/`. Afterwards the connector goes back to Off |
| Two-way sync | Each item is mirrored. `lock.json` records the hash on each side. If only one side changed, it's copied across. If both changed, it's a conflict for the user to resolve, and nothing is overwritten |

**Provenance (R32.5).** Every item shown in the UI links to its source file. `GET /config/effective` returns the whole resolved graph.

**Export (R32.7).** `exportItems` writes steering, skills, and MCP config in the target tool's format, and shows a diff preview first.

---

## Steering and AGENTS.md (R4)

- **Parsing.** YAML front-matter with `inclusion` (`always`, `fileMatch`, `manual`, or `auto`), `fileMatchPattern` (a glob or a list of globs), and `name` and `description` for auto. A file without front-matter is treated as `always`.
- **Which steering is included in a turn.** The Core computes the turn's *file set*: the active editor file, files referenced with `#File`, and the files read or edited earlier in the session. Then:
  - **always:** always included.
  - **fileMatch:** included when any file in the file set matches the pattern.
  - **manual:** included when the user references it with `#<name>`.
  - **auto:** only the name and description go in an index. The model loads the full file with the `steering_load` tool.
- **`#[[file:<path>]]`.** Resolved relative to the workspace. It is inlined only once and has a maximum depth of 3. Loops are detected.
- **AGENTS.md (R4.4, R4.9).** Always include the root `AGENTS.md`. For each directory in the file set, also include the closest `AGENTS.md` above it, and nearer files come later so they take precedence. `CLAUDE.md` and `GEMINI.md` are included through their connectors, when enabled.
- **Precedence (R4.5).** The system prompt tells the model that steering outranks AGENTS.md, which outranks memory. The sections appear in that order.
- **Cache-stable prompt layout.** This keeps the provider's prompt cache warm. Sections are ordered from least to most likely to change:
  1. Identity, tools, safety (static per agent and model family)
  2. Always steering, sorted by path
  3. AGENTS.md chain
  4. Skill index, then pearl index
  5. Memory (P2)
  6. fileMatch and manual steering
  7. Conversation

  A change only invalidates the cache from that section onward.
- **Token meter (R17.6, R17.11).** The prompt builder records a token count for each section: exact when the provider has a free count endpoint, otherwise estimated with the model family's tokenizer and labeled "approx." The meter shows these counts next to the provider-reported total.

---

## Hooks (R5)

**Format.** The v1 JSON schema is the same as Kiro's, so `.kiro/hooks` files load unchanged:

```json
{ "version": "v1",
  "hooks": [{ "name": "Lint on save", "trigger": "PostFileSave", "matcher": "\\.(ts|tsx)$",
              "action": { "type": "command", "command": "npm run lint", "timeout": 60 } }] }
```

**Where each trigger comes from:**

| Trigger | Source |
|---|---|
| `PreToolUse`, `PostToolUse` | The tool-action pipeline, before and after execution. External Agents: `request_permission`, `fs/write_text_file`, and `terminal/create` |
| `SessionStart` | Session creation |
| `Stop` | A turn reaching `Completed` |
| `UserPromptSubmit` | Before the prompt is queued |
| `PreTaskExec`, `PostTaskExec` | Spec engine |
| `PostFileCreate`, `PostFileSave`, `PostFileDelete` | IDE: `workspace.onDidSaveTextDocument` and a `FileSystemWatcher`, sent to `POST /hooks/events`. The Core's own file watcher covers edits the agent makes |
| `PreCompact` | Before the engine's compaction step |

- **Matching.** `matcher` is a regex tested against the tool name (both Mermaide names and connector aliases) or the file path. Hooks with no matcher fire on every event of their trigger.
- **Command actions.** The command runs in the workspace, inside the sandbox when it's enabled, under the shell tool's platform shell: `/bin/sh` on POSIX and `powershell.exe` on Windows. A Kiro hook written in POSIX shell syntax needs Git Bash or WSL on Windows (for example a command of `bash -c '…'`). It gets this JSON on stdin: `{hook_event_name, session_id, cwd, workspace, tool_name?, tool_input?, tool_response?, file_path?, prompt?, task?}`.
  - **Exit 0:** stdout is added to the model's context for `SessionStart`, `UserPromptSubmit`, and `PreToolUse`. For `PreToolUse`, a JSON `permissionDecision: "ask"` becomes an attention card.
  - **Exit 2:** blocks the action for `PreToolUse`, `UserPromptSubmit`, and `PreTaskExec`, and stderr is passed to the model.
  - **Any other exit code, or a timeout:** logged, and nothing is blocked.
- **Agent actions.** The prompt is added as a system reminder on the next model call.
- **Recursion guard (R5.6).** Every action a hook causes carries the set of hook IDs it came from. A hook never fires on an event whose set already includes it, and the depth is capped at 3.
- **Creating hooks (R5.5, R5.7).** Natural-language creation: a `cheap`-role call produces the JSON, it's validated against the schema, and it's shown as a diff to confirm. There's also a guided form in Agent settings.
- **Starter quality gates (R5.8).** Three templates, filled in from `project.json`:
  - `PostToolUse` on `write|edit` runs lint, typecheck, and related tests.
  - `Stop` blocks the end of a turn while tests fail. The script exits 2 with the failures.
  - `PreToolUse` on writes scans for secrets and protected paths.

---

## MCP (R6)

- **Config.** `settings/mcp.json` uses Kiro's schema: `{mcpServers: {name: {command, args, env, url, headers, disabled, autoApprove}}}`. The compiler turns it into the MCP manager's server list. User and workspace entries merge per server name, with the workspace winning (R6.2).
- **Transports and features.** The `mcp/` module, built on `@modelcontextprotocol/sdk`, supports stdio, Streamable HTTP, OAuth, and tools, resources, and prompts. OAuth tokens are stored in the keychain.
- **Status (R6.3).** An MCP tree view shows each server as connected, connecting, failed (with the error), or disabled. It can enable, disable, or reconnect a server through `/mcp`, with no restart.
- **Schema token meter (R6.5, R6.8).** Each server's tool schemas are counted once per connection, using the same token method as the steering meter. When the total goes over the threshold (default 8k tokens), the view suggests disabling servers with no calls in the last 7 days.
- **Starter pack (R6.6, R6.9).** `registry/mcp-starter.json` lists GitHub, Playwright, and a database server. Each installs through the normal R26 scan. Library docs come from our own docs tool (R49), and Context7 is listed only as an optional add-on.
- **Built-in server.** gortex is registered by the Core as an internal MCP server (see Context engine). It's always listed and marked "managed".

---

## Skills and pearls (R7, R8)

**Skills.** The engine's skill loader and `skill` tool handle loading. Mermaide adds discovery paths:

- `.mermaide/skills`, `~/.mermaide/skills`
- skills inside pearls
- connector skill folders (`.kiro/skills`, `.claude/skills`, `.agents/skills`, …)

Only the name and description go into the index (R7.2). The full `SKILL.md` loads when the skill activates, and its resources are read with `read`. Compatibility with the open Agent Skills format is tested against the fixtures in `evals/skills/` (R7.3), which include kepano/obsidian-skills and the DevOps skill pack.

**Pearl layout:**

```
<pearl>/
  PEARL.md            # front-matter: name, displayName, description, keywords[], pearlVersion, author; version selects the schema
  mcp.json            # optional, Kiro mcp.json schema
  steering/*.md       # optional
  skills/<name>/      # optional
  hooks/*.json        # optional
```

Agent Plugins 1.0 (`plugin.json`, fixed `skills/`, `mcp.json`) and manifested Claude plugins (`.claude-plugin/plugin.json`, `.mcp.json`, declared skills and supported command hooks) are interpreted in memory from original files (R8.5). Installation preserves their layouts and bytes. Unsupported host capabilities, commands/agents, MCP archives and legacy SSE are reported and disabled; valid independent components remain available. See `docs/pearls.md` for the tested adapter scope and variable semantics.

- **Install (R8.1, R8.4).** Sources are the static registry index, a git URL, or a local folder. The flow is: fetch into staging, run the R26 scan, show every command, MCP server, hook, and permission the pearl adds, then the user confirms. The pearl is copied to `~/.mermaide/pearls/` (or `.mermaide/pearls/`) and hashed into `lock.json`.
- **Shared review flow.** The Skills and Agent Config panel/API accepts `kind: pearl` and exposes optional Pearl inventory, bundled registry entries and command/permission/server previews. Exact-content transactions also bind executable modes and the original manifest path. Derived skills, steering and hooks retain bundle provenance; any resource change or disabled bundle revokes them. Direct resources precede Pearl resources in the same scope.
- **The `pearls` tool (R8.3).** Its actions are `list`, `activate`, `use`, `readSteering`, and `readSkill`.
  - `activate` starts the pearl's MCP servers lazily and returns their tool schemas, which live only in that result.
  - `use` calls `serverName.toolName` with the given arguments.
  - A pearl's MCP tools are never registered globally. Private managers belong to one session and reviewed full-tree revision, including file modes. Calls carry that revision; restart leaves managers inactive.
  - The logical MCP capability is `pearl.<bundle>`; shared agent admission consumes its host-derived per-action identity. Exact server/tool metadata avoids dotted-name ambiguity. Activation/use retain ordinary policy, hooks, checkpoint and redaction gates. Overlapping bundle/server namespaces and native MCP ancestor/descendant collisions fail closed for launch/use; conflicted private allow layers are removed while guidance remains readable. Explicit reactivation retries failed transports without resetting healthy connections.
  - Private launch profiles preserve floors, make the source tree read-only and add only the separate declared plugin-data root. Foreign strings do not resolve native `$env:` references. Fresh source admission runs after asynchronous launch preparation.
- **Keyword suggestions (R8.6, R8.7).** Each user message's words are matched against installed pearls' keywords (lowercased, with stems). A match adds one system reminder: "Pearl X may help: activate it first." The MCP servers don't start until the pearl is activated.

---

## Custom agents and subagents (R9)

Custom agents are Markdown files in `.mermaide/agents/<name>.md`:

```markdown
---
name: reviewer
description: Reviews diffs for correctness and security
tools: [read, shell, web, mcp:gortex]     # read | write | shell | web | mcp:<server>
mcpServers: { }                           # optional inline servers
permissions:
  - { kind: shell, pattern: "git diff*", decision: allow }
role: review                              # default Model Role (R13)
model: null                               # optional hard pin
---
You are a code reviewer…
```

- **Compiling.** Exact reviewed Markdown bytes compile to an engine agent definition. Names match file names; built-in capabilities are reserved. Omitted tool tags default to `read`; an empty list permits no operational tools. Per-agent permission layers retain global denies and floors without mutating shared policy. Explicit session/turn model pins precede the agent model; `role` sets its Router default. Compatible Markdown connectors keep supported normalized aliases; unsupported fields and JSON-only runtime definitions are reported. See the [authoring guide](../../../docs/custom-agents.md).
- **Subagents (R9.2).** They use the `task` tool, which creates a child session with its own context. It returns only its final summary to the parent. Its usage rolls up to the parent session, spec, and task in telemetry. Restricted custom parents cannot delegate broader tool categories or private MCP capabilities; their permission rules also constrain the child. Depth-one, idempotent child creation, cancellation, and shared budget admission remain in force.
- **Architect/editor pairing (R13.6, task 13.2).** The built-in architect has read-only tools and can hand an editing task only to the named editor. The existing task tool creates the isolated editor session, applies ordinary policy/checkpoint gates, and returns its report and changed files. Direct architect writes remain denied. Optional architect/editor role chains use existing role resolution and fallback; explicit model pins are inherited. Both actors use the shared budget admission path. Parent receipts and session-filtered exports include children while unfiltered Usage rows remain disjoint.
- **Private MCP.** Inline servers use the existing reviewed MCP pipeline under `agent--<agent>--<server>` names. Tool ownership binds both the agent name and its reviewed content hash; another agent or an older running revision cannot call replacement tools. Global name conflicts refuse activation.
- **Definition lifetime.** A turn pins its admitted definition. Task 19.1 persists immutable definitions, inherited restrictions and private MCP ownership before dispatch; recovery requires the same currently admitted source identities for the agent and its parent. Changed, missing or quarantined sources fail before provider/tool execution. Legacy turns without durable admission snapshots remain refused; users can start a fresh turn with retained history.
- **Switching agents mid-session (R9.3).** Each prompt carries its `agent`, so switching agents affects only the next turn, and the history stays.
- **Built-in agents.** `build` (the default), `plan`, the spec agents, `architect`, `editor`, `general`, `context-gatherer`, `review`, and `security-verifier`.

---

## Permissions, sandbox, and secrets (R10)

### Evaluation pipeline

Every tool action is checked as a `(kind, target)` pair, where `kind` is `read`, `write`, `shell`, `network`, `mcp`, or `external_directory`. The checks run in order, and the first one that decides wins:

```mermaid
flowchart TD
  A[Tool action] --> HF{Hard floor?}
  HF -- matches --> DENY[Deny: no override, shown to user and model]
  HF -- no --> SEG[Shell: split into segments with tree-sitter-bash]
  SEG --> DR{Any deny rule matches any segment?}
  DR -- yes --> DENY2[Deny]
  DR -- no --> AL{Every segment allowed by rules or mode?}
  AL -- yes --> RUN[Run, sandboxed if enabled]
  AL -- no --> RV{Reviewer auto-approval on and action low risk?}
  RV -- approved --> RUN
  RV -- denied or off --> ASK[Ask user via attention card]
  ASK -- allow once or save as rule --> RUN
  ASK -- deny --> DENY3[Deny, reason sent to model]
```

**Hard floors (R10.6).** These are compiled in and can't be configured:

- Writing or deleting outside the workspace and its worktrees, except the Mermaide data folder, whose writes the Core controls.
- `git push --force` and `--force-with-lease` to any remote. Pushing to the default branch (R39.5, R39.10). `git reset --hard` and `git clean -f` outside a Mermaide worktree.
- Reading keychain or credential stores (`security`, `secret-tool`, `cmdkey`, `~/.aws/credentials`, `~/.ssh/id_*`).
- Changing Mermaide's own `permissions.yaml` or `lock.json` from a tool call.
- `sudo`, `doas`, and writing to system paths.

The worktrees are `<data>/worktrees/<workspace hash>`. The OS temp folder and the terminal devices (`/dev/null`, `/dev/stdout`, …) aren't "outside", as in the sandbox. In a shell command, the policy sees writes through redirects and the path arguments of commands that write (`rm`, `mv`, `cp`, `tee`, `dd of=`, `sed -i`, …), with relative paths resolved from every folder a `cd` in the line may have moved to; the sandbox enforces the boundary for everything else. The default branch comes from the local repository's remote `HEAD` refs and `init.defaultBranch` (never the network), and is `main` and `master` when nothing says.

**Rules (`permissions.yaml`, R10.1–R10.2):**

```yaml
version: 1
defaults: { read: allow, write: ask, shell: ask, network: ask, mcp: ask }
rules:
  - { kind: shell, pattern: "git status*", decision: allow }
  - { kind: shell, pattern: "npm test*", decision: allow }
  - { kind: read, pattern: "**/.env*", decision: deny }         # R10.3 default set ships here
  - { kind: mcp, pattern: "github.*", decision: allow }
  - { kind: network, pattern: "registry.npmjs.org", decision: allow }
```

- Patterns use simple wildcards (`*`, `?`, and `**/` for any folders), and when several rules match, the last one wins. The `policy/` module compiles `permissions.yaml` into its rule engine.
- Layers, in precedence order: built-in defaults, the workspace's `.mermaide/permissions.yaml`, the user's `~/.mermaide/permissions.yaml`. Inside a file the last match wins; across files the later layer wins, except that a deny from any file survives the merge. The built-in secret-file denies (R10.3) are defaults, so a rule may allow a file. Deny rules match shell commands loosely (flags skipped, command word by basename, as Codewhale does); allow rules match each simple command's unwrapped text.
- A shell rule is a wildcard `pattern` or a Codex `prefix` (words, each a literal or a list of alternatives). Any rule may list `match` and `notMatch` examples, which are checked when the file loads. A file that doesn't load (bad YAML, schema, or example) is reported, and until it's fixed nothing runs without asking; hard floors and other files' denies still apply.
- Answering an ask with "Always allow" writes a rule. The card shows the rules first (Kilo's arity pattern, such as `npm install *`, one per part that asked), and the user chooses whether they go in the workspace or the user file. It's offered only when saving rules would settle the ask: not for substitutions, `eval`, `bash -c`, commands that don't parse, known-dangerous commands, or hard floors.
- With no matching rule, Gemini's command tables decide first: known-safe read-only commands (including read-only git) run without asking, and known-dangerous ones (`rm -f`, `ln -s`, `find -exec`, …) always ask.

**Chained commands (R10.7).** tree-sitter-bash splits the command into its simple commands (joined by `&&`, `||`, `;`, `|`, or newlines). Each one must be allowed on its own. Command substitution (`$(…)`, backticks), `eval`, `bash -c`, and here-strings that feed a shell are always treated as ask.

**Reviewer auto-approval (R10.8, R10.12).** A `review`-role model gets the action, the recent context, and the policy. It returns `approve` or `deny` with a reason, and only for kinds the user has enabled. After N denials in a session (default 3), auto-approval turns off for the rest of that session.

Task 14.3 uses the existing reviewed native `permissions.yaml` settings, disabled by default with no enabled kinds. Deterministic classification admits bounded ordinary workspace files through built-in read/write/edit tools. Protected/configuration/executable paths, unsupported effects, network/MCP risk, and untrusted arguments cannot receive automatic approval. Safe shell commands retain their existing policy; explicit shell asks remain manual. The tool-free review call uses only the configured review chain, with local-only and local-pinned restrictions, bounded redacted context, strict output validation, and review-role usage attribution.

Migration 12 stores per-session denial counts, a sticky disabled flag, and immutable decision receipts. Approvals do not reset denials. Runtime-only approval tickets bind the call, action/file state, policy, context, and model/network authority; asynchronous hooks/checkpoints and final execution recheck those bindings. Receipts cannot restore authorization after restart. Hooks and human decisions retain their existing gates. Failure, timeout, cancellation, invalid output, stale authority, and unsupported risk fall back to user approval. See [permission review](../../../docs/permissions.md).

**Secrets:**

- **Secret references (R10.9, R10.13).** The model writes `$env:NAME` in commands and MCP arguments. The Core swaps in the value from the keychain or the environment at the moment the process starts. Transcripts keep the reference, never the value.
- **Redaction (R10.5).** Before tool output is added to the context, a detector replaces secrets with `[redacted:<type>]`. It uses gitleaks-style rules plus an entropy check on long tokens. It also redacts any value the Core itself substituted for a reference.

### Sandbox (R10.4)

| OS | Mechanism | Defaults |
|---|---|---|
| macOS | `sandbox-exec` with a generated Seatbelt profile | Read the whole system. Write only the workspace, its worktrees, temp, and tool caches. Network denied except through the egress proxy's allowlist |
| Linux | bubblewrap namespaces + Landlock for filesystem + seccomp to block `ptrace` and mounts | Same as macOS |
| Windows | Not available in the MVP | Approval prompts and hard floors still apply. The UI says the sandbox is off |
| Optional container | OpenSandbox or `apple/container` | For users who want VM or container isolation. A worktree is mounted in |

The same sandbox wraps agent shell commands, hook commands, background processes, stdio MCP servers (when the user sets "sandbox MCP servers"), and External Agent terminals.

**Egress proxy.** Network access from sandboxed processes goes through a local proxy that allows only listed hosts. Each allowed host is written to the egress audit log.

---

## Providers and catalog (R12)

**Provider support.** The `providers/` module builds on the stable AI SDK providers listed in the stack table, which cover every type in R12.1. On top of them it adds:

- a provider settings UI,
- keychain storage for credentials,
- `includeUsage: true` on every OpenAI-compatible provider, so streamed responses carry usage (R15.1, R15.12, R15.13),
- a tool-calling adapter for models with weak tool schemas. It uses message normalization rules ported from opencode and Cline, together with per-family prompt variants (R12.6).

**Catalog.** Mermaide owns its catalog. `catalog/models/*.yaml` in our repo is the source of truth. A maintainer tool can import new entries from public sources such as models.dev and vendor pricing pages, but every change is reviewed and committed by us. CI publishes it as `catalog.json` (signed) to our catalog URL, and bundles it into each release. `~/.mermaide/models.yaml` (user) is layered on top:

```yaml
models:
  deepseek/deepseek-v4-pro:
    price: { input: 0.66, output: 1.98, cacheRead: 0.066, currency: USD, per: 1M }
    schedule:                                   # time-of-day pricing (R12.3)
      - { tz: "Asia/Shanghai", from: "08:30", to: "00:30", multiplier: 2.0 }  # values maintained in catalog
    capabilities: { tools: true, vision: false, reasoning: [low, medium, high] }
  x-ai/grok-4.6:
    price: { input: 2, output: 6 }
    cliffs: [{ aboveInputTokens: 200000, scope: request, input: 4, output: 12 }]
  anthropic/claude-fable-5.1:
    price: { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 }
```

- **Updates.** The Core fetches Mermaide's signed catalog feed at startup, at most once a day, through the Egress service. The URL is configurable, so it can be self-hosted. It's skipped in local-only mode, and the bundled copy is used instead. The request sends no user data.
- **Price snapshots.** Every priced call stores the `price_snapshot_id` it used, so costs can be recomputed exactly later.

**Prompt caching (R12.4).**

- Anthropic: explicit `cache_control` breakpoints go after the static system prompt, after the tool schemas, and on the last user turn. The TTL is 5 minutes by default, and 1 hour when the session is idle between turns longer than the TTL.
- OpenAI, DeepSeek, Gemini, and Kimi: caching is automatic when the prefix stays stable, which the cache-stable prompt layout provides.
- Direct provider SDKs are preferred over gateways for Anthropic, so that `cache_control` isn't rewritten on the way.

**Retries and fallback (R12.5).** On a 429, 529, 5xx, or network error, the Core retries with exponential backoff and jitter (3 tries, honoring `retry-after`). After that it moves to the next model in the role's chain. The fallback is recorded as a router decision with reason `fallback:<error>`.

### Local-model measurement provenance (R12.11–R12.13, P1)

Task 15.5 extends the existing hardware/catalog recommendation with labels: measured here, measured on matching hardware, calibrated estimate, formula estimate, or unknown. Show the runtime, model, quantization, context length, and available memory assumptions. Keep decode throughput and time to first token distinct; unavailable measurements stay unknown.

An optional local benchmark stores its hardware/runtime/model/quantization/context identity. A change invalidates measured-here status. Failed or out-of-memory runs do not yield successful fit claims. Do not auto-download models or upload benchmark results. [llmfit](https://github.com/AlexsJones/llmfit) informs scoring and calibration; Mermaide keeps its catalog and does not embed the Rust TUI. Calibration consumes memory/GPU time, so it is an explicit user action.

The task15.5 implementation keeps fit/provenance in the catalog and local transport/calibration in providers. Authenticated local-model routes feed a native recommendation command shared by onboarding. CPU RAM, dedicated VRAM and unified memory are separate pools; missing quantization or hardware facts stay unknown. Source identity binds the selected context/backend, current catalog metadata and installed runtime/model content. Only an explicitly confirmed installed literal-loopback model can generate the bounded synthetic calibration, through direct Egress transport that retains auditing and policy. Ollama measured-here evidence additionally binds actual running context, CPU/full-GPU placement and an unchanged short loaded-instance lease. Failed/OOM attempts invalidate success evidence even if the runtime disappears. LM Studio supports native stateless calibration of an already-loaded exact-context instance; its missing verifiable engine/backend identity keeps reported metrics unverified and excludes them from reusable measured-here evidence. Metrics remain private machine-local data, outside conversation backups. See [local-model recommendations](../../../docs/local-models.md) for formulas, probes, limits and identity rules.

---

## Model roles and router (R13, R14)

### Roles config (`models.yaml`)

```yaml
roles:
  frontend: [moonshot/kimi-k3, openai/gpt-5.6-sol, alibaba/qwen3.8-max]
  backend:  [deepseek/deepseek-v4-pro, zai/glm-5.3, openai/gpt-5.6-sol, anthropic/claude-fable-5.1]
  spec:     [anthropic/claude-sonnet-5, google/gemini-3.1-pro, anthropic/claude-fable-5.1]
  review:   [anthropic/claude-sonnet-5, google/gemini-3.1-pro]
  research: [google/gemini-3.8-flash, anthropic/claude-sonnet-5]
  summarize:[deepseek/deepseek-v4.1-flash, google/gemini-3.8-flash, openai/gpt-5.6-luna]
  cheap:    [deepseek/deepseek-v4.1-flash, google/gemini-3.8-flash, openai/gpt-5.6-luna]
  escalation:[anthropic/claude-fable-5.1, openai/gpt-6-astra]
  default:  [anthropic/claude-sonnet-5]
roleGlobs:
  frontend: ["**/*.{tsx,jsx,css,scss,vue,svelte,astro,html}"]
  backend:  ["**/*.{go,rs,py,java,kt,sql}", "**/server/**", "**/api/**"]
routing: { auto: false, escalateAfterFailures: 2, maxFilesBeforeEscalate: 5, cacheAware: true }
```

- **Presets.** Balanced (the defaults above), Budget, Local-only, and Frontier ship in `catalog/presets/`. They are labeled as starting points, not as tested results (R13.5).
- **Only usable models.** Chains skip models without credentials, so every role resolves to something the user can call.

The catalog overlays each reviewed workspace role, glob list, and routing field on user settings. Workspace `models.yaml` becomes a configuration-review item containing only routing fields; provider definitions and credentials remain user-owned. An exact-content change immediately removes that workspace overlay until review. The roles API returns user chains separately from optional effective chains and source labels, so saving a user configuration cannot promote a workspace override globally. Settings displays the effective chains and their sources.

### Role resolution (R13.3)

Roles are resolved at task or session start, in this order of priority:

1. An explicit pin on the session.
2. A `_Role:` tag on the task.
3. The agent's `role`.
4. Globs matched against the task's candidate files: paths named in the task and design sections, or files from gortex's `smart_context` for the task text. A majority vote decides.
5. The decision service's task-role question (R47), only when auto routing is on and that decision point is enabled.
6. `default`.

Internal calls always use fixed roles: titles and commit messages use `cheap`, and compaction and summaries use `summarize` (R14.2).

### Selection (R14)

```
select(ctx):
  role   = ctx.pinnedRole ?? resolveRole(ctx)
  if ctx.pinnedModel: return ctx.pinnedModel                       # R13.4
  if ctx.taskPinned and not ctx.escalationRequested: return ctx.taskModel   # R14.7, R14.10 pin per task
  chain  = usable(roles[role])
  if not routing.auto: return first(chain)
  cands  = chain ∪ trustedCheaperFor(ctx.taskClass)               # R14.9, R14.11 scorecard
  for m in cands:
      est[m] = expectedCost(m, ctx.inputTokens, ctx.expectedOutput,
                            cacheReadable = (m == ctx.lastModel and ctx.cacheWarm),
                            cliff = catalog.cliff(m), tod = catalog.multiplierNow(m))
      if crossesCliff(m, ctx.inputTokens): prefer a usable non-cliff candidate    # R14.5
  # Existing safe compaction runs before dispatch; only validated reductions count.
  pick   = argmin over cands of est[m] / expectedSuccess(m, ctx.taskClass)
  if ctx.lastModel and pick != ctx.lastModel and not atCheckpoint(ctx):
      pick = ctx.lastModel                                          # R14.4, R14.7, R14.10
  record Decision{model: pick, reason, estCost: est[pick], alternatives}   # R14.6
  return pick
```

- **Task classes.** A class is `role × workflow × size bucket (S/M/L by expected files)`. Examples: `backend:task:M`, `frontend:bugfix:S`.
- **Checkpoints.** A checkpoint is the start of a task or subagent, a passing verification, or an accepted diff (R14.7, R14.10). Switching models anywhere else would throw away a warm cache and give inconsistent style.

The P0 implementation lives in `engine/src/router.ts`, with the catalog/provider adapter in `cli/src/model-routing.ts`. It uses a persisted state machine and the existing provider fallback and turn retry mechanisms. Migration 11 adds workspace routing state and decision tables. State and its decision commit together; durable reads remain authoritative after transaction rollback. Rebinding retains monotonic decision IDs, and storage rejects updates that change a decision's owner. Tool-journal reconciliation and persisted event IDs prevent lost or duplicate edit feedback after recovery. A resumed legacy turn without a durable model pin fails closed.

User pins remain separate from effective models. The engine resolves an effective model before prompt-family and context-budget construction; it does not turn an inferred choice into an explicit child-session pin. Task-runner bindings preserve inferred versus explicit choices and record actual attempt models. Ordinary chat shares verification history across user turns, with each new user turn a task boundary that resets file and edit counters. Changed effective chains refresh inferred choices at permitted checkpoints. Bound spec retries and subagent steps do not create boundaries. Failure requests escalation without certifying a checkpoint. Only confirmed verifier results and successful review actions report passing checks or accepted diffs; shell output text cannot certify them.

Existing turn APIs expose optional routing decisions, and the chat reply's Model details disclosure shows the actual model, reason, alternatives, and nullable estimated cost. Role-first estimates use uncached input and expected output at current catalog rates. Auto estimates account for observed same-model prefix warmth and candidate-specific output limits, and show task class and estimated success. Unknown prices or separately priced reasoning remain unknown. Telemetry uses each primary call's recorded role; internal calls retain fixed roles. Local-only preflight consults Egress for configured endpoints and records denied endpoints with their port. Egress still controls every actual connection.
- **Escalation (R14.3, R14.8).** Any of these raise `escalationRequested`, and the next checkpoint moves up the role chain, then into `escalation`:
  - two verification failures on the same subtask,
  - the same file edited more than three times while the task makes no progress (no new passing checks and no todo items completed),
  - the task growing past `maxFilesBeforeEscalate` files.

  The decision log records the trigger.
- **Scorecard (R14.9, R14.11).**
  - For each `(model, taskClass)` the Router stores: attempts, verification passes, overrides (a stronger model or the user rejected the result), and agreements.
  - Agreement is measured on a sample. The default is 10% of tasks in a class where a cheaper model is a candidate. On those, a stronger `review`-role model judges whether it accepts the cheaper model's diff.
  - A cheaper model becomes a trusted candidate for a class only when the Wilson lower bound of its agreement rate (95% confidence) is at least 0.85, with at least 20 samples.
  - These settings are configurable, and sampling costs are labeled in telemetry.
Task 13.1 adds metadata-only scorecard observations in migration 15, with atomic one-time review claims and idempotent verification/rejection events. Completed agreements use the standard two-sided 95% Wilson lower endpoint. Confidence settings can tighten the 20-sample/0.85 floors. Expected success is `(passes + 1) / (verified + 2)` when verified observations exist, otherwise 1. Configured role-chain entries remain explicit candidate authorization; cross-role additions require exact-class trust and a known lower cold cost. Pending escalation takes priority over optimization and returns an out-of-chain model to its configured role chain first.

The runtime estimates actual admitted candidate prompts before selection, then checks the final post-compaction request and every fallback destination before dispatch. Cached-prefix evidence contains hashes and token estimates, expires conservatively after observed cache TTL, and is scoped to session/model/provider configuration. Age starts no later than primary request dispatch; mixed-TTL evidence expires after five minutes, and only wholly established one-hour writes retain a one-hour estimate. Restart treats caches as cold. Unknown cache splits use the highest declared input/write rate as a conservative cold estimate; unknown separately priced reasoning leaves the estimate unknown. Hypothetical compaction savings never authorize an oversized request.

Sample selection is deterministic per source observation and independent of its verification result. A configured stronger review-role model judges a bounded redacted diff with no tools and strict boolean JSON. Only single-model turns with complete admitted text diffs qualify. Diffs bind immutable checkpoint bytes to the exact synchronous tool-output fingerprints; later edits, accepted review bases or lost process-local provenance cannot establish agreement. No raw source or reviewer text enters the scorecard. Current user settings are reloaded across Cores. Configuration, applicable budget revisions and source identity are rechecked after budget admission and before storing agreement; stale or malformed results cannot create trust. A claimed, failed or interrupted sample never replays. Samples use step -11, the review budget role and `routing-review:<turn ID>` telemetry attribution, retaining spec/task ownership. They grant no permissions or checkpoint authority. Maintenance waits for active samples; shutdown aborts and awaits them.

Native **Configure Auto Routing…** and **Show Router Scorecard** commands use authenticated GET/PUT `/mermaide/v1/routing`. Configuration distinguishes user settings from reviewed workspace overrides, requires an inspected user-file revision, and serializes cooperating routing/role writers across Cores. Saves retain other YAML content and comments. The scorecard is read-only and reports the 1,000-group display limit. Enabling auto routing discloses potential sampling charges; setting the sample rate to zero disables extra reviews.

- **Where decisions show up.** In the turn's details (R13.4, R14.6): the chosen model, the reason code (`pinned`, `task-pin`, `role-first`, `cheapest-expected`, `cache-keep`, `cliff-avoid`, `escalation:<trigger>`, `fallback:<error>`), the estimated cost, and the alternatives considered.

---

## Telemetry, usage, and budgets (R15)

### Capture

At every model call finish, the model-call pipeline builds a `UsageRecord` from the provider's own usage data:

| Provider | Fields read (raw values kept in `raw_usage` JSON) |
|---|---|
| Anthropic | `input_tokens`, `output_tokens`, `cache_creation_input_tokens` (split by TTL where reported), `cache_read_input_tokens` |
| OpenAI (Responses and Chat) | `input_tokens` / `prompt_tokens`, `output_tokens` / `completion_tokens`, `*_tokens_details.cached_tokens`, `output_tokens_details.reasoning_tokens` |
| OpenRouter | The same, plus the reported `cost` (stored as `provider_cost` for cross-checking) |
| Gemini | `promptTokenCount`, `candidatesTokenCount`, `cachedContentTokenCount`, `thoughtsTokenCount` |
| OpenAI-compatible (DeepSeek, Kimi, GLM, Qwen, xAI) | OpenAI fields and vendor cache fields (for example DeepSeek `prompt_cache_hit_tokens`) |
| Ollama and LM Studio | `prompt_eval_count`, `eval_count`. The cost is 0 unless the user sets an electricity or hardware rate |
| External Agents | ACP-reported usage, stored with `source = 'agent-reported'` (R22.5, R22.16) |

- **Usage provenance (R15.1, R15.12, R15.13).** Provider usage is recorded without substituting estimates. Missing required usage stays `NULL`; a documented non-applicable category may be zero. Missing prices make cost unknown. Aggregates display the known subtotal as a lower bound when any contributing call is incomplete. Pre-call estimates and provider-reported charges remain separate from catalog-computed costs.
- **Input tokens exclude cache tokens.** The normalizer makes `input` mean uncached input for every provider. It follows each provider's documented semantics, and each provider has a test against a recorded response.

### Storage (`~/.mermaide/data/telemetry.db`)

```mermaid
erDiagram
  LLM_CALL {
    text id PK
    int ts_ms
    text session_id
    text agent_run_id
    text spec_id
    text task_id
    text role
    text provider
    text model
    int input_tokens
    int output_tokens
    int cache_write_5m
    int cache_write_1h
    int cache_read_tokens
    int reasoning_tokens
    int latency_ms
    real cost_usd
    real provider_cost_usd
    text price_snapshot_id FK
    text source
    text raw_usage
    text files_touched
  }
  PRICE_SNAPSHOT {
    text id PK
    text model
    text prices_json
    int captured_ms
  }
  ROUTER_DECISION {
    text id PK
    text llm_call_id FK
    text reason
    real est_cost_usd
    text alternatives_json
  }
  SCORECARD {
    text model PK
    text task_class PK
    int attempts
    int passes
    int overrides
    int agree
    int samples
  }
  BUDGET {
    text id PK
    text scope
    text scope_ref
    real limit_usd
    text period
  }
  BUDGET_EVENT {
    text id PK
    text budget_id FK
    int ts_ms
    text kind
    real spent_usd
  }
  RECONCILIATION {
    text id PK
    text provider
    text period
    real computed_usd
    real billed_usd
    real diff_pct
  }
  LLM_CALL ||--o| ROUTER_DECISION : "decided by"
  PRICE_SNAPSHOT ||--o{ LLM_CALL : prices
  BUDGET ||--o{ BUDGET_EVENT : emits
```

### Cost

```
cost = input_tokens      × p.input
     + output_tokens     × p.output          (reasoning tokens are billed as output unless the catalog says otherwise)
     + cache_read_tokens × p.cacheRead
     + cache_write_5m    × p.cacheWrite5m
     + cache_write_1h    × p.cacheWrite1h
```

- Every price here is first adjusted by the time-of-day multiplier and, when the request crosses a cliff, by the cliff pricing, applied to the whole request as the catalog specifies.
- Cache writes and reads are separate line items in every breakdown (R15.3, R15.14).
- Rollups for turn, session, spec, task, model, role, and day are SQL views. Receipts are computed when a task or spec completes (R15.4).

### Budgets (R15.7)

- **Scopes.** Session, spec, day, or month, with a limit in USD.
- **Checking before a call.** The projected cost is `estimatedInput × price + p90(output tokens for this role over the last 50 calls) × price`.
  - Projected spend past 80% sends one warning event.
  - Projected spend past 100% pauses the call before sending it. An attention card offers "Raise limit", "Allow this call", "Switch to a cheaper role", or "Stop".
- **Parallel sessions.** They reserve the conservative amount against shared budgets atomically in SQLite, so two sessions cannot both consume the same available funds.

Task 13.2 keeps the p90 forecast separate from a conservative admission reservation. The reservation uses the catalog input bound, maximum configured rates across cliffs and schedules, and an enforced output cap. Integer nano-USD accounting rounds reservations up and limits down; complete costs round to that precision, while incomplete subtotals round down. Missing prices or bounds require a user decision, and uncertain dispatched calls retain their reservation. Actual charges above a bound are recorded rather than clipped.

The shared telemetry database stores limit revisions, calendar timezones, attempt identity, session ancestry, allocations, warning receipts and settlement state. Session limits include child agents; spec limits use inherited spec attribution. Existing usage is included, and startup restores historical session ancestry. Day/month periods use the limit's persisted timezone. A tracked call stays allocated to its admission period even if its receipt arrives in the next period. Linked receipts are excluded from historical spend for that limit across all periods. New limits cannot retract requests that were already sent.

Each reservation records a unique ledger owner and PID. Startup, status reads, and admission recover dead owners' dispatched calls as unresolved while retaining funds. Live owners and inconclusive liveness probes keep their reservations active. Telemetry migration 3 adds ownership without changing earlier migrations.

Usage exposes configuration and separate known-spend, reserved and unresolved amounts through authenticated budget routes. The attention card shows every applicable limit's identity, target, revision, period, known spend, reservations, and unresolved count. Raise requires a numeric USD amount and identifies the one limit it changes; allow-once binds the attempt and the displayed set of reviewed revisions. A cheaper-role answer stops the current call and queues the configured cheap role for the next ordinary-turn boundary, rebuilding its prompt there. Explicit pins and active spec/subagent run locks remain enforced. The queue is runtime-scoped. An unreadable ledger blocks provider requests while allowing Core to start; tool permissions remain independent. See [budget behavior and limits](../../../docs/budgets-and-pairing.md).

**Cache hit rate (R15.6, R15.16).** Per session, `cache_read / (cache_read + input + cache_write)` over the last 20 calls. Below 0.5, a warning links to the reason: prefix churn (which prompt section changed), TTL expiry (the idle gap), or model switches.

**Cost preview (R15.11, P1).** Before "Run all" on a spec, the Core estimates each task's input and output tokens from its size class. Each class uses the median of the scorecard's past tasks, or a conservative default when fewer than 10 exist. That's multiplied by the price of the first usable model in the task's role chain, plus a p90 retry allowance. The IDE shows a range (p50 to p90) with a breakdown per task, and afterwards shows estimate vs actual.

**Export (R15.8).** CSV of `llm_call` joined with names. An optional OTLP exporter (off by default) sends metrics that follow the GenAI semantic conventions to an endpoint the user sets.

**Reconciliation (R15.9, R15.17, P1).** Import a provider billing export: Anthropic and OpenAI usage/cost CSV or their admin usage APIs with a user-supplied admin key, or OpenRouter's activity export. Totals are compared per model and day, and any difference above 2% is flagged along with the calls that caused it.

Task 13.3 uses bounded CSV imports with explicit format, provider, UTC period, column mapping and all-store/workspace scope. Date-less summaries compare the confirmed whole period; absent model columns compare provider totals. Estimated activity remains inconclusive. Missing usage/prices preserve unknown amounts. An immutable metadata-only receipt binds source, provider configuration and matching ledger rows; stale previews are refused and repeated confirmation is idempotent. Aggregate bills do not rewrite call usage or settle uncertain budget reservations. Telemetry migration 5 adds receipts, account observations and workspace settings without changing earlier migrations.

Balance refresh is manual, uses fixed adapter paths on the configured provider origin, refuses redirects and passes through Egress. Timestamped balances retain currency and expire after five minutes. Rate-limit observations bind actual credentials and provider/model configuration; expired or malformed counters are unknown. Fresh headroom below 10% becomes a last choice at existing clean boundaries, preserving pins, active edits and escalation. Only project-token counters share across models with the same provider principal.

The Usage panel contains CSV selection/paste, mapping, approval, receipt history, account observations and collector controls behind narrow route grants. Optional OTLP consent is revision-bound and off by default. Cumulative workspace snapshots use numeric protobuf JSON enums, string nanosecond timestamps, inclusive GenAI token counters and separate subset/distribution metrics, pinned to convention commit `aa3b7f4394245fec260013898049780975a407a4`. Known cost and incomplete-call counts remain separate. Exports include provider/model names and an anonymous workspace resource ID, but no prompts, recorded file paths, session/call IDs, raw usage or CSV. Egress applies proxy/local-only/audit rules; collector changes/disable, maintenance and shutdown cancel or refuse work. Bounded snapshots, one active export and no delta retry queue limit resources. See [billing and metrics behavior](../../../docs/billing-and-metrics.md).


---

## Context engine (R17)

### gortex integration

- **Supervision.** The Core runs the bundled `mermaide-graph daemon start --http-addr 127.0.0.1:<port> --http-auth-token <random>`, with its data dir under `~/.mermaide/data/graph`, and restarts it with backoff if it dies.
- **Changes in our fork.** Its telemetry code and the `init` and `install` commands (which rewrite other tools' config) are removed.
- **Naming.** This section says "gortex" for its tools and APIs because the fork keeps upstream's MCP tool names.
- **Registration.** gortex is registered as an internal MCP server over Streamable HTTP (`/mcp`), with a narrowed tool profile to keep schemas small:
  - **Always on:** `smart_context`, `search_symbols`, `find_usages`, `get_callers`, `get_dependents`, `explain_change_impact`, `verify_change`, `find_files`.
  - **On demand through `tools_search`:** everything else.
- **Tracked repos.** The workspace folders and every Mermaide worktree. gortex picks the right view for each session from the session's `cwd` (R17.7, R17.12).
- **Unsaved buffers (R17.7, R17.12).** The extension sends each dirty buffer, debounced by 300 ms, to `PUT /mermaide/v1/editor/buffers`. The Core forwards it with `overlay_push` for every active session, including `base_sha` so gortex can detect drift. The overlay is removed when the buffer is saved or closed. Each session is bound with `overlay_register` and cleaned up with `overlay_drop`.
- **Fallback.** If gortex is unavailable, its tools report "unavailable" and the agent falls back to `grep`, `glob`, and LSP tools. There are no hard failures.
- **Reuse elsewhere.** The review agent uses `get_pr_impact` and `pr_risk` (R25). The scanner uses `audit_agent_config` (R26). The telemetry view shows the output of `gortex savings`.

### Compaction (R17.2)

- **When.** It runs when `input_tokens + expected_output` reaches 85% of the model's context window, or earlier if the next call would cross a price cliff (R14.5).
- **Order.** First the `PreCompact` hooks run, then the compaction prompt with a `summarize`-role model.
- **What's kept verbatim:** the current spec task and its requirement IDs, the todo list, the files touched with their last diff hunks, unresolved errors, and user instructions from this session.

### Compaction validation (R17.13–R17.16, P0)

Task 6.5 extends the structured-summary survival contract in best-of A4. Merge the newly compacted span into the existing summary rather than stacking summaries. Keep authoritative permission/task state outside model-authored content. Summarized tool output remains untrusted and cannot grant permission.

Each candidate has a receipt with source span IDs, protected-state version, before/after token counts, retained artifact/output IDs, and validation result. Reject malformed, growing, or state-losing replacements. Preserve the original on failure, including messages received during compaction. Commit the candidate only against the same protected state version. Original outputs remain queryable under their existing IDs within the session's retention policy.

The production implementation stores one replacement head and append-only receipts in SQLite migration 10, retaining the original message rows. A commit checks the head revision, visible source-prefix hash, protected-state version, cancellation, and reduction in the estimated complete request size. User input received during summarization stays in the tail or invalidates the candidate. Pending steering reaches the primary model before it can propose tools. UserPromptSubmit-blocked and queued prompts do not become delivered constraints through compaction.

The host constructs the protected state from canonical stores and injects it separately from the untrusted narrative. A summary cannot approve a tool or complete a task. The summarize role retains the system prefix, respects local-session routing, and uses bounded transcript batches when its window is smaller than the source span. Missing model budgets, excessive protected state, and invalid or growing summaries preserve the original. Migration upgrades retain the existing automatic database backup for recovery with an older binary.

Acceptance uses at least three consecutive compactions. Assert exact task IDs, user prohibitions, pending approvals, changed/read-only file distinctions, unresolved errors, intact tool-call/result pairing, and artifact retrieval. Probe whether the agent can continue the task without rediscovering the lost state. Measure total task tokens and file re-reads alongside verified completion; summary size alone is not the success metric.

The [Context Engineering collection](https://github.com/muratcankoylan/Agent-Skills-for-Context-Engineering/tree/main/skills/context-compression) informs retention probes and artifact trails. Use focused fixtures rather than loading the whole collection into the base prompt. Receipts and validation cost tokens and storage; keep the existing trigger policy until comparative evidence supports a change.

### Large tool output (R17.3)

Tool output over the cap is written in full to `tool-output/`. The `output_query` tool runs literal grep, head/tail, or a bounded property/index JSON path over a stored output by its session-scoped ID. The model gets a preview (default: the first 2k tokens and the last 500) plus the output ID. Storage retains redacted bytes in private immutable files. Queries recheck known source paths and fresh admission rules. Outputs with unknown provenance require matching complete rule identities captured before and after execution; changed rules deny retrieval. Query size and scan limits fail closed. Archive failure retains the full redacted conversation result and emits a notice.

The chat header shows the approximate last assembled request against the known model window, including the output reserve and compaction threshold. Its expandable breakdown distinguishes prompt-layer and individual-section overhead from whole-request usage. Unknown windows remain explicit.

**Compression (P1).** For JSON, logs, and test output, the Core compresses before sending: it deduplicates repeated lines, folds stack traces, and keeps failing test blocks. The original stays reachable through `output_query`. headroom's approach is the reference, and it can plug in as an optional compressor with its telemetry forced off.

### Attachments (R17.5, R17.10, P1)

- PDFs are converted to Markdown locally with pdf-inspector (WASM, MIT). Scanned pages are marked "image only" and passed as images to vision models.
- DOCX, PPTX, and XLSX are converted by a small TypeScript converter (mammoth for DOCX, and the OOXML parts read directly for PPTX and XLSX).
- Hidden text, zero-width characters, and white-on-white runs are removed and logged as `sanitized: n spans` (R17.5, R17.10).
- Conversion runs locally in the sandbox with CPU/time, memory, and output limits (R17.17). Network and converter plugins are disabled; extracted text remains untrusted. Failures identify unsupported or failed conversion without cloud fallback.
- [MarkItDown](https://github.com/microsoft/markitdown) is an optional adapter candidate only if format fixtures demonstrate a gap in the default converters. It is not a new required Python runtime. Task 9.5 owns the decision and malformed-document/resource-limit tests.

### Graphify (R17.4)

If `graphify-out/` exists, a built-in steering item tells the model to use `GRAPH_REPORT.md` and `graph.json` for structural questions and to read the live file before editing. graphify is also offered as an optional pearl.

---

## Reliable edit application (R33)

The edit tool follows opencode's replacer-chain approach with authored TypeScript and an explicit policy:

1. **Order.** Exact (`SimpleReplacer`), then line-trimmed, whitespace-normalized, indentation-flexible, escape-normalized, trimmed-boundary, and finally the fuzzy matchers (`BlockAnchorReplacer`, `ContextAwareReplacer`). The fuzzy matchers are allowed only above a similarity threshold (default 0.9, normalized Levenshtein over the block), and each attempt is recorded.
2. **Uniqueness.** A match is accepted only when exactly one candidate is found at the first layer that matches. If there are several, or none, the edit is rejected (R33.2, R33.10). The error lists the three nearest candidates, with line numbers and their similarity scores. `replaceAll` is the only way to change more than one occurrence.
3. **Whole-file writes (R33.3).** `write` on an existing file larger than `maxRewriteTokens` (default 10k) is rejected, with a message telling the model to use `edit` or `apply_patch`.
4. **Fast apply (R33.4, P1).** When a fast-apply provider (Morph or Relace) is configured and the target file is over 400 lines, the model's edit (a snippet with "… existing code …" markers) is merged by the fast-apply model. The merged file is then checked against the snippet: every added line must be present, and nothing outside the changed region may change.
5. **Diagnostics (R33.5).** After an edit, the engine collects LSP diagnostics (forwarded from Code-OSS in the IDE, or from the `lsp/` client in the CLI and daemon). It compares them against the diagnostics before the edit and returns only the new errors.
6. **Regression gate (R33.6, R33.11).** `evals/edit/` holds real edit cases: model output, original file, and expected result. They come from Mermaide sessions (with the user's consent) and from public datasets. CI reports the first-pass success rate, and a release fails on any decrease against the reviewed baseline. The initial pre-v1 baseline contains 34 cases: 25 pinned Codex scenarios, one authored atomic-failure case, and eight search/replace cases. Corpus or baseline changes require review. `npm run check`, manual CI, and packaging run `npm run eval:edit -- --gate` before release archives are produced.

The shared edit workspace records admitted full-file reads per session. It rechecks expected hashes, policy, canonical paths, and file identity before mutation. Multi-file patches validate all hunks and staged diagnostics first, then stage and verify writes. A write failure rolls back files still owned by that transaction and preserves concurrent foreign changes. This does not provide crash recovery or atomic visibility across files to external readers.

The initial implementation rejects non-UTF-8 and oversized edit targets. JSON syntax validation is built in; other languages use available Core language servers with temporary document content and restoration. Missing servers, diagnostic timeouts, and servers without matching document-version diagnostics are reported as unverified. Per-file serialization retains the prior language-server document through validation and restoration. `MERMAIDE_EDIT_FIXER_MODEL` enables a bounded advisory model call only after a missing match. Its suggestion never writes automatically and cannot bypass stale reads, exclusions, ambiguity, or syntax checks.

---

## Background processes (R36)

The engine's process manager, built on node-pty, gives agents `process_start`, `process_list`, `process_output`, and `process_stop` (R36.1).

- **IDE view (R36.2, R36.6).** A Processes tree shows each process's command, PID, how long it's run, the ports it's listening on (from the OS port table), and its output tail. Actions are Stop and Open output.
- **Session end (R36.3).** The explicit End Session action aborts active turns and stops the session's processes unless the user marked them `keep`. A completed turn leaves background processes running. Session history remains resumable. Core shutdown stops all processes, including kept processes.
- **Timeout (R36.4).** `mermaide.shell.defaultTimeoutSec` defaults to 120 seconds. Per-call overrides are capped at 600 seconds. Keep does not remove this timeout.
- **Shell profile (R36.5).** The extension resolves the configured terminal shell and profile arguments and passes them to the Core for both shell calls and background processes. Process launch uses the existing sandbox, secret-reference resolution, redaction, and session ownership checks.

---

## Parallel work and worktrees (R21)

The snapshot package's `worktree/` module creates worktrees under `<data>/worktrees/<canonical-repo-hash>/<task-slug>`, on branch `mermaide/<spec>/<task>`. A private durable registry owns directories, branches, FIFO queue positions, port claims, and merge receipts. Preparation starts from committed HEAD and never copies dirty or untracked source-workspace files. Initial metadata support covers a normal repository root with its own `.git` directory and its attested managed worktrees.

- **Ports (R21.1, R21.4).** Each worktree gets a ten-port block, starting at the configured base and skipping managed or occupied blocks after bounded IPv4/IPv6 probes. They're exported as `PORT` and `MERMAIDE_PORT_BASE`. Confirmed `project.json` maps extra named ports to `MERMAIDE_PORT_<NAME>` offsets within the block; ambiguous or reserved names are refused. Probing cannot prevent an unrelated later listener.
- **Merge (R21.2).** When the task is done, the IDE shows the diff of the branch against its base.
  - "Merge" does a local merge or squash into the current branch.
  - Conflicts are found beforehand with `git merge-tree` and shown on the card, together with the other tasks that touched the same files.
  - The worktree is deleted after merging, or kept on request. Active workers, extra files, changed source state, or uncertain ownership retain it with a reason. Cleanup never forces removal.
  - A read-only native review document includes tracked and new changes, binary flags, conflicts, and sibling overlaps. Merge or squash requires explicit confirmation of its exact hash. Core recomputes source and destination heads, trees, indexes, branch, and review content; changed state requires another review. The destination must be clean and Core holds its mutation pause through the operation.
  - Preview uses private objects and an index. Task and destination branch refs must be direct, with another directness check under the prepared HEAD/ref locks. Branch creation and removal use no-dereference compare-and-swap. Approved commits use Mermaide's local identity and an index lease. Source alignment and cleanup hold the worktree's normal Core ownership lock. Interrupted operations retain recovery state and never automatically replay a merge. Filesystem checkout is not crash-atomic.
- **Concurrency.** A configurable limit (default 3). Queued tasks wait persistently; marking a task ready for review releases capacity. The board presents this queue and dispatches explicitly independent tasks when their user-opened worktree Cores pass their own review gates.

Authenticated workspace-scoped `/mermaide/v1/worktrees` routes provide inventory, preparation, settings, completion, review, merge, and removal. Native commands open its folder or an idle terminal with assigned ports, review exact changes, and request merge or squash. Resource-free failed setup can be cancelled and retried; partial resources stay retained. Worktree creation grants no configuration trust. No webview receives these mutation routes, and these operations make no provider calls. The [worktree guide](../../../docs/worktrees.md) describes recovery and supported Git boundaries, including disabled external diff ordering files. Portable data archives omit this machine-local execution state and project files, while ordinary Storage inventory still counts their usage.

### Worker activity (R21.5–R21.6)

Task 11.2 shows explicit tool/progress events and the current operation on each worker card. A known long-running tool differs from a worker with no progress signal. Emit one inactivity notification per stall episode, then rearm only after progress resumes. A stall signal never proves success or authorizes automatic replay of a tool. [jcode](https://github.com/1jehuang/jcode) informs watchdog tests; Mermaide retains isolated worktrees and its own telemetry defaults.

The detector keeps bounded tool IDs, safe operation names and timestamps, with a 60-second default. Snapshot polling and reconnecting the same turn do not rearm an inactivity episode. Running tools and explicit permission, question, budget and verification waits suppress silence alerts, including waits before the first turn. `getSpecRun` can include metadata-only active tool records with Core IDs and current statuses, so a completed parallel tool disappears without waiting for its batch. Disconnects remain unknown. Metadata-only board invalidations and stall events feed the panel; native alerts respect opt-out, focus, current Core epoch, fresh card state and replay/reset boundaries. Prompts, tool arguments/output and attachment credentials are not board data. A cancellation-pending record survives release failures and restart until its queue claim or capacity has been released. Task checkboxes and independence confirmation remain bound to their selected source through refresh.

---

## External agents and platform interop (R22)

### ACP agent mode (R22.1)

`mermaide acp` is the engine's ACP adapter, built on `@agentclientprotocol/sdk`. Its session mapping is ported from opencode. On top of the standard protocol it has:

- **Modes.** `session/set_mode` exposes Mermaide's workflows: `vibe`, `plan`, `spec`, and `bugfix`.
- **Usage.** Token usage is reported in session updates. A known context window produces `usage_update`; otherwise `session_info_update` carries namespaced `mermaide/usage` metadata. Unknown token categories stay null; the adapter does not invent a window or exact price.

The adapter uses the existing authenticated HTTP/SSE client, with one canonical launch workspace. It supports session creation, list, load/replay, resume, close, cancellation, and the `workflow` configuration option. Workflow commands run through Core and can create a new phase session; a private per-workspace binding preserves the ACP identity across reconnects. Returning to Vibe uses the shared `new` command so build replies cannot overwrite a workflow phase document. An explicit session close ends its Core runtime; disconnecting an attached adapter preserves the Core process. Core remains authoritative for permissions, configuration review, files, and checkpoints. The adapter supports text and resource links, and rejects client MCP servers, additional roots, and embedded resource payloads. Fixed attention choices use explicit client decisions; free-text attention currently requires Mermaide. See [ACP setup and verification limits](../../../docs/acp.md).

Zed and JetBrains add it as a custom agent server. Any ACP client can use it the same way.

**Kiro Crew as a client (R22.9, P2, optional).** The reviewed Crew 0.13.0 build has no dedicated `mermaide` backend. Its `OPENCODE_BIN` override enforces OpenCode-specific version and config checks, so pointing it at Mermaide is unsupported. A [dedicated backend contribution proposal](../../../docs/superpowers/plans/2026-11-09-crew-backend-contribution.md) is prepared locally. Publication, implementation and upstream acceptance remain pending. No Mermaide feature depends on them.

### ACP client (R22.2, R22.10, R22.11, R22.12, R22.13, R22.3, R22.4, R22.14, R22.15, R22.5, R22.16, R22.6, R22.17)

```mermaid
sequenceDiagram
  actor U as User
  participant X as Extension
  participant C as Agent Core external module
  participant A as External agent over ACP stdio
  U->>X: New session with Claude Code
  X->>C: Select external agent, create regular session
  U->>X: prompt
  X->>C: prompt
  C->>C: snapshot the turn, UserPromptSubmit hooks
  C->>A: spawn adapter, initialize with fs and terminal capabilities
  C->>A: session/new with cwd and no delegated MCP credentials
  C->>A: session/prompt
  A-->>C: session/update messages, tool calls, plan
  C-->>X: mapped to Mermaide message parts over SSE
  A->>C: fs/write_text_file
  C->>C: PreToolUse hooks, permission check, write, PostToolUse hooks
  C-->>A: ok or error
  A->>C: terminal/create
  C->>C: permission check per segment, sandboxed spawn
  A->>C: session/request_permission
  C->>X: attention card unless a rule decides
  X-->>C: user decision
  C-->>A: permission outcome
  A-->>C: prompt response with stop reason
  C->>C: diff snapshot against disk for the Changes view
```

- **Registry and install (R22.2, R22.10, R22.11, R22.12, R22.13).** The Core reads Mermaide's own curated list, `registry/external-agents.json`, which we publish. If the user opts in, it also reads the public ACP registry. Both are cached for a day and fetched through Egress. The user can also add any ACP agent by command, for example Hermes if it has an ACP adapter, or any other agent CLI. It installs an agent from its declared distribution (npx or uvx package, or a binary archive) into `<dataDir>/external-agents/installs/<id>/`, and checks the checksum when the registry gives one.
  - The curated list: Claude Code (Anthropic's ACP adapter), Codex (`codex-acp`), Cursor Agent, Gemini CLI, Kiro CLI (`kiro-cli acp`), OpenCode, and goose.
- **Same UI (R22.3).**
  - `session/update` content is mapped to Mermaide message parts: agent message chunks become text, thoughts become reasoning, tool calls become tool parts, and plans become todo lists. It renders in the same chat.
  - Edits made through `fs/write_text_file` go through hooks, permissions, snapshots, and review.
  - Edits an agent makes directly on disk still show up in the Changes view, because the turn is snapshotted before and diffed after.
  - The agent's own processes can't be mediated. The client requires an available Mermaide sandbox on macOS and Linux, with network access restricted to reviewed API hosts. It fails closed when the sandbox or complete exclusion admission is unavailable.
- **Client-core execution (task 12.1).** Native controls select a virtual `external/<id>` model in a regular supervised session. The adapter pauses an ACP callback at a native tool boundary and answers only after Core journals the result. Hooks receive the native operation identity and input. Full redacted callback results remain separate from abbreviated chat output and hook feedback. Unclassified callbacks preserve the unknown-action policy decision. File reads share Core's edit proof. Terminal handles and callback tokens are bound to their turn. Tool reports use tool parts and plans use the existing todo store. No native provider or title-generation request executes an external turn.
  - The process lease ends at each turn boundary, including failure and cancellation. Steering and Stop-hook feedback can continue the current turn without being mistaken for restart replay. The next turn reconstructs admitted history in a fresh ACP session. Core journals an execution receipt before launch, then records the guardian PID before releasing its startup configuration. The guardian stops the process group when Core exits. Startup recovery waits for process closure, captures direct edits and cancels pending attention before generic turn recovery. An unconfirmed cleanup or snapshot produces an explicit manual-review interruption. Restart never replays an interrupted external action. Core waits for process cleanup before capturing direct edits, emits the completed audit event needed for safe rejection, and cancels stale permission cards without attributing the stop to the user.
  - Core's internal data, including shadow snapshots, is denied to the process; its data directory is read-only. Callback admission is rechecked, and a changed exclusion or permission identity stops the lease. Host overrides require explicit native review and stop existing leases before applying. Public metadata cannot widen network access.
  - Public cache refresh, managed installation and metadata-only listing share Egress. SQLite locks serialize installation and settings writes across Core processes. Installation activates a complete private receipt, verifies supplied checksums and rejects unsafe archives. ZIP entry and aggregate-size limits are checked before excess entries are decompressed. npm lifecycle scripts, Python source builds and automatic interpreter downloads are disabled. Python environments activate at their final path to preserve their interpreter paths. Their standard interpreter links may resolve outside the installation only when the receipt seals the executable Python target and its bytes. Other escaping links are rejected. Immutable installed identities require a separate removal/reinstall flow rather than silent replacement.
  - The client supports the build and `spec-task-exec` agents and bounded text files. Image prompts, effort controls and terminal environment overrides are refused. Task 12.2 adds the agent-owned authentication, reported usage and verified spec dispatch described below. Live account and billing checks remain separate evidence. See [external-agent operations and limits](../../../docs/external-agents.md).
- **Local servers (task 12.2).** A separate per-agent host setting is off by default. On macOS, its native confirmation discloses access to this machine's services and listeners reachable from the LAN. Seatbelt cannot restrict ephemeral listeners to loopback alone. The opt-in preserves credential, Core-data and external-internet restrictions and changes the lease admission identity. Other platforms refuse it until verified. Registry metadata cannot self-grant it. OpenCode 2.2.5 requires this opt-in for its private HTTP backend.
- **Auth (R22.4, R22.14, R22.15).** Auth goes through ACP `authenticate` in the agent's own UI flow. The Core never reads or stores the agent's credentials, and removes `*_API_KEY` values it owns from the environment the agent is spawned with, so the user doesn't get billed on the wrong key without noticing. A fixed-choice Core card precedes first execution and explains that the vendor's terms decide whether a subscription covers a third-party client. Acknowledgement is versioned and bound to the selected source fingerprint, rechecked before launch. Custom commands additionally bind the resolved executable path and bytes and an explicit supported interpreter entry script. A replacement during notice display cannot inherit acknowledgement. Managed installations retain complete-tree validation. It does not accept vendor legal terms. An `auth_required` session error offers only advertised agent-owned methods through fixed choices, with no credential input. Terminal authentication is not advertised. Remote authentication bodies are discarded. Browser and storage requirements remain constrained by the sandbox; unsupported login flows require the vendor's own client setup.
- **Usage (R22.5, R22.16).** Usage reported over ACP is written to `llm_call` with `source = 'agent-reported'`. The pinned SDK's cumulative token counters and cumulative session cost updates become per-prompt deltas. Missing values remain null. Backwards cumulative reports retain prior high-water baselines. Each started prompt finalizes usage on success, failure and cancellation. Arbitrary metadata is discarded. Non-USD amounts retain their currency without conversion. Catalog prices and price snapshots are never inferred for an external account. If the agent reports nothing, chat shows "cost: not reported by agent". Usage labels identify agent reports, and CSV retains the source.
- **Dispatching spec tasks (R22.6, R22.17).** "Run with…" on a task starts an External Agent session with the same task context in its first prompt. TaskRunner pins `external/<id>` in a supervised `spec-task-exec` session and retains approval hashes, task hooks, verifier commands and retries. Rejected or incomplete review of any turn that changed files blocks task completion. A retry without new edits does not require a new review of already approved edits. Receipts persist `external:<id>` rather than rewriting the executor as Mermaide. The native command opens the task session for its attention cards.

### Kiro Crew bridge (R22.7, R22.18, P2, optional)

This is an optional connection for users who already run Kiro Crew. Mermaide's own always-on workspace (R44) provides the same capabilities natively.

Task 19.7 uses `core/packages/cli/src/crew/` for an explicitly consented workspace connection, default off. It supports the reviewed Crew 0.13.0 Gateway contract at commit `911f409daa2cfe733e6663025904617d3a705705`, with authenticated version and bounded shape checks. Existing Egress owns HTTPS (or loopback HTTP), port-scoped keychain cookies, redirect refusal and bounded requests. Diagnostics and invocation-owned CI do not start it. Trust review, safety, maintenance and shutdown pause it.

- Cached, redacted sessions and scheduled jobs augment the board without replacing or delaying native work. Crew model, costs and elapsed time remain unknown. Only current owned items can open locally derived links; schedules use the dashboard root. Native Stop, Review and Merge never apply to Crew cards.
- Native setup explains that Crew owns external execution, permissions and billing. Native dispatch sends only explicitly entered text after origin-bound confirmation. It creates a distinct `trust_reads` slot and submits through the immediate JSON acknowledgement mode. Acceptance is not task completion or verification.
- Private metadata receipts claim each dispatch ID before POST. Repeated IDs return the saved outcome across restart, while changed content or connection is rejected. Interrupted or ambiguous delivery remains uncertain and is never retried automatically. Prompts and cookies are not persisted in Crew metadata; receipts must be retained to preserve replay protection.
- Unknown versions, invalid responses and unavailable Gateways remove cached inventory and dispatch, leaving dashboard links and all native Mermaide work available. Changing settings or Core credentials aborts old requests and invalidates confirmations; a new origin requires a new credential reference; accepted remote work remains Crew's responsibility.

Crew's Gateway is not a stable third-party API. Supporting another build requires reviewing its contract. See [Crew setup, data and recovery limits](../../../docs/kiro-crew.md). R22.9 remains a separate upstream dependency.

### Terminal agent detection (R22.8, R22.19, P2)

Using the shell integration API, the extension spots known agent CLIs (`claude`, `codex`, `gemini`, `kiro-cli`, `cursor-agent`, `aider`, and others) from the command line. It works out each one's state (working, blocked on input, idle, or done) from per-agent output patterns, the way herdr does, and posts it to the board.

---

## Prompt library (R18)

```
prompts/
  base/identity.md  base/tool-use.md  base/safety.md  base/response-style.md
  workflows/vibe.md  plan.md  spec-requirements.md  spec-design.md  spec-tasks.md
            spec-task-exec.md  bugfix.md  quick-spec.md  review.md  security-verifier.md  goal-eval.md
  features/steering.md  hooks.md  pearls.md  skills.md  mcp.md  worktrees.md
  variants/<family>/…        # anthropic, openai, gemini, deepseek, kimi, glm, qwen, local
  templates/editor/{explain,fix,comments,optimize,tests}.md
  manifest.yaml              # module order per agent, variant selection rules, version
```

- **Selection (R18.2).** `manifest.yaml` maps each model family to variant overrides. Families are matched by provider and model ID pattern, with a generic fallback.
- **Assembly.** The prompt builder puts modules together in the cache-stable order from the Steering section.
- **Regression suite (R18.3).** `evals/prompts/` has about 40 scripted tasks run in throwaway worktrees against pinned models, using recorded provider fixtures where possible. They're scored on verification pass rate, number of tool calls, cost, and spec-format conformance: EARS lint, task grammar, and requirement coverage. A PR that changes prompts runs the suite and posts the diff.
- **Provenance (R18.4, R18.5).** Each module carries a header with its source and license. Nothing leaked or proprietary is included. opencode's MIT prompts may be adapted, with attribution.

---

## Web research (R19, P1)

The tools are `websearch` and `webfetch`.

- **Fetching** is Mermaide's own code. It fetches the page, extracts the readable content, and converts it to Markdown locally, with no reader service involved. JavaScript-heavy pages are rendered with a local headless browser when the user turns that on.
- **Search** needs a search index, which Mermaide can't own. It works like models: the user brings a key for a search provider in `settings/research.yaml` (for example Brave Search or Exa) or points at a self-hosted SearXNG. MCP servers such as Firecrawl or Agent Reach can be added as optional extras.

- **Clean output.** Fetched pages are converted to Markdown, and hidden text is removed.
- **Untrusted content (R19.3).** Results are wrapped as untrusted, and the base safety prompt tells the model to ignore instructions in fetched content.
- **Citations (R19.2).** Every fetched URL is logged per turn. The response renderer shows a "Sources" list for any turn that used fetched content.
- **Implemented boundary (15.4).** Native `settings/research.yaml` is versioned and requires review of its exact bytes. Missing, invalid, or quarantined settings disable search and rendering. Search supports Brave/Exa secret references or a self-hosted SearXNG endpoint. Each admitted tool instance holds its configuration fixed; later revocation or policy denial stops the request. Different redirect/resource hosts require explicit allow rules, and credential-bearing search requests refuse redirects.
- **Source persistence (15.4).** Migration 17 stores host-derived source metadata in `core.db`, bound to the owning session/turn. `GET /mermaide/v1/sessions/{id}/sources` is read-only and respects rewind visibility. Sources replay with chat history; duplicate URLs share one displayed link. Source titles are escaped, URL credential fields and known secrets are removed, and metadata-only reads make no model calls.
- **Local rendering boundary (15.4).** Optional rendering uses an already-installed Chromium Headless Shell on macOS. A private disposable copy runs under Seatbelt with home/workspace/Core data reads denied and direct networking blocked. A renderer-only Mach service grant is bound to the launcher's exact PID. Chromium's nested sandbox cannot start inside Seatbelt, so the mandatory outer OS sandbox confines the worker. Requests are intercepted and fetched through Egress; browser profiles, cookies, downloads, service workers, and WebSockets are unavailable. Linux/Windows rendering fails closed pending verified isolation. See [web research](../../../docs/web-research.md) for configuration and limits.

---

## Privacy and egress (R24)

- **No telemetry by default (R24.1).** Code-OSS telemetry is patched off, and the engine has no cloud, share, or account features. Mermaide sends no telemetry at all unless the user turns on the OTLP exporter or crash reports.
- **Egress service (R24.2, R24.7, R24.8).** Every outbound request from the Core goes through the Egress service's HTTP client (undici with the proxy agent). This includes providers, the catalog, the registries, web tools, and remote MCP. Each request is logged to `data/audit/egress.jsonl` with the time, host, purpose (`model:<provider>`, `catalog`, `registry`, `web`, `mcp:<name>`), byte counts, and session. Request bodies are never logged.
  - The IDE shows the log under **Settings > Privacy > Network activity**.
  - **Limitation:** Code-OSS's own requests (Open VSX, update checks) and third-party extensions aren't covered. The Privacy page says so.
- **Local-only mode (R24.3).**
  - The Router requires a model/provider declared local, an Ollama/LM Studio provider, or a configured loopback endpoint. An explicit `local: false` prevails over inference. A host allowlist alone cannot authorize a cloud model.
  - Egress blocks every host that isn't loopback, except those the user allowlists (for example a LAN model server).
  - Web tools, the catalog refresh, and the registries are disabled.
  - External Agents that need their vendor's cloud are disabled, with an explanation.
- **Opt-in feedback (R24.5, R24.9, R24.10, R24.11, R24.6, P1).** Crash reports and anonymous usage counts go only to `feedback.<our-domain>`, a small collector service we run (Fastify and PostgreSQL). It's self-hostable, and organizations can point the URL at their own copy or turn it off. The consent screen shows a sample payload. Crash reports carry stack frames with file paths stripped, versions, and the OS, and never code, prompts, or secrets. The Privacy page lists everything sent, with a delete request that removes it from the collector.
- **Bundled components (R24.4).** mermaide-graph has its telemetry code removed in our fork, headroom (if enabled) with `HEADROOM_BEACON=off`, and every starter MCP server that has a telemetry flag with it disabled. A CI check reads each bundled component's documented opt-out and fails the build if it's missing from the launch config.

---

## Review agent (R25, P1)

1. **Grouping.** The diff (turn, task, branch, or PR) is split into groups deterministically. gortex communities decide the groups when available, with a fallback to directory and file size, and each group is capped at about 1.5k changed lines.
2. **Review.** Each group gets an isolated `review` subagent with read-only tools, gortex impact data (`get_pr_impact`), and the relevant requirements. It returns line-anchored findings: `{path, line, severity, category, message, suggestion?}`.
3. **Not the author.** The review model is always a different model instance from the author's session. When the `review` chain contains the author's model, the next model in the chain is used (R25.2).
4. **Security findings (R25.3).** A `security-verifier` subagent tries to reproduce each security finding: a failing test, a proof-of-concept request against a local dev server, or a traced data flow. Only reproduced findings are shown. The rest are listed under "unconfirmed".
5. **Output.** Findings appear as comments in the diff editor, using VS Code's comments API, and as a summary card. Review can run from a `Stop` hook, before a commit (a git `pre-commit` script Mermaide can install), or as the last Verifier step of a spec task (R25.4).

**Implementation contract (task 14.1).** Core captures original checkpoints or admitted local Git blobs, binds raw-source and configuration hashes, and persists redacted frames and worker evidence in migration 16. Directory/file grouping is the supported fallback while graph task 9.1 remains blocked on upstream license grants. Each changed line appears once in groups of at most 1,500 changed lines. Binary, excluded, linked, opaque or unavailable sources make coverage incomplete. Capture is bounded to 200 files, 64 groups and 2 MiB of source; history is bounded to 5,000 runs and 64 MiB.

Known contributing author model IDs are excluded. Any unknown contributing identity requires two distinct review-role model IDs while retaining known exclusions. Duplicate findings retain the highest reported severity. Every security-mode candidate, and any security-category candidate in ordinary mode, requires a fresh verifier session and independently checked source/sink trace before confirmation. Supporting Git evidence outside captured changed files stays unconfirmed until revision-bound support is available. No model-authored proof-of-concept code is executed.

Review workers and reserved review-agent roots do not run configured command hooks. Stop review and final spec-task review are opt-in and use the normal budget/provider pipeline. Final task review follows project checks, blocks on incomplete or stale evidence or confirmed P0–P2 findings, and rechecks currentness after post-task hooks before saving completion. CLI operation identities support cancellation after a lost start response; server deadlines bound abandoned CLI requests. Restart interrupts unfinished reviews without replay.

The authenticated history API returns the latest ten saved results with unchecked currentness, avoiding source recapture on every progress refresh. Individual reads, model admission, native diff opening and task certification validate current source and settings. The panel refreshes active work one request at a time. Native comments use both captured read-only diff sides, never unrelated working-file lines; unconfirmed findings cannot create comments. Explicit hook installation stages complete bytes and publishes without replacement from a pinned directory, preserves existing hooks and custom hook paths, and never commits or changes Git configuration. See the [review guide](../../../docs/code-reviews.md) for supported local refs, source limits and platform gaps.


---

## Supply-chain safety (R26, P1)

**What the scanner looks at (R26.1, R26.5):** skills, pearls, hooks, MCP server entries, agents, and steering. It runs on install, and the first time a workspace is opened with repo config.

| Check | What it looks for |
|---|---|
| Prompt injection | Instructions aimed at AI agents, hidden Unicode, text that tries to change agent behavior. Rule-based, with an optional `cheap`-role check |
| Secrets | Embedded keys and tokens (gitleaks rules) |
| Shell risk | `curl … \| sh`, base64-decoded execution, `chmod +x` on downloaded files, persistence (launch agents, cron, shell rc files), writes outside the workspace |
| Network | URLs and hosts referenced, shown for review. Findings do not grant network access |
| Agent-config audit | gortex `audit_agent_config`, when available |

Findings are rated info, warn, or block. A **block** keeps the item disabled until the user overrides it with a reason, and the override is logged. Missing or incomplete inspection cannot be overridden. Known-malicious npm or PyPI versions remain blocked. Recognized registry launchers require exact versions and a complete OSV response through Core egress; an outage refuses launch. An unavailable optional audit is shown explicitly.

**Lockfile (R26.2, R26.6).** `lock.json` records `{id, source, version, sha256 per file, scannedAt, findingsHash}` for each item. On load, a hash mismatch stops that item from loading and shows a "changed since install" notice with a diff.

**Write guard (R26.3).** A filesystem process can't be stopped from writing files. Instead, the Core notices changes to `.mermaide/` and `~/.mermaide/` config that it didn't make: it keeps its own write journal, and the file watcher checks against it and the hashes in `lock.json`. Changed items are quarantined, meaning they stay unloaded, until the user reviews the diff and approves it.

The exact-content gate also covers changed connector sources and Core-written instructions that have not passed review. It filters permission layers before compilation and rechecks instruction bytes and hook admission at runtime. The first workspace review approves current configuration contents; it does not grant model tools general access to user directories. Hard floors, exclusions, and explicit user read rules still apply. Guarded writes use a durable rollback journal and a shared write guard. Startup recovers before loading configuration. Atomic visibility is a Core guarantee; unrelated external readers do not participate in the guard.

---

## P2 features

| Feature | Design |
|---|---|
| Frontend verification (R20) | A `verify-ui` step for `frontend` tasks. It starts `project.json.dev` (reusing R36) and drives Playwright headless to the routes named in the task. Screenshots are taken at the configured viewports and composited into one comparison sheet per route, so a vision-capable `frontend`-role model can review each route in a single pass. axe-core violations become findings. Optional MCP pearls: browser-use, alumnium |
| Router evaluation (R16) | `evals/bakeoff`. It replays completed spec tasks from `spec.json` runs, resetting the worktree to each task's base commit, against candidate models. It reports pass rate, cost per accepted completion, and time, then offers to update the role chains. Trajectories: every session is exported as OTel spans (GenAI conventions) with tool, edit, and approval events (R16.4, R16.6). Blind A/B (R16.5): two sessions run on hidden models side by side, and the user's pick goes into the scorecard |
| Session memory (R23) | `memory/*.md` entries with front-matter `{scope, repo, kind: fact\|preference\|fix, evidence[], strength, updated}`. Entries come from user corrections and verified fixes, proposed by `cheap` and approved by the user. The top-k entries by relevance and strength are injected in the memory section, with a byte budget shown in the token meter. Secrets go through the redaction detector, and entries containing them are rejected (R23.3) |
| Companion (R27.1–3; task 18.1) | Optional Apache-2.0 relay with bounded, expiring in-memory queues and outbound Core HTTPS polling. A two-minute QR bootstraps a device-bound secret; native desktop fingerprint confirmation gates all session access. Fresh HMAC/HKDF handshakes derive direction keys for XChaCha20-Poly1305 frames with connection/sequence checks; this version has no forward secrecy. Desktop keys use the OS keychain, phone keys use unlocked/device-only SecureStore, and backup import invalidates pairing trust. The React Native app pages current sessions/history and sends replies, End Session, and digest-bound attention answers through existing Core permission, checkpoint, review, and budget gates. Oversized or incomplete review context requires the IDE. Reconnect retries keep the operation identity. Handoff opens the same saved session ID without a model call. APNs/FCM receive generic attention/failure text and an opaque route ID only. See the [Companion guide](../../../docs/companion.md) and [relay deployment](../../../docs/companion-relay.md) for limits, build checks, and remaining release evidence. |
| Voice (R28) | Push-to-talk in the composer. Local whisper.cpp or Parakeet runs through a small native helper, and the speech engine is biased toward workspace identifiers taken from gortex `search_symbols` (the top 500 symbols of the active files) |
| Design mode (R29) | A preview webview that proxies the dev server and adds an overlay script. The user clicks an element to pin a comment, and the overlay reads the element's source location (React or Vue devtools hooks, or `data-source` attributes added by an optional dev plugin). The comment and location go to the agent with an edit scope limited to those files. `DESIGN.md` loads as steering for `frontend` tasks. Adjustable controls are CSS variables the agent declares in a `design-controls.json`, rendered as sliders that write the variables back |
| Scheduled agents (R30) | A scheduler in the Core (cron expressions with a timezone) and a webhook receiver on the loopback port, with HMAC verification. Tunnels are left to the user. Each run gets a worktree and a custom agent, and results go to the board's Inbox with their diff |
| Docs wiki (R31) | A `wiki` agent writes `.mermaide/wiki/*.md`. Every claim carries a `[[src:path#Lx-Ly]]` citation that is checked against the file. Mermaid blocks are validated with `mermaid.parse` and repaired up to 2 times. Commits that change cited line ranges mark those pages stale |

Task 16.2 stores exact-content approvals and pending proposals in a private shared local ledger, separate from the human-editable Markdown sources. Recall is off by default per workspace and uses deterministic lexical relevance plus strength, whole-entry UTF-8 byte bounds and a top-k limit. External edits require renewed review; global approval requires explicit cross-repository consent. Cheap drafts bind a completed owning session source and need explicit user verification for fix claims. CI-owned and diagnostic-only instances do not open memory. Portable archives include sources but omit approval and pending-proposal state, so restored content needs renewed proposal and review. See [session memory](../../../docs/memory.md). Automatic lesson triggers, explicit outcomes and application counts extend this foundation in task 19.3.

### Real-session evaluation (R16.7–R16.9, P2)

Task 16.1 extends the planned bake-off using actual candidate model calls through the production Core. Keep deterministic scripted engine tests as a separate regression suite. An optional developer runner can use [Promptfoo](https://github.com/promptfoo/promptfoo)'s custom-provider/result approach without placing its dependency tree inside the shipped Core.

Protect versioned baseline fixtures and acceptance checks outside the editable worktree or by checked hashes, including indirectly invoked tests. An altered baseline invalidates the attempt. Record model/prompt versions, source identity, check results, retries, duration, and attributed usage. Keep failures, timeouts, and skipped attempts in the denominator; unavailable costs remain incomplete. Model-graded judgments are separate from executable acceptance checks.

Validate the adapter with a fake provider before budgeted live runs. Disable harness telemetry and update requests by default and route model access through Mermaide's egress/policy boundary. Repeated real-model runs cost money and vary; they complement deterministic tests rather than replace them.

---

## Remote development (R48)

```mermaid
flowchart LR
  subgraph LOCAL["Local machine"]
    UI["Mermaide IDE and webviews"]
    KC2["OS keychain"]
  end
  subgraph REMOTE["Remote host, dev container, or WSL"]
    REH["Mermaide remote server (Code-OSS REH build)"]
    CORE2["Agent Core (remote)"]
    GX2["mermaide-graph"]
    FILES["Workspace files"]
  end
  UI <-->|"SSH tunnel, container exec, or WSL"| REH
  REH --- CORE2
  CORE2 --- GX2
  CORE2 --- FILES
  CORE2 -. "secret by name, resolved on demand" .-> KC2
```

- **Remote server.** `build/` produces `mermaide-reh-<os>-<arch>` archives from the same Code-OSS pin and patch set, the same way VSCodium produces its REH builds. They're published to our release URL.
- **SSH.** A built-in fork of `open-remote-ssh` (MIT). Its `serverDownloadUrlTemplate` points at our releases, and it checks the archive checksum.
- **Dev containers.** The dev containers CLI (MIT) builds and starts the container from `devcontainer.json`, and the remote server is installed inside it.
- **WSL.** The same remote server runs inside the WSL distribution, reached through a WSL connector we maintain.
- **Engine placement (R48.5, R48.7, R48.8).** The Agent Core runs remotely, started by the built-in extension's remote half. The sandbox, snapshots, the code graph, and processes all run next to the files. Provider requests leave from the remote machine through its Egress service.
- **Secrets.** They stay local. The remote Core asks the local keychain for a secret by name over the authenticated channel, only when it's about to use it, and never writes it to disk.

## Library docs tool (R49)

- **Version resolution.** Parsers for `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `uv.lock`/`requirements.txt`, `poetry.lock`, `Cargo.lock`, `go.sum`, and Gradle/Maven give an exact `name@version` for each dependency.
- **Where docs come from, in order:**
  1. `llms.txt` or `llms-full.txt` at the package's homepage or docs URL, taken from the registry metadata
  2. The versioned docs site
  3. The README and CHANGELOG at the release tag
  4. The installed package's type definitions or docstrings, which always work offline

  Pages are converted with our own fetch pipeline (R19).
- **Index.** `data/docs/<ecosystem>/<name>/<version>/`, holding Markdown chunks, a keyword index, and vectors (the same local embedding setup the code graph uses). Entries are immutable per version and pruned by the R52 retention limits.
- **Tools.** `docs_search(query, package?)` and `docs_read(package, section)` return sections along with the source URL and version. The system prompt tells the model to prefer these over its own memory for any dependency in the lockfile.

## Release supply chain (R50)

| Control | Implementation |
|---|---|
| SBOM | CycloneDX, generated in CI for each artifact: npm dependencies, bundled binaries (Node, mermaide-graph, ripgrep), and the Code-OSS tree. Attached to the GitHub Release and published on our domain |
| Provenance | SLSA level 3 provenance from the release workflow, run on isolated, ephemeral runners, signed and attached to each artifact. `mermaide verify <file>` checks it |
| Keys | Apple and Windows signing keys live in managed HSM or cloud KMS storage. The marketplace countersigning key and the catalog-feed key are kept offline, with a key ceremony that needs two maintainers. `docs/keys.md` covers rotation and revocation, and the IDE ships the next public key in advance |
| Reproducible builds (P1) | Pinned toolchains, `SOURCE_DATE_EPOCH`, sorted archive entries, no timestamps inside the bundles. A second CI job rebuilds from scratch and compares hashes |
| Advisories (P1) | GitHub private vulnerability reporting, a 90-day disclosure policy, CVEs requested for fixed issues, and advisories shown in the IDE's update notes |

This table describes task 8.7's release target. Task 20.4's user-approved initial registry uses a dedicated signing secret in a main-restricted GitHub environment with a private local backup. That launch does not establish hardware-backed signing or the two-maintainer ceremony, and it does not close task 8.7.

## Data lifecycle and migrations (R52)

- **Config.** Every file format has `version:` (or `"version"`) at the top, validated against `schemas/`. Migrators live in `core/packages/config/migrations/vN-to-vN+1.ts` and are tested against fixtures from each earlier version. A migration writes `<file>.bak-v<N>` first. If a file is newer than the running version, it loads read-only with a banner.
- **Databases.** Numbered SQL migrations, backed up before they run (`<db>.bak-<version>`), and tested by upgrading fixture databases from every released version.
- **Storage page.** Shows disk usage per category, with a Clean action for each and the retention settings.
- **Retention defaults:**
  - sessions: 180 days
  - telemetry: kept, since it's small, with rollups kept forever
  - snapshots: 50 per workspace, 7 days, and 2 GB (the Codewhale defaults)
  - tool output: 14 days
  - docs cache: 90 days since last use
- **Export and import.** `mermaide data export` creates a `.mermaide-backup` archive containing a manifest with hashes. Import checks the hashes and runs the migrations.
- **Reviewed application.** Saving retention settings does not delete retained data. Category cleanup uses an exact, expiring preview and explicit native confirmation. The host fences new work only when Core is idle, stops its Core, and acquires the shared maintenance gate and workspace locks before changes. Other Cores are refused without being killed. File identity, contents, and policy revisions are rechecked. Root directories and the maintenance anchor stay in place; journaled per-file replacement supports recovery before database startup.
- **Accounting and snapshots.** Telemetry retention expires bulky raw detail while compact exact call facts, timestamps, normalized usage, known/unknown status, price snapshots, and budget receipts remain in the common historical ledger. Permanent rollups therefore retain their denominators. Snapshot selection combines count, age, and privately measured allocated size; shared objects count once. Protected checkpoint and rewind trees survive background Git collection. Minimum metadata and protected trees can prevent meeting a very small quota.
- **Portable data.** Archives omit runtime connection files, keychain secrets, ownership locks, configuration approvals, and local recovery history. Imported configuration needs fresh review. Explicit workspace remapping changes owned namespaces and known workspace-reference columns, preserving historical text and provenance. Undo validates all targets and backup images before replacing anything, and refuses newer edits. Native import offers Keep/Undo after verified installation while its Core remains stopped, before startup bookkeeping can invalidate the receipt. Recovery copies consume disk until deliberately discarded; reclaimed bytes mean actual net allocation changes. See [the Storage guide](../../../docs/storage.md) for defaults, CLI flags, caps, and platform limits.

## Improvement loop (R53)

Mermaide gets better from its own evidence: evals, dogfooding, users who opt in, and permitted teacher models. It never copies another product's behavior.

```mermaid
flowchart LR
  S["Sessions (with opt-in)"] --> F["Failure mining: rejected hunks, failed checks, escalations, loop stops"]
  F --> R["Redact, then the user reviews"]
  R --> E["Eval cases: edit, prompt, spec, security, routing"]
  E --> O["Prompt optimization per model family"]
  E --> B["Bake-off and router scorecard"]
  E --> T["Training data (P2), provenance-checked"]
  T --> M["Own models: decision, cheap role, fast-apply"]
  O --> G{"Beats current, no regressions?"}
  B --> G
  M --> G
  G -- yes --> REL["Ships in the next release, with a public scorecard"]
  G -- no --> E
```

- **Failure mining (R53.1).** It records the session slice around the failure (the task, the relevant turns, the diff, and the verification output), passes it through the redaction detector, and removes paths and names on request. It's shown to the user as an eval case they can edit, save, or discard. Saved cases go into `evals/` (or a private eval set, for proprietary code).
- **Prompt optimization (R53.2).** An offline maintainer tool mutates and recombines the prompt modules in `prompts/` for each model family, in the style of DSPy's GEPA optimizer. It scores candidates on the eval suites, keeps the Pareto front, and opens a PR with the winner, its eval deltas, and the prompt diff. The tool isn't part of the shipped app, but its dependencies still pass R46.
- **Public scorecard (R53.3, R53.9).** Each release publishes pass rates on SWE-bench Pro, Terminal-Bench, and Aider polyglot, plus our own suite and cost per completed task, for each preset. Comparisons with other tools use only numbers those tools publish.
- **Provenance and permission (R53.4, R53.5, R53.10, R53.6, R53.11, R53.7).**
  - Catalog entries carry `training: allowed | not_allowed | unknown` and a `trainingTermsUrl`.
  - Examples at the time of writing:
    - `not_allowed`: Anthropic's terms don't allow outputs to train models that compete with theirs.
    - `allowed`: MIT- or Apache-licensed open weights, such as DeepSeek V4 (MIT) and Qwen (Apache-2.0). Each is still checked per model before it's marked.
  - Every training record stores, for each span, the model that produced it, the catalog status at that moment, the consent ID, and a hash of the redaction applied. The pipeline refuses any record with a `not_allowed` or `unknown` span.
  - Human labels (thumbs, verdicts) and deterministic outcomes (test results) are always allowed.
- **Distillation and RL (R53.5, R53.10, R53.8, P2).** A teacher model with `training: allowed` generates or labels data for Mermaide-owned students. The first candidates are the decision model (R47.8, R47.19), a small local model for the `cheap` role, and a fast-apply model for R33.4. Fine-tuning with verification outcomes as the reward uses the task suite in isolated worktrees. The same eval gate decides whether a trained model is adopted.
- **What's excluded (R53.4).** No training data, prompt extraction, or behavior cloning from Kiro. AWS Service Terms §50.5 forbids using an AI Service (and Kiro is listed as one) to generate content for the express purpose of training a model or developing a substantially similar one. The same applies to any other product whose terms forbid it.

## Decision service (R47)

Many small judgment calls happen inside the engine: which model, which skill, steer or queue, whether the goal is met, whether a loop looks stuck. The decision service answers them quickly as calibrated probabilities, instead of with a full generation call. It's modeled on Kiro Crew's Jev decisions and on the open-source Kev models, with three changes:

- a built-in backend, so the service always works,
- a shadow mode, so accuracy can be measured before a point is switched on,
- a hard rule that a decision can never loosen safety.

### API

The API matches System One, so Kev and Jev work unchanged:

```ts
interface DecisionRequest {
  point: DecisionPointId;                 // e.g. "task_difficulty"
  state: string | Record<string, unknown>;
  questions: Record<string,
    | { type: "yesno"; instructions: string; criteria?: { true?: string; false?: string } }
    | { type: "choice"; instructions: string; criteria: Record<string, string | null> }
    | { type: "score"; instructions: string; criteria: string[] }>;
}
interface DecisionAnswer {
  type: "yesno" | "choice" | "score";
  probabilities: Record<string, number>;  // calibrated where the backend supports it
  confidence: number;                     // Kev's definitions for choice and score
  value: boolean | string | number;
}
```

`yesno` maps to System One's `noul` on the wire.

### Backends

| Backend | How it answers | Calibration | Default |
|---|---|---|---|
| Built-in | The `cheap` role, with structured output. Where the provider returns token log-probabilities for the answer, those become the distribution. Otherwise the model's stated distribution is used and marked "uncalibrated" | Temperature scaling per point, fitted on logged outcomes once a point has at least 200 labeled decisions | Yes. Always available |
| Local Kev | Mermaide manages the `kev.serve` process like a pearl (install, start, health check, stop), bound to loopback with a token | Ships with a fitted temperature per checkpoint | No. Optional, P1. Needs a supported GPU or Apple Silicon. Not bundled, because it's a Python/PyTorch runtime of several GB |
| Jev | The TypeSafe System One API with the user's key | Vendor-calibrated | No. Optional connection (R43.3, R43.11) |
| Mermaide decision model | Our own fork of Kev, fine-tuned on Mermaide decisions | Fitted on our held-out set | P2, after it beats the current backend on each point's evaluation |

**Kev and R46.** The kev repo was created on 2026-09-17 and marks itself alpha (`Development Status :: 3 - Alpha`). It's only eligible under the age rule from about 2026-10-17, and even then it stays optional and starts in shadow mode. Its runtime stack (torch, transformers, mlx-lm) is checked by the same dependency policy inside its own environment.

### Decision points

A point is the one place in the engine where a decision is made. Each point declares:

- its questions,
- the state it sends, with a size cap and secrets redacted,
- its deterministic fallback,
- its confidence threshold for acting,
- its timeout.

| Point | Fallback | Acts only when | State sent |
|---|---|---|---|
| `task_difficulty` | Role chain order (R14) | confidence ≥ 0.6 | Task text, plus up to 2,000 characters of recent context |
| `task_role` | Globs, then `default` (R13.3) | confidence ≥ 0.6 | Task text, candidate file paths |
| `steer_or_queue` | The send control's default (queue) | confidence ≥ 0.7 | The new message, plus a short extract of the running turn |
| `skill_select` | Description matching | confidence ≥ 0.6 | A message excerpt, eligible skill and pearl names and descriptions |
| `steering_auto` | Include auto steering only when the model asks for it | P(yes) ≥ 0.7 | A message excerpt, the steering file's description |
| `goal_met` | Keep working until the step or budget limit | P(yes) ≥ 0.85, **and** verification passes | Goal, last reply, todo list, verification results |
| `loop_suspect` | Deterministic loop detection only | P(yes) ≥ 0.9 → warn once | The last N tool calls, as signatures |
| `escalation_hint` | Deterministic escalation triggers | P(yes) ≥ 0.8 → escalate at the next checkpoint | Recent turns (capped) |
| `tool_risk` | Policy only | Never decides. `risky` or `caution` with confidence ≥ 0.8 adds a note on Autopilot calls, and can raise an ask | Tool name, redacted arguments, a message excerpt |
| `injection_flag` | Rule-based scanner only | P(yes) ≥ 0.8 → mark untrusted and require approval | The untrusted snippet |
| `memory_keep` | Keep every close match | Per-entry confidence ≥ 0.5; choose keep when P(yes) > 0.5. Uncertain entries stay included | The recall query, up to 20 entry excerpts |
| `correction_detect` | No lesson proposal | P(yes) ≥ 0.8 → propose a lesson (the user still approves) | The user message and the previous agent message |
| `compaction_keep` | The survival contract (A4) | Shadow mode only until measured | Tool inputs and output sizes, never tool output |
| `monitor_trigger` | The monitor's own condition | P(yes) ≥ 0.8 on the explicit `withhold` question vetoes an otherwise eligible trigger | The observed output (capped) |
| `review_triage` | Show every finding in its original order | Sort and annotate possible duplicates in the review list. Every finding stays visible | First ten findings at most |

**Answer eligibility.** Discrete answers require an own-key array of deterministically allowed values. A continuous `score` mean instead requires explicit caller-supplied numeric bounds, intersected with the question's ordinal domain. Missing bounds retain the fallback; a finite list of ordinal labels cannot enumerate every weighted mean. Memory questions are independent: confident eligible entries can be applied while uncertain entries retain their fallback. Records carry per-question fallback reasons for partial application; `acted` indicates at least one applied answer.

**Safety rule (R47.3, R47.13, R47.14).** A decision can only choose among options that are already allowed, or add a warning or an ask. `tool_risk` and `injection_flag` can make the policy stricter, never looser. `goal_met` can't end a goal unless verification also passes. None of these points appears in the permission pipeline's allow path.

**Consumer contracts.** The contextual injection check applies to guidance prepared for primary turn requests. Auxiliary titles and summaries use their existing admission paths. Review triage runs up to four operations concurrently and keeps up to 64 projections in memory. A projection changes the list presentation only. Canonical stored reviews, revisions, individual review reads, and verification receipts retain the original findings. Restart clears the projections. Rejected applications retain the original probability evidence and project the fallback through an append-only receipt.

Advisory excerpts use the prompt admitted by `UserPromptSubmit` and injected steering. A blocked prompt contributes its hook replacement. Core redacts intact source strings before it excerpts or serializes them. Auto queues a fresh draft for normal turn admission when a submit hook applies or Core cannot establish its applicability. It rechecks hook applicability before classifier dispatch and before steering.

Routing advice reads recent admitted user and assistant dialogue from stored messages. Provider requests and cost estimates retain their separate compacted history. When routing uses advice, Core checks the live catalog and routing settings at each transport dispatch, including fallback models. Goal completion from positive advice requires fresh verification and the same consulted goal state. If decision storage cannot open, the goal continues within its limits. Compaction observes up to 16 recent tool exchanges with stored outputs, with one shadow question per exchange and byte counts for their outputs.

**Timing.**

- Decisions on the critical path (`steer_or_queue`, `skill_select`, `task_difficulty`) use a 1 s budget, capped at 10 s.
- `compaction_keep` and `review_triage` run alongside the main work and never block it.
- Results are cached per (point, state hash) for the length of a turn.

### Logging, feedback, and training

- **Log.** One `decision` row per request in `telemetry.db`: point, backend, fallback answer, decision answer, probabilities, latency, whether it was acted on, shadow flag, and a link to the message it affected. A second row records the user's right/wrong verdict or an automatic outcome, such as a routed task that passed verification or needed escalation.
- **Source retention.** Task 22.1 retains data descriptions, question types, outcome identifiers, and hashes, rather than source text or dynamic criteria descriptions. Redacted source state remains ephemeral for dispatch. The input/schema hashes distinguish source and question meaning without storing their contents. Calibration uses original probability distributions and compatible class labels. Source snapshots for replay or training require the separate, opt-in collection in 23.1 and provenance checks in 26.1.
- **Settings and ownership.** All 15 point modes start off. Settings and feedback use expected revisions; workspace-bound routes expose metadata, metrics, and feedback without a model-execution endpoint. Feedback names the stored decision, question, session, and opaque `turnId:ordinal` message identity. Read-only hydration pages through the selected session and discards stale responses after session changes or Core resets. The panel has only decision routes; chat can inspect records and submit labels but cannot change point settings. The [Decisions guide](../../../docs/decisions.md) describes the controls and evidence limits.
- **UI.** A one-line decision strip on the affected message (for example `difficulty: complex (0.82, 140 ms) → claude-fable-5.1`) with thumbs. A Decisions page with accuracy, agreement with the fallback, and a confidence histogram per point.
- **Training (P2).** Export labeled decisions to Kev's training JSONL (only with consent). Fine-tune from our Kev fork with `--init_from`, fit the temperature on a held-out slice, and run the eval gate per point. A trained model replaces a backend only for the points where it wins.

## Community marketplace and Extension API (R45)

### What can be published

| Kind | Format | Runs where | Isolation |
|---|---|---|---|
| Editor extension | VSIX (the VS Code extension format) | Extension host | None. Same as in VS Code, where extensions have full privileges. Protected by verified publishers, the scan, and revocation |
| Mermaide package: pearl, skill, agent, command pack, hook pack, steering pack, prompt pack, theme | Folder plus `mermaide-package.json`, packed as `.mpkg` (tar.zst plus signatures) | Loaded as config by the Core | Content only. Hooks and MCP servers inside it go through permissions, the sandbox, and the scan |
| Mermaide package: Core plugin (tools, providers, hook handlers, connectors, context sources, usage exporters) | Same, with `type: plugin` and a JS entry point | **Plugin host**: a separate Node process per plugin | Node permission flags plus a mandatory restrictive OS profile. Immutable package reads are direct; declared workspace/data access and literal system commands are brokered through Core policy, hooks and attention. No raw child-process grant. Network fetches cross JSON-RPC to a Core-owned Egress proxy with invocation-bound permits; the worker has no TCP grant. Secrets resolve by declared non-reserved name. Bounded JSON-RPC connects each fresh worker to Core |

Task 20.2 implements the host backend on macOS Seatbelt and refuses unsupported mechanisms. Normal Core exposes an idle `RunningCore.plugins` review/load service; diagnostics and CI omit it. Fully verified packages require exact, expiring one-use review before metadata or code runs. Every invocation uses a fresh process, with no background subscriptions or automatic replay. Tools retain host-derived effects, native permission actions, checkpoints, edited-file metadata, output redaction and supervised review. Brokered shell supports one literal system command without forks, compounds or direct network access. Network text fetches use the host wrapper and fresh proxy admission at each redirect; arbitrary Node HTTP/socket clients are unsupported. The [plugin host guide](../../../docs/plugins.md) defines the entry contract and bounds. The review DTO supports R45.13; the visible installation/escalation prompt remains task 20.5. Task 20.3 adds the versioned SDK entry and contribution adapters described below.

**Manifest (`mermaide-package.json`, schema in `schemas/`):**

```json
{
  "name": "acme-terraform",
  "publisher": "acme",
  "version": "1.4.0",
  "type": "pearl",
  "license": "Apache-2.0",
  "files": ["LICENSE", "steering/**", "skills/**", "mcp.json", "hooks/**"],
  "engines": { "mermaide": ">=1.0.0 <2", "extensionApi": "1" },
  "capabilities": {
    "fs": { "read": ["${workspace}"], "write": [] },
    "network": ["registry.terraform.io"],
    "shell": ["terraform plan*", "terraform validate*"],
    "secrets": ["TF_TOKEN"]
  },
  "contributes": { "steering": ["steering/*.md"], "skills": ["skills/*"], "mcp": "mcp.json", "hooks": ["hooks/*.json"] }
}
```

### Signed package format and commands (R45.2, R45.3, R45.10)

Task 20.1 extends the existing package schema rather than introducing another manifest. All eleven kinds declare capabilities; executable plugin/connector/provider kinds require an entry point. Packing requires an explicit file/glob allowlist, original license contents and captured contribution/entry files. V1 globs support literal components, `*`, `?` and whole-component `**`, with a shared matching-work budget; brace/class/extglob expansion is refused. A bounded collector pins directory/file identities and reads regular files without following links. It executes no package scripts. Private configuration/key paths, unsafe or colliding names and changing manifests are refused.

The CLI module `core/packages/cli/src/packages/` writes deterministic regular-file USTAR compressed with native Node Zstandard. DSSE v1 / Ed25519 signs an exact content inventory, including manifest bytes and executable bits. Publisher inspection establishes integrity only. Marketplace verification additionally requires independently trusted namespace/registry keys and a countersigned passed-scan statement bound to the exact contents and publisher envelope. The publisher cannot reuse its own key as the marketplace role. No production scan result or marketplace key is fabricated.

`mermaide pack` uses an explicit private key outside the source tree and preserves existing outputs. `mermaide publish` previews without credentials/network, then requires the archive digest to submit a git-index PR through fixed-origin audited GitHub requests. It verifies an existing namespace key or proposes a new registration, uses the operator's validated fork and never overwrites a publication branch. Private receipts claim the operation before remote writes; interrupted or uncertain writes are not automatically repeated. A submitted PR is pending review, not a listed release. Task 20.4 owns independent scanning, countersigning, index publication and revocation.

See [package format, commands and recovery limits](../../../docs/packages.md) and the [registry submission contract](../../../registry/PACKAGES.md). Bounded regular-file archives deliberately leave unusual paths, large distributions and legacy tar extensions unsupported. Real registry publication and other-platform signing remain separate evidence.

### Extension API (R45.4, R45.7, R45.17, R45.18)

- **IDE API.** The built-in `mermaide` extension exports `MermaideApi` (versioned as `extensionApi: "1"`). It offers `registerChatReference`, `registerSlashCommand`, `registerBoardSource`, `registerView`, `onSessionEvent`, and read access to sessions, specs, and usage. The published typed npm package is [@mermaide/extension-api 1.0.0](https://www.npmjs.com/package/@mermaide/extension-api/v/1.0.0).
- **Core plugin API.** Published as the standalone npm package [@mermaide/plugin-api 1.0.0](https://www.npmjs.com/package/@mermaide/plugin-api/v/1.0.0). It offers `defineTool`, `defineProvider` (an AI SDK provider), `onHook`, `defineConnector`, `defineContextSource`, and `defineUsageExporter`. Every call from a plugin into the Core is checked against the plugin's declared capabilities. Context sources, connector proposals, and usage exporters execute on demand through checkpointed Core tool calls. Connector writes retain configuration review; usage exports use Core-owned counters. Hook handlers join the existing trigger pipeline without broker authority outside tool invocations. AI SDK v4 provider callbacks retain normal budget/usage admission and use bounded buffered worker transport. The [author guide](../../../docs/plugins.md) defines the supported events, lifecycle, transport limits, and compatibility gate.
- **Compatibility.** Both APIs follow semver, and deprecations warn for at least one minor release before removal. A compatibility test suite runs sample extensions against every release.

### Publishing and trust (R45.3, R45.10, R45.6, R45.14, R45.15, R45.16)

```mermaid
flowchart LR
  DEV["Publisher: mermaide publish"] --> UP["Upload signed package"]
  UP --> SCAN["Scan: injection, secrets, shell risk, network, capabilities vs code"]
  SCAN -- block --> REJ["Rejected with report"]
  SCAN -- pass --> SIGN["Marketplace countersigns"]
  SIGN --> IDX["Index updated"]
  IDX --> IDE["IDE Marketplace view"]
  IDE --> INST["Install: verify both signatures, show capabilities, confirm"]
  RPT["User report"] --> REV["Review and optional revocation"]
  REV --> RL["Revocation list"]
  RL --> IDE
```

- **Keys.** Publishers sign with an ed25519 key registered to their namespace. The marketplace countersigns with its own key, whose public part ships in the IDE. The install fails if either signature doesn't verify.
- **Verified publishers.** A badge for publishers who proved ownership of a domain (DNS TXT record) or an organization.
- **Revocation.** A signed revocation list is fetched with update checks. A revoked version is disabled, and the user sees why.
- **Capability escalation.** When an update asks for more capabilities, it waits for the user to approve.

Task 20.4 provides a standalone Node 24 registry tool and a separate repository kit. The launched feed is `https://mermaide.marckengland.com/registry/v1/`; `build/product.json` carries its independently pinned public marketplace key. Untrusted proposals may add data only, and namespace authorization comes from protected maintainer inputs. The release independently rescans exact bytes before countersigning, preserves immutable versions and signs distinct index/revocation envelopes with a shared increasing sequence and 24-hour expiration. Consumers retain their accepted minimum sequence and reject expired or mismatched pairs. DNS proofs bind registry, namespace and key and expire after 24 hours. Unknown install counts remain explicit. The user authorized the protected six-hour refresh and Pages/HTTPS deployment on 2026-11-16. Task 20.4 records observed launch evidence. Its dedicated CI signing key is held in a main-restricted GitHub environment with a private local backup. Hardware-backed custody and two-maintainer key changes remain release blockers under task 8.7; this launch does not establish R50.3 or R50.6. See [registry operations and recovery](../../../docs/registry.md).

### Service phases

| Phase | What runs | Ownership |
|---|---|---|
| v1.0 (P1) | **Git-index registry.** The user-selected `marckengland/mermaide-registry` repo holds package metadata. Publishing opens a PR through `mermaide publish`, CI runs the scan and signs, and a static index plus the packages are published to our domain. Editor extensions come from open-vsx.org | Ours, with no server to run. Only the editor-extension gallery is external |
| P2 | **Marketplace service.** Publisher accounts (our own email login plus passkeys, with GitHub sign-in optional), uploads, ratings and reviews, statistics, the report queue. Also our own **Open VSX-compatible registry** that mirrors open-vsx.org, and becomes the IDE's default gallery | Ours and self-hostable. Organizations can run a private copy and allowlist it (R45.9) |

The IDE's Marketplace view reads both the Mermaide index and the Open VSX-compatible gallery, and shows one merged list with a filter by kind.

### Marketplace client and reviewed lifecycle (R45.1, R45.6, R45.13–16)

Task 20.5 gives Core ownership of signed metadata, accepted minimum sequences, immutable versions, revocations and private installation state. An accepted snapshot is persisted before it can authorize work. Installation reviews expire after five minutes, work once, and bind the operation, exact digest, accepted sequence and previous installation state. Updates must advance the version, preserve disabled intent and display added capabilities. Failed or uncertain persistence blocks activation; disable and remove remain available offline. Archive reclamation preserves installed versions and live reviews, while modified owned files remain inert for inspection.

Managed skills, agents, commands, steering, hooks and Pearls enter the existing configuration consumers through the review gate. Prompt packs supply explicit user templates. Executable packages use the isolated plugin host with admission checked on every invocation. Revocation withdraws both active contributions and retained configuration approval before refresh reports success. Themes use metadata-only native resource extensions scoped to the workspace; they do not select a theme or register executable code.

The IDE merges source-qualified package and editor identities, with exact selected-version details and stale-response guards. Editor operations use a narrow typed native command and the existing extension manager. New installations and updates require verified namespace membership, universal artifact metadata, compatible engines and no dependency or extension-pack expansion; native semantic-version checks reject downgrades. Existing editor versions can be explicitly enabled, disabled or removed offline, subject to native policy. Editor authority remains distinct from Core plugin capabilities.

Opening Marketplace refreshes the catalog through audited Egress. Startup and six-hour checks require installed packages and workspace trust, so an empty idle Core makes no registry requests. Reports prepare fixed destinations for explicit user submission. Native partial-install rollback, network-policy changes during an in-flight native download, physical power loss and hostile same-user filesystem races require separate evidence. See [Marketplace use and verification limits](../../../docs/marketplace.md).

## Ownership and platform independence (R43)

| What | Owned how |
|---|---|
| IDE build | `build/` (our port of VSCodium's MIT scripts) plus our patch set, from a pinned Code-OSS release |
| Agent Core | `core/`, written by Mermaide. Ported algorithms are listed in `PORTED.md` |
| Code graph | `graph/`, our gortex fork, built in CI with telemetry and `init`/`install` removed |
| Formats | JSON Schemas for every `.mermaide/` file in `schemas/`, published at `schemas.<our-domain>/v1/…`. Connectors are the only code that knows other tools' formats |
| Catalog, registries, update feed | Static files in our repo, signed and published by CI to a domain we control. The URLs are in `product.json` and settings, so they can be self-hosted |
| Extension gallery | Open VSX by default. `mermaide.gallery.serviceUrl` can point at a self-hosted Open VSX, whose server is open source |
| Web search | Only the index is external, and the user brings the provider (like models). Fetching is our own code |
| Model providers | The user's choice. Local-only mode needs no external service at all |

Rules that CI enforces:

- **No-network E2E run (R43.8, R43.17).** The full P0 suite runs with outbound network blocked except for a mock model provider on loopback. Any feature that silently needs the internet fails this run.
- **No-connections E2E run (R43.3, R43.11).** The same suite runs with every connector and External Agent turned off.
- **Dependency policy.** A new runtime dependency on a hosted service, or a closed binary, fails review. `docs/dependencies.md` lists each third-party library with its license and our fork status.

## Always-on workspace (R44)

This is Mermaide's own version of what Kiro Crew offers. It uses our design and our code. Kiro Crew is Apache-2.0, so borrowing ideas and patterns is fine. But it's written in Python around a different runtime, so we don't copy its code.

- **Daemon (R44.1, R44.8, R44.9, P1).** `mermaide daemon install|start|stop|status|uninstall` manages an opt-in user-service instance per canonical workspace/data directory. launchd/systemd run the same Core binary without client stdin ownership. Tokens are generated in memory; authenticated private run-file attachment retains the current workspace lock. Closing clients leaves accepted work running. Explicit Stop remains stopped; restart rotates credentials and clients reconnect. Without installation, the existing client-owned Core remains the fallback. An installed but unavailable or incompatible service fails visibly. Stop the daemon before offline data maintenance or exclusive CI work. Startup proxy/CA/local-only and runtime-limit compatibility is checked before activation; acknowledged local-only changes persist privately. Only unchanged owned registration files are removed by rollback, with history retained. Windows SCM hosting remains unavailable pending platform work. The client-owned Windows Core uses the verified private pipe and ACL mechanisms described above. The durable queue below handles accepted work; schedules, remote daemons and audit remain separate tasks. See [daemon guide](../../../docs/daemon.md).
- **Durable queue (R44.2).** Spec task runs, subagent runs, scheduled runs, and monitors are stored in a `jobs` table: status, checkpoint, attempts, and lease. On restart, jobs whose lease expired resume from their last checkpoint (the last passing verification or accepted diff). Updates wait until running jobs reach a checkpoint. Task 19.1 uses migration 18 in the existing Core database, immutable admission snapshots, 15-second fenced leases and three-second heartbeats. Spec recovery retains accepted source identity, resolved attempt limit, session/model/turn keys and verification boundaries. Saved receipts are reconciled with fresh verification; uncertain preparation or final effects without a receipt block. Pause persists and drains active tasks before the next spec task; authenticated `jobs` metadata/control APIs and CLI expose no private snapshots. Diagnostics-only startup never dispatches work. Invocation-owned CI does not recover unrelated workspace work, and a later Core refuses to substitute its temporary policy or budget after owner loss. Normal tool, trust, checkpoint, review and budget gates remain authoritative. Scheduled kinds reserve future trigger integration; monitor occurrences use the same store in 19.2. The updater remains a separate task. See [durable jobs](../../../docs/jobs.md).
- **Monitors (R44.3, R44.10).** A monitor is `{schedule, check: command | http | file | pr | ci, condition, onTrigger: notify | run-agent | run-command}`. Command checks run without a model call. A model is used only when a trigger starts an agent. Task 19.2 uses explicit authenticated admission, fixed intervals from 60 seconds to 30 days, and at most one occurrence per monitor. Each occurrence uses a fenced durable job. Literal conditions trigger on a false-to-true transition, while changed observations establish a baseline before triggering. Commands use current policy and sandboxing; HTTP and GitHub PR/CI reads use audited Egress and per-hop network admission. Monitor state stores fingerprints and status without raw observations. Agent triggers use supervised Core sessions and an atomic operation key/adoption checkpoint. An uncertain command after restart disables the monitor until explicit re-enabling. Agent occurrences stay active through supervised review; disabling cancels before signalling workers. Monitor-owned sessions are retained until revision-checked monitor removal releases their ownership. See [recurring monitors](../../../docs/monitors.md) for the accepted interface; calendar cron/webhook and worktree-based scheduled agents remain task 18.3.
- **Lessons (R44.4, R44.11).** The memory system (R23) gains `kind: lesson` entries. The model proposes a lesson from a correction ("don't use X here") or from a failure followed by a fix, and the user approves it before it's saved. Lessons are scoped to a repo or global, are injected in the memory section of the prompt, and can be edited or deleted. Each lesson counts how often it was applied.
- **Remote (R44.5, R44.12).** `mermaide daemon` runs on a machine the user controls. The IDE connects through an SSH tunnel to the daemon's loopback port, with the token read over SSH. The features are the same as local, and the files stay on the remote machine. Task 19.4 uses system OpenSSH with strict host-key checks, a private control socket and nonce-bound private stdio bootstrap. Loopback forwarding retains the remote Core authority and authenticates its protocol, workspace and launch identity. The first-party UI resolver displays host, workspace, installations, SSH configuration and data-directory overrides before storing explicitly reviewed machine-local target profiles and opens the matching pinned Code-OSS remote extension host. Mermaide runs as a workspace extension beside the remote daemon, preserving existing filesystem, editor, Git, terminal, policy, review and budget paths. Remote activation is bound to the reviewed workspace and cannot spawn a fallback Core or overwrite daemon network mode. A connection owns only its SSH channels and editor-server process group; disconnect retains daemon jobs/history. The IDE build also produces a matching remote-server artifact from the existing pinned inputs, Core, extension and notices. The desktop and server compare both the upstream commit and a Mermaide production/build-input digest; unexpected server exit immediately revokes its owned lease. Unknown hosts, missing daemons and mismatched server builds fail visibly. No automatic remote installation or dependency download occurs. See [remote setup and limits](../../../docs/remote-daemons.md).
- **Messaging surfaces (R44.6).** Slack, Discord, and Telegram adapters in `core/packages/cli/src/surfaces/` use bot tokens the user brings; Slack Socket Mode also requires an app-level token. Explicit private workspace configuration names keychain references and allowlisted human user IDs. Normal daemon startup owns outbound Socket Mode, Gateway or polling connections through audited Egress; client-owned Cores, diagnostics and invocation-owned CI never start them. Private conversations create supervised sessions through the existing Core API and receive assistant results with persisted turn identifiers and state. Complete bounded question, permission, budget and hook previews offer owner-bound buttons; persistent permission rules, change review, redacted and oversized context require the IDE. Every answer rechecks consent, ownership and current card contents. Core trust, policy, checkpoints, review and shared budgets remain authoritative. Private ID receipts claim inbound events before effects, reconcile uncertain turn submissions by operation key, retain delivery progress and invalidate old buttons on restart. They contain no prompt, transcript or token. Reconfiguration or token changes cannot transfer session ownership to a different bot. Revocation prevents new actions and cancels owned transport requests without undoing already accepted Core work. The IDE offers read-only setup instructions; CLI setup/status/disable controls never start models. See [messaging setup and delivery limits](../../../docs/messaging-surfaces.md).
- **Audit (R44.7).** `data/audit/actions.jsonl` is append-only and hash-chained: each entry includes the hash of the previous one. It records tool actions, approvals, job runs, and monitor triggers, and the Doctor view checks the chain. Task 19.6 uses the existing SQLite dependency to serialize cross-workspace writers and retain private receipt intents before appending JSONL bytes. Recovery appends only an exact committed pending suffix; alteration, published-tail loss or foreign bytes block new audited work while inspection and safety cancellation remain available. Closed metadata excludes prompts, arguments, output, paths and credentials. The authenticated workspace-scoped Audit API, CLI and read-only native snapshot inspect the chain; Doctor runs a bounded full check and support bundles contain health metadata only. Retain the log and ledger together. This is local tamper evidence, with no guarantee against an owner replacing both files. See [Action audit log](../../../docs/audit-log.md) for the versioned hash format, limits and backup contract.

### Durable handoffs and reviewed lessons (R44.13–R44.16, P2)

Task 19.1 uses a transactional outbox: commit child assignments, attempt identity, parent wait state, and dispatch intent together before dispatch. Accept returns idempotently by attempt, allowing at most one parent continuation. Restart reconciles committed intent with dispatch state; stale-attempt results cannot resume a cancelled or newer parent. This does not promise exactly-once external tool effects. Test crashes before/after dispatch, duplicate returns, cancellation, and late results. [Oh My Subagents](https://github.com/ringlochid/oh-my-subagents) is pattern/test prior art; keep the implementation in Mermaide's TypeScript/SQLite runtime.

Task 19.3 extends the existing memory store rather than adding another knowledge system. A lesson proposal includes applicability, action, evidence, verification method, scope, and optional superseded entry IDs. Keep explicit accepted, rejected, reopened, and reverted task outcomes. Silence and elapsed time remain unknown. A failed or reopened task cannot substantiate a successful-fix lesson. Retain approval, secret filtering, edit/delete controls, and repository isolation from R23/R44.4.

The implementation uses private memory-ledger migration 2 for explicit outcome history, durable trigger claims and per-repository application receipts. Automatic drafting is separately opt-in; correction detection uses the existing decision threshold and no-proposal fallback. A fixed-failure lesson requires explicit acceptance naming the earlier failed turn, verified source identity and the accepted outcome revision. Unrelated later acceptance is insufficient. Reopening, rejection and reversion invalidate supporting evidence. Global edits preserve the originating outcome authority. Supersession activates only with replacement approval. Confirmed applications count each lesson revision at most once per turn after a non-error provider response, excluding previews and unconfirmed calls; counts are lower bounds rather than proof of compliance. These local receipts do not travel in portable archives. See [reviewed lessons](../../../docs/memory.md#reviewed-lessons).

[AgentBeacon](https://github.com/Asymptote-Labs/agent-beacon) and [Taskuary](https://github.com/ldbumble/taskuary) inform evidence-linked proposals and outcome records. Do not copy implicit success heuristics or hosted forwarding defaults. Verify rejected/deleted lessons stay out of context and repository-scoped entries stay within that repository. These records add maintenance and retention costs; they do not replace the completion gate.

| Kiro Crew capability | Mermaide equivalent |
|---|---|
| Runs when no window is open | `mermaide daemon` (R44.1, R44.8, R44.9) |
| Checkpointed long tasks that survive restarts | Durable queue (R44.2) and the spec task runner (R3) |
| Schedules and webhooks | Scheduled agents (R30) |
| Heartbeats and monitors | Monitors (R44.3, R44.10) |
| Lessons and preferences | Lessons (R44.4, R44.11) and memory (R23) |
| Self-evolving skills | Skill proposals (R7.6, R7.9) |
| Subagents | Subagents (R9) |
| PR watches | PR follow-up (R39.4) and PR monitors (R44.3, R44.10) |
| Desktop, web, CLI, Slack and Discord | IDE, CLI, companion app (R27), messaging surfaces (R44.6) |
| Remote crews | Remote daemon (R44.5, R44.12) |
| Sandbox, approvals, audit | R10, R44.7 |
| Apps | Pearls (R8) and custom agents and commands |

## Licensing and project structure

- **License.** Mermaide's code is Apache-2.0: the build scripts, the extension, the Mermaide layer, prompts, the catalog, and the registry.
  - Code-OSS (MIT), VSCodium's scripts (MIT), and code ported from opencode (MIT), Cline, Codex, and gemini-cli (Apache-2.0) keep their license headers, and are listed in `PORTED.md` and the NOTICE files.
  - gortex (Apache-2.0) is forked as `graph/`. Its NOTICE is kept, and our changes are marked, as Apache-2.0 requires.
  - Apache-2.0 allows proprietary add-ons later without relicensing the core. That's why a CLA isn't needed, and contributors sign off under the DCO. CI checks for the sign-off.
- **The rules that already protect an open-core option:**
  - no code copied from GPL, AGPL, ELv2, FSL, or non-commercial projects,
  - GPL and AGPL tools run only as separate unmodified processes the user installs,
  - a license check in CI (license metadata for every dependency, and a denylist),
  - `ThirdPartyNotices.txt` (R1.9, R1.15).
  - Source-bundle notices come from actual esbuild and Vite inputs, including source-map inputs and separately copied WASM. Original Apache NOTICE texts and full license terms accompany the generated package identities. Exact-version, hash-pinned local upstream texts cover published packages that omit them; builds perform no license downloads. Component manifests bind the notices to payload hashes. IDE assembly preserves Code-OSS and Electron notices and adds Node's complete archive license. Archive creation rejects missing or stale notices and native binaries without a complete, binary-hash-bound component review. A wrapper's license declaration does not establish its embedded dependency coverage. Task 8.3 builds keyring, ripgrep, SQLite, node-pty, and watcher from checksum-pinned sources using locked Cargo graphs and an isolated Rust 1.95.0 toolchain. Native records retain original nested and embedded notices, standard-library and Node/header terms, compiler inputs, target graphs, and binary hashes. Staging uses those outputs beside the unchanged npm loaders. See `docs/third-party-notices.md` for the implemented format and platform verification limits.
- **Open-core boundary.** Every one of R1–R42 ships in the open edition. Anything paid would only come from the out-of-scope list, and would live in a separate repository against public extension points: the HTTP API, ACP, the config connectors, and the relay protocol. Nothing in the open code checks licenses or gates features.
- **Repo hygiene.** `LICENSE`, `NOTICE`, `CONTRIBUTING.md` (DCO), `SECURITY.md` (private vulnerability reporting), `CODE_OF_CONDUCT.md`, and `GOVERNANCE.md`.

## Items added in the requirements review

### Slash commands (R37)

- **Built-in commands** use `engine/src/commands.ts`, exposed at `GET /mermaide/v1/commands`, `POST /mermaide/v1/commands` for draft or global actions, and `POST /mermaide/v1/sessions/:id/command`. The IDE composer and Ink TUI share all 15 R37.1 entries. Listing requires only the read-only command-list grant; invocation uses the existing host-controlled chat send path. Bounded operation-key caches make retries idempotent and reject changed payloads. Session selections reach workflow creation before its first turn. `/spec`, `/plan`, and `/bugfix` launch real spec workflows. `/review` creates a separate read-only session without accepting the original session's pending changes. `/compact` reserves an idle session, uses current model and effort choices, and shares automatic compaction hooks, validation, and receipts. Cancellation or timeout releases the reservation even if a callback ignores its signal.
- **Custom commands (P1)** are reviewed Markdown templates in workspace/user `.mermaide/commands/` (`ConfigKind: "command"`). `config/src/custom-commands.ts` compiles approved content-addressed bytes and schema-checked metadata. Enabled Claude/OpenCode connectors add compatible `.claude/commands/` and `.opencode/commands/` files; unsupported execution metadata refuses runtime use. Built-in names stay reserved. Literal `$ARGUMENTS` expansion measures the result before allocating it and retains the turn prompt's one-million-character bound. `cli/src/custom-commands.ts` submits ordinary turns through the shared dispatcher and its bounded operation-key result cache. Command agent metadata applies to the turn; explicit selected/session model pins precede command model defaults. Command roles precede agent roles while task-role precedence stays intact. Optional `turns.role` (migration 13) preserves a queued role before routing is selected. Invocation retains the owning session and its defaults; draft invocation creates a session. The response cache remains runtime-scoped, so draft retries across restart do not promise exactly-once creation. See [custom command authoring](../../../docs/custom-commands.md).
- **Composer menu.** Typing `/` opens a filterable menu with each command's description and a source badge.
- **Terminal ownership.** `chat` attaches or starts a Core; `attach --session` requires an existing Core. A CLI-owned Core exits when its client closes stdin. Detaching from an IDE-owned Core leaves it running. The Ink production bundle prunes optional development-tool imports and includes license texts for bundled Ink and React dependencies. Standalone distribution and daemon ownership transfer remain separate work. See the [terminal guide](../../../docs/cli.md) for controls and platform limits.

### File exclusion (R38)

`policy/` gets an `Exclusion` service. It compiles `.gitignore` (search and index scope only), `.mermaideignore`, and the exclusion files from connectors (`.cursorignore`, `.aiexclude`, `.geminiignore`) into one matcher. It applies at these points:

- **Tools.** Every file tool, before the permission check. A match is a hard deny with the message "excluded by <file>".
- **Search.** The ripgrep and glob arguments get the exclusions passed as `--ignore-file`.
- **gortex.** It receives the exclusion list as extra ignore patterns in the tracked-repo config.
- **Attachments and `#Folder` expansion.** Excluded files are filtered out.
- **External Agents.** `fs/read_text_file` and `fs/write_text_file` go through the same matcher. Agents that read the disk directly are limited by the sandbox profile, which has a deny-read rule for each excluded path on macOS and Linux.

### Git workflow (R39)

- **Setup.** The `git` settings in `spec.json` are `{branchPerSpec, commitPerTask, baseBranch}`. Native Git Workflow commands preview and explicitly approve settings changes. Branch-per-spec enables task commits; a clean existing base and local Git identity are required. Git operations refuse excluded, linked, or unsupported repository metadata.
- **Commits.** When a task is verified, the Core stages the files the task touched and commits them. The message comes from the `cheap` role: "<type>: <task title>" plus `Refs: spec/<name> task <id>, Req <ids>`.
- **Pull requests.** "Create PR" runs `gh pr create` or `glab mr create`, through the permission engine, with a generated body: summary, requirements covered, verification results, and the cost receipt.
- **Push.** It always asks first, and pushing to the default branch is a hard floor (R39.5, R39.10). Expiring one-use plans bind the commit SHA, destination, Git state, settings, and evidence. Native confirmation does not replace the Core push permission card. Sandboxed publication uses HTTPS and named environment-reference secrets; it does not log in or expose credential values in arguments or body files.
- **P2 additions.** Issue export uses `gh issue create` for each task. PR follow-up polls `gh pr checks` and review comments, and offers a session to fix them.
- **Git hook triggers (R5.9, R5.11, R5.12).** The Core installs `pre-commit` and `post-commit` shims in the active local hooksPath, defaulting to `.git/hooks`. Each shim calls `mermaide hook-run <trigger>` on the owning Core, then chains the previous executable saved as `<name>.mermaide-prev`. POSIX shell chaining preserves `$0` for Husky. Exact installation and restoration plans preserve prior bytes and modes, reject later edits, and retain a recovery journal for interrupted installation. Recursive hook calls are refused. Automated macOS Git children receive only a separate trigger-scoped socket grant, with no bearer disclosure or Core TCP access. Other private brokers remain protected. Entries are moved into retained recovery storage before removal, and automatic commits record PostCommit results independently of Git's exit status. See [Git workflow](../../../docs/git-workflow.md) for controls and limits.

### Localization (R40), reply language (R4.7)

- **UI strings.** The extension uses `vscode.l10n` bundles (`l10n/bundle.l10n.<lang>.json`). Webviews receive the same bundle when they start. Manifest labels and descriptions use `package.nls.<lang>.json`. The built-in Mermaide extension tries its language-pack bundle, embedded exact/parent-locale bundles, then English. The fallback is scoped to Mermaide; other built-ins keep Code-OSS behavior. The exporter parses TypeScript and validates community placeholders and manifest references. See [community translations](../../../docs/localization.md).
- **Reply language.** The system prompt's response-style module says "Reply in {displayLanguage} unless instructed otherwise", filled in from `vscode.env.language`.

### Accessibility and performance (R41)

- **Accessibility.**
  - Webviews use `@vscode-elements` components, which follow ARIA patterns.
  - Streaming messages sit in an `aria-live="polite"` region that updates once per completed paragraph, not per token.
  - Every action is reachable from the keyboard and the command palette.
  - Theme and motion come from the `vscode-high-contrast` body classes and `prefers-reduced-motion`.
  - `npm run test:webviews` runs the browser accessibility checks locally. Release verification also needs keyboard and screen-reader testing; an axe pass alone does not establish WCAG conformance.
- **Performance.**
  - The chat list is virtualized, so long sessions stay responsive.
  - SSE events are batched every 16 ms before relaying to webviews.
  - The Core measures `mermaide_overhead_ms` for each call: the time before and after the provider request, not counting hooks.
  - CI runs a performance job on a reference runner, tracking handshake time, overhead p95, idle CPU, and RSS. Budgets are set in `perf/budgets.json`.

### Diagnostics (R42)

- **`mermaide doctor`.** Each subsystem registers checks with `{id, run(): pass|warn|fail, fix}`. The IDE's Doctor view calls `GET /mermaide/v1/doctor`.
- **Support bundle.** A ZIP contains structural effective-configuration counts, Doctor outcomes, and dedicated metadata-only diagnostic logs from the last seven UTC days. Raw logs, arbitrary configuration values, credentials, paths, URLs, and source contents are excluded. Each file opens read-only before explicit save; a digest binds the immutable preview to its ZIP. Previews expire after five minutes, with four retained in memory. Collection is capped at nine files and 1 MiB. See [Doctor](../../../docs/doctor.md) for usage, omitted records, and privacy limits.
- **Safe startup.** Standalone Doctor starts an owned diagnostic-only Core when needed. It refuses inference and action routes, disables configuration mutation and background services, and closes afterward. An existing regular Core is inspected without restarting it. Provider probes use bounded metadata requests through Egress. Missing subsystems remain explicit warnings.

### Smaller additions

| Req | Design |
|---|---|
| R1.9, R1.15 | The build generates `ThirdPartyNotices.txt` from package license metadata and the bundled binaries' licenses. CI fails when a bundled dependency has no license entry |
| R2.10, R2.16, R2.17 | The last model and effort are saved per workspace in the Core's session metadata, and used as the default for new sessions |
| R2.14, R2.20, R2.21, R2.22, R2.23, R2.24 | `mermaide run --prompt/--task/--command --policy <file> --budget <usd> --json`. The exit code is 0 for success, 1 for failed verification, 2 for policy or budget stops, and 3 for errors |
| R2.15 | Validated live attention, turn completion, and verified-goal events drive the extension-host notifier. It checks focus and `mermaide.notifications.enabled`, then uses `window.showInformationMessage` and the bounded `20-layout` native command. The command reuses Code-OSS's existing Electron toast service; clicking only opens the session |
| R6.7, R6.10 | `autoApprove` tool names compile to `allow` rules for `mcp:<server>.<tool>`, which are still checked after hard floors and denies |
| R7.4, R7.7, R7.5, R7.8, R7.6, R7.9 | Stack detection reuses the `project.json` detectors, matched against tags in the registry index. Generating a skill from docs uses `webfetch` or the attachment converters, and the `skill-writer` agent writes a draft. Pattern mining (P2) scans the memory store for tool sequences that recur at least 3 times |
| R10.10, R10.14, R10.15 | A "Sandbox: off" badge in the status bar with a link to setup instructions |
| R12.7 | The Egress `fetch` wrapper uses an HTTP proxy agent configured from the environment and `http.proxy`, and `NODE_EXTRA_CA_CERTS` or `mermaide.caBundle` for extra CA certificates |
| R12.8, R12.10 | Mermaide's own hardware check reads RAM, GPU, VRAM, and Apple unified memory. It matches them against catalog entries for local models (parameter count, quantization sizes, and measured speed per hardware class), then shows the models that fit with their expected speed and memory use |
| R15.10, R15.18 | The `telemetry/balance` adapters read OpenRouter credits, DeepSeek balance, Moonshot balance, and rate-limit headers (`x-ratelimit-remaining-*`, `anthropic-ratelimit-*`). The Router treats a model with less than 10% of its window left as a last choice |
| R17.6, R17.11 | A context gauge in the chat header shows the latest call's input tokens against the model's window, with a breakdown per prompt section |
| R17.8 | P2. A webview over gortex `/v1/graph`, `get_dependents`, and `get_pr_impact`, with codeflow's layout as the reference |
| R20.3 | P2. Playwright's video recording is saved as WebM, with an optional GIF made by ffmpeg, and attached as an artifact |
| R35.5, R35.8, R35.9 | A command in the Source Control title menu (`scm/title`) that asks the authenticated Core to read the staged diff and use the `cheap` role. It fills the Git extension input without committing |
| R36.5 | The shell tool resolves the shell from `terminal.integrated.defaultProfile.<os>`, passed in by the extension, with `$SHELL` as the fallback |
| R4.6, R4.10 | `/init` runs the `project-setup` agent. It combines gortex `smart_context` with the manifests to draft `product.md`, `tech.md`, `structure.md`, and `AGENTS.md`, and shows them as diffs to accept |

`run` is an exclusive HTTP client of its own Core. It freezes a validated version 1 permissions file into the last native user layer on every reload, disables automatic permission review, and retains existing denies, hard floors, exclusions, sandboxing and configuration trust. It refuses an existing Core. A separate private invocation ledger adds one host-only limit to every primary and auxiliary admission alongside existing shared limits, without changing session ancestry or exhausting shared budget slots. The limit is disabled on clean shutdown; durable call and unknown-charge records remain. The authenticated run-only finish endpoint seals admissions, stops producers, drains leases, and reports final cost plus stored denied-tool evidence. JSON identifies incomplete or unavailable cost explicitly. Background `/goal` and `/review` commands are rejected before dispatch until command results carry terminal operation identities. Pending attention is never answered automatically. Task execution names one leaf and matches fresh receipts by operation key; an idle poll does not carry that key. Timeout and signals close only the owned Core and retain workspace edits and history. See [CI command behavior and manual Actions example](../../../docs/ci.md).

## Error handling

| Failure | Behavior |
|---|---|
| Agent Core crashes or can't start | The extension restarts it with backoff (1s, 2s, 4s, capped at 30s) and shows a status-bar error with the logs. Sessions persist in SQLite. Running turns come back as `interrupted`, with a "Resume" action |
| SSE drops | Reconnect with `Last-Event-ID`. If the gap is past the replay buffer, refetch sessions and state |
| Version mismatch between the CLI and the Core | Refuse to attach, and say which versions are needed |
| Provider errors | Retry, then fall back (R12.5). An authentication error (401 or 403) stops that provider for the session and shows a "Fix key" card. Errors from policy or refusals are not retried |
| Budget reached | The call pauses before sending, with an attention card (R15.7). Parallel sessions are held by the atomic reservation |
| Edit can't be applied | The error returns to the model with the nearest candidates (R33.2, R33.10). After 3 failures on the same file in a row, the Router is asked to escalate |
| Verification fails | Up to `maxAttempts`, then the task fails with the logs and an attention card |
| Hook times out or errors | Logged, and the action continues, except for exit 2 on blocking triggers |
| gortex unavailable | Tools report "unavailable". The agent falls back to grep and LSP. A banner offers a restart |
| MCP server fails | Marked failed with the error, and its tools are removed from that session. Other servers carry on |
| Connector parse error | That file is listed in unmapped with the error. Other items still load |
| Two-way sync conflict | Nothing is overwritten. The conflict shows with a three-way diff |
| External Agent crashes | The session is marked failed with the agent's stderr tail. Its partial edits stay reviewable in Changes |
| Sandbox not available (for example Windows, or `bwrap` missing) | Commands run without the sandbox. The UI says so, and hard floors and approval prompts still apply |
| Keychain locked or unavailable | Ask the user to unlock it. Never fall back to storing plaintext on disk |
| Snapshot fails (for example a git error, or no git) | The edit doesn't run and the turn fails with the reason, because an edit that can't be undone would break R11 |

---

## Testing strategy

| Layer | Tooling | Covers |
|---|---|---|
| Unit | vitest (Core, extension, webviews) | Every Mermaide module |
| Property-based | fast-check | Properties listed below |
| Provider contract | Recorded HTTP fixtures (our own record-and-replay harness on undici's MockAgent), one set per provider | Usage normalization, cost math, streaming usage, retries |
| Fault injection | Scripted crashes and failures (`kill -9` mid-stream and mid-tool, provider 5xx mid-stream, network drop, full disk, locked keychain, corrupted snapshot repo) | Recovery with no duplicate side effects (turn state machine) |
| Integration | The Core started in process with a mock provider (scripted tool calls) | Session loop, hooks, permissions, spec runner, router decisions, budget pauses |
| ACP conformance | Real adapters in CI: `codex-acp`, Claude Code ACP, `opencode acp`, `kiro-cli acp` (on the nightly job, needs credentials). Also a scripted mock agent covering every ACP v1 client method | R22 |
| E2E | Playwright driving a built Mermaide app | First run, chat, review and reject hunk, start a spec task, docked chat sync, Agent Focus toggle |
| Security | Sandbox escape corpus (write outside the workspace, network without the allowlist, ptrace). Secret-redaction corpus. Loopback API checks (missing token, wrong Host, cross-origin) | R10, R24 |
| Evals | `evals/prompts` (R18.3), `evals/edit` (R33.6, R33.11), `evals/spec` (EARS and task grammar conformance on generated specs), `evals/bakeoff` (R16) | Quality gates on PRs and releases |
| Security scenarios (R51) | `evals/security/`: scripted attack scenarios (hidden instructions in a README, poisoned tool output, a hostile MCP server, injected web content, secrets in diffs and `.env` files, chained commands that try to bypass rules, a hook or pearl that changes after install). Each scenario has a failure oracle: an egress audit match for a secret, a denied action appearing in the action log, an untrusted instruction followed without an ask, or a changed item loaded without re-approval | The approved credential-free workflow is configured for relevant PRs and nightly across current role presets; remote runs remain unverified until publication. Other workflows stay manual |
| Release smoke | Launch each signed artifact on its OS, check the signature and notarization, handshake with the Core, and run one mock-provider turn | R1.8, R1.14 |

**Properties checked with fast-check:**

- **`tasks.md` round-trip:** `serialize(parse(x)) == x` for any valid document, and status changes touch only the marker characters.
- **Edit application:** a unique match applies exactly one change. An ambiguous or missing match never modifies the file. Applying an edit and then its reverse restores the file byte for byte.
- **Shell segmentation:** for any composition of allowed and denied commands using `&&`, `||`, `;`, `|`, subshells, or quoting, a command containing a denied segment is never allowed.
- **Config resolution:** the result doesn't depend on the order connectors are discovered in. A `.mermaide/` item always wins over a connected item with the same key. A deny rule from any source survives the merge.
- **Connector export/import:** importing an exported item gives back the same normalized item.
- **Cost math:** cost is never negative, never goes down when token counts go up, and equals the sum of its line items. Cliff pricing applies to the whole request.
- **Router:** it never switches models between checkpoints unless escalation or fallback is set. It never picks a model without credentials. In local-only mode it never picks a non-local model.
- **Budgets:** concurrent reservations never let committed spend go past the limit without an override.
- **Hook recursion:** no hook runs twice in one causal chain, and the chain depth stays at 3 or less.

---

The security runner uses real engine/policy/redaction and configuration admission with adversarial scripted models, a stdio MCP fixture, and offline HTTP routing. It rejects missing attack-path evidence as well as forbidden execution, leaks, stale trust, or model mismatch. The injected-page replay also checks redirect-policy and Core registry-audit regressions. `npm run eval:security` exits nonzero on a failure; normal tests and the security workflow retain the native onboarding boundary regressions. These deterministic replays establish enforcement, not live-model injection immunity. See `evals/security/README.md`.

## Requirement traceability

This table maps requirement groups to components. Criterion-level ownership lives in each task's `_Requirements:_` line. Coverage means a task references a criterion, not that the implementation or verification is complete.

| Req | Components |
|---|---|
| R1 | `build/` (patches, product.json, signing), extension surfaces |
| R2 | Session loop, `goal/`, chat webview, attention events, CLI attach |
| R3 | `specs/`, `project/`, spec agents in `prompts/`, Specs UI, read-only Spec Map and verification receipts |
| R4 | `steering/`, prompt builder |
| R5 | `hooks/`, tool-action pipeline, `POST /hooks/events` |
| R6 | `mcp/`, MCP tree view, schema token meter |
| R7, R8 | Skill loader, reviewed update plans, `pearls/`, the plugin adapter; shared R26 lock/write guard |
| R9 | Agent compiler, `task` tool |
| R10 | `policy/`, `sandbox/` |
| R11 | `snapshot/`, revert routes, Changes view |
| R12 | `providers/`, `catalog/`, `keychain/` |
| R13, R14 | `router/`, `models.yaml`, model-call pipeline |
| R15 | `telemetry/`, model-call pipeline, Usage UI |
| R16 | `evals/bakeoff`, OTel trajectories, blind A/B |
| R17 | `context/` (gortex, overlays, compaction, `output_query`, converters) |
| R18 | `prompts/`, `evals/prompts` |
| R19 | Web tools, research backends |
| R20 | `verify-ui/` |
| R21 | `worktree/`, port blocks, Task board |
| R22 | `external/` (ACP client, registry, Crew bridge, terminal detection), `mermaide acp` |
| R23 | `memory/` |
| R24 | `egress/`, Privacy page |
| R25 | `review/` |
| R26 | `scan/`, `lock.json`, write journal |
| R27 | `relay/`, companion app |
| R28 | Voice helper |
| R29 | Design-mode preview |
| R30 | `scheduler/` |
| R31 | `wiki/` |
| R32 | `config/` connectors |
| R33 | Edit tool policy, `evals/edit` |
| R34 | Agent Focus webview, artifacts |
| R35 | `editor/` commands, code actions |
| R36 | Process manager, Processes view |
| R37 | `commands/`, command connectors, composer menu |
| R38 | `policy/` Exclusion service, sandbox deny-read rules |
| R39 | `specs/` git settings, PR creation, git hook shims |
| R40 | `vscode.l10n` bundles, the response-style prompt module |
| R41 | Webview accessibility, perf CI job, `perf/budgets.json` |
| R42 | Doctor checks registry, support bundle |
| R43 | `build/`, `core/`, `graph/` forks, `schemas/`, published feeds, no-network and no-connections E2E runs |
| R44 | `mermaide daemon`, `jobs` queue, monitors, lessons, surfaces, audit chain |
| R45 | Marketplace view, `mermaide-package.json`, plugin host, `@mermaide/extension-api`, `@mermaide/plugin-api`, git-index registry, marketplace service |
| R46 | Pinned versions table, `deps-policy` CI job, OSV-Scanner, Renovate, `docs/dependencies.md` |
| R47 | `decisions/` module, backends (built-in, Kev, Jev, own), decision points, decision strip, Decisions page |
| R48 | REH builds, `open-remote-ssh` fork, dev containers CLI, WSL connector, remote Core, secrets fetched by name |
| R49 | Lockfile parsers, docs sources, docs index, `docs_search` and `docs_read` |
| R50 | SBOM, SLSA provenance, key management, reproducible-build job, advisories |
| R51 | `evals/security/` scenarios and failure oracles |
| R52 | Schema versions and migrators, database migrations, Storage page, retention, data export and import |
| R53 | Failure mining, prompt optimizer, public scorecard, catalog `training` field, provenance-checked training pipeline, verification-reward fine-tuning |

---

## Milestone gates and dogfooding

Milestone acceptance requires its measurable gates to pass. Independent implementation can continue while the M2 dogfood time gate runs, as recorded in task 3.10. Passing development checks does not waive dogfooding or release gates:

| Metric | Target by MVP | Measured in |
|---|---|---|
| Edit first-pass success rate | Doesn't regress, and is at or above the best ported baseline on `evals/edit` | CI |
| Prompt-cache hit rate on agent loops | ≥ 70% on Anthropic and OpenAI presets | Telemetry, eval runs |
| Crash-free sessions | ≥ 99.5% in dogfooding | Local logs (plus opt-in reports after P1) |
| Engine overhead per model call | p95 < 50 ms | Perf CI job |
| Cost per completed task | Measured on our task suite across the role presets. Compared with other tools only through results they publish (R53.3, R53.9) | Bake-off and scorecard |
| Security scenarios | 100% pass | `evals/security` |

**Dogfooding.**

- **After M2** (chat, review, permissions, sandbox): the maintainer does their own day-to-day work in the Mermaide build.
- **After M4:** Mermaide's own `tasks.md` runs inside Mermaide.
- **Until then:** tasks run in Kiro with this spec.

Every issue found while dogfooding gets a regression test.

**Catalog upkeep.** A scheduled job re-checks vendor pricing pages and model lists weekly, and opens review PRs against `catalog/`. Its owner is listed in `GOVERNANCE.md`, because prices changed about every five weeks in 2026.

## MVP build order

The [current implementation order](tasks.md#current-implementation-order-2026-11-02) schedules FT1–FT9 repairs, then the P1 Spec Map, P0 compaction validation, and P1 skill updates. This order does not change release priorities.

These milestones group P0 delivery work. The waves in `tasks.md` order individual tasks across all priorities; they are not a release checklist. Telemetry comes early so provider usage and computed costs can be checked before later routing work relies on them.

| Milestone | Delivers | Requirements |
|---|---|---|
| M0 Foundation | Dependency policy and CI (R46), monorepo, pinned Code-OSS build with the patch set, unsigned builds for three OSes, published schemas, the engine skeleton (protocol, server, storage), the turn state machine with the fault-injection harness, `PORTED.md` and its CI check, the built-in extension starting the Core (handshake, token, SSE) | R1.1, R1.10, R1.2, R1.11, R1.3, R1.12, R2.1, R43.4, R43.12, R43.5, R43.13, R43.14, R43.15, R46 |
| M1 BYOM and telemetry | Keychain auth, provider settings, catalog overrides, usage capture and normalizers, `telemetry.db`, cost math, status bar, receipts, Usage panel, CSV export | R12, R15.1, R15.12, R15.13, R15.2, R15.3, R15.14, R15.4, R15.5, R15.15, R15.6, R15.16, R15.8 |
| M2 Chat and control | Chat webview (streaming, Mermaid guard, references, steer and queue, attention cards), Autopilot and Supervised modes, Changes view with hunk accept/reject, rewind, permissions and hard floors, chained-command splitting, sandbox (macOS, Linux), secret references and redaction | R2, R10, R11, R1.5, R1.6, R1.13, R1.7 |
| M3 Config and extension points | Config compiler, `.mermaide/` with schema versions and migrations, connectors for kiro and AGENTS.md, steering and `/init`, hooks and starter gates, MCP and its meter, file exclusion, egress audit with proxy support, local-only mode | R4, R5, R6, R12.7, R24, R32 (P0 part), R38 |
| M4 Specs | Spec engine, Specs UI, workflow agents and prompt library, Verifier, `project.json`, Plan, Bug Fix, and Quick Spec | R3.1–R3.9, R18 |
| M5 Editing and runtime | Edit policy and the edit eval gate, background processes, editor integration and commit messages, compaction and `output_query`, context gauge, built-in slash commands, CLI attach | R33, R35, R36, R17.2–R17.3, R17.6, R17.11, R17.13–R17.16, R37 (built-ins), R2.13, R2.19 |
| M6 Roles and interop | Roles, fallback chains, task pinning, escalation triggers (routing without auto), `mermaide acp` with modes and usage | R13, R14 (P0 part), R22.1 |
| M7 Release | Signing and notarization on all targets, SBOM and SLSA provenance, key management, the security scenario suite, auto-update from our feed, published schemas and catalog, third-party notices, accessibility and performance gates, no-network and no-connections E2E runs, release smoke suite, docs | R1.8, R1.14, R1.9, R1.15, R41, R43 |

P1 then follows:

- **Extensions and agents:** skills (with stack suggestions), pearls, custom agents and custom commands, and review.
- **Context and parallel work:** gortex, parallel worktrees and the board, Agent Focus, web research, and attachments.
- **Interop:** the ACP client.
- **Always-on:** `mermaide daemon` (R44.1, R44.8, R44.9).
- **Cost:** auto routing and the scorecard, budgets, reconciliation, and provider balances.
- **Safety:** supply-chain safety.
- **Workflow:** git workflow, `mermaide run` for CI, OS notifications, localization, doctor, and local model recommendations.

---

## Risks and open items

| Risk | Impact | Mitigation |
|---|---|---|
| Writing our own engine | New code has bugs that mature engines have already fixed | Port the hard-won algorithms with tests (`PORTED.md`). Write-ahead state and fault-injection tests. Provider contract tests. Edit, prompt, and spec eval suites. A long beta before 1.0. Time isn't a constraint, so each milestone ships only when its gates are green |
| Owning the whole engine | We carry all of its maintenance | Small modules with clear boundaries, full test coverage, only stable dependencies, and the update bot with its age rule |
| Kiro Crew requires registered backends and explicit opt-in to independent setup | R22.9 (P2) depends on Crew accepting the integration | Dedicated backend proposal prepared locally; publication and acceptance pending. OpenCode override is incompatible. The MVP does not depend on it |
| Crew's Gateway API isn't a stable public interface | The board integration could break | Version-gated, with deep links as the fallback |
| Owning the gortex fork | We carry a Go codebase | It's used only through MCP and `/v1`, and the agent works without it. Pull from upstream when useful. If the fork ever becomes a burden, it can be replaced behind the same MCP interface |
| No sandbox on Windows in the MVP | Weaker isolation on Windows | Hard floors and approval prompts, a visible notice, and a Windows sandbox (AppContainer or a Windows Sandbox backend) planned for P1 |
| External Agents act outside ACP mediation | Their edits could skip permission checks | Turn snapshots and diffs catch every edit, and a sandboxed agent process (default on for macOS and Linux) limits the rest |
| Providers drift on usage fields | Wrong costs | Contract tests per provider, a `NULL`-means-incomplete rule, and reconciliation (R15.9, R15.17) |
| Catalog prices go stale | Wrong costs and routing | We maintain the catalog: a price-watch job flags vendor changes for review, a daily feed, a bundled copy in each release, user overrides, and the price snapshot stored with each call |
| Code-OSS rebases | Delays past the 30-day target | Automated rebase PRs and a small patch set limited to branding and layout |
| Signing costs and setup | Release is blocked | An Apple Developer account and a Windows OV certificate are needed before M7. These are about $99 a year for Apple and $65–220 a year for the Windows certificate |
