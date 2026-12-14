# Design: Mermaide — BYOM AI-Native Agentic IDE

## Overview

This design covers all 53 requirements in `requirements.md`:

- **P0 (MVP) and P1** are designed down to components, interfaces, data formats, and error behavior.
- **P2** gets interfaces and the key decisions, so that the MVP doesn't box it in.

The committed decisions it builds on:

- **IDE:** Mermaide is its own IDE, built from Code-OSS using VSCodium's approach (build scripts plus a patch set).
- **Agent Core:** Mermaide's own engine, written by us in plain TypeScript on Node 24 LTS and run as a sidecar process. Proven algorithms are ported from opencode (MIT), Cline (Apache-2.0), and Codex (Apache-2.0), with attribution.
- **Code graph:** gortex.
- **Config:** `.mermaide/`, with connectors to other tools' config folders.

The reasons for each are in `research.md`.

**Ownership rule (R43).** Every component Mermaide ships lives in Mermaide's repositories and is built from source in our CI:

- `core/`, the agent engine, is written by Mermaide.
- `build/` (derived from VSCodium's scripts) and `graph/` (a gortex fork) are Mermaide-owned forks.
- Upstream fixes are pulled selectively, never on a required schedule.
- Mermaide defines and publishes its own `.mermaide/` schemas.
- The catalog, the registries, and the update feed are static files published from a domain Mermaide controls, and can be self-hosted.

Other tools (Claude Code, Codex, Cursor, Gemini CLI, Hermes, Kiro CLI, Kiro Crew) connect only through optional adapters: ACP, connectors, and the Crew bridge. CI proves that turning them all off leaves every feature working.

**One architectural rule runs through everything.** Every agent capability lives in the Agent Core, and the IDE is a client of it. That's why the same features work in the IDE, in the `mermaide` CLI, and for Kiro Crew, Zed, or JetBrains driving Mermaide over ACP. It's also why an External Agent's edits pass through the same permissions, snapshots, and telemetry as Mermaide's own.

**No Mermaide-run backend service is needed for P0 or P1.** Models are called with the user's keys, updates come from GitHub Releases, and the pearl and skill indexes are static JSON in a GitHub repo. The first hosted component is the optional, self-hostable relay for the phone companion (P2, R27).

### Facts checked upstream (2026-09-26)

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
| Agent Core (`mermaide serve`) | One per workspace window. The CLI attaches to it or starts its own | Providers, MCP servers, gortex, External Agents, keychain | The API binds only to `127.0.0.1`, on a random port. Every request needs a per-launch token, and Host and Origin headers are checked (to block DNS rebinding) |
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
    webview/                    # React apps built with Vite (one entry per surface)
      chat/  focus/  board/  usage/  settings/  shared/
  core/                         # Mermaide's own agent engine (see Agent Core)
    PORTED.md                   # every file ported from another project: source, commit, license
    packages/protocol/          # zod schemas -> OpenAPI document + generated TypeScript SDK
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
| | Vite, @vitejs/plugin-react | 8.2.2, 6.1.1 | Vite 8.3 is too new |
| Webviews | React, react-dom | 19.2.8 | 19.3 came out 17 days ago |
| | @vscode-elements/elements, react-elements | 2.5.1, 2.4.0 | MIT, actively maintained (last push 2026-09-25) |
| | react-markdown, remark-gfm | 10.1.0, 4.0.1 | |
| | shiki | 4.4.3 | |
| | mermaid | **11.17.2** | 12.0 came out 16 days ago |
| | zustand | 5.0.15 | Extension-host store for webview state |
| | @vscode/l10n | 0.0.18 | Microsoft's official l10n helper. The 0.x version number is how it's versioned, not a sign of instability |
| Core | Agent engine | Mermaide's own code | Written in plain TypeScript with no framework runtime. Built only on the stable libraries in this table. The reasons are in `research.md` |
| | CLI TUI: ink | 7.1.1 | React for terminals |
| | LSP client (headless and CLI): vscode-jsonrpc, vscode-languageserver-protocol | 9.0.3, 3.18.4 | Microsoft's official packages. Inside the IDE, the extension forwards diagnostics from Code-OSS instead |
| | File watching: @parcel/watcher | 2.6.0 | The same watcher Code-OSS uses. Event-driven, no polling |
| | Search: @vscode/ripgrep | 1.18.0 | Bundled ripgrep binary |
| | Tool-call JSON repair: jsonrepair | 3.15.0 | For models that emit malformed tool arguments |
| | Logging: pino | 10.3.1 | Structured logs with rotation |
| | Token estimates: gpt-tokenizer | 3.4.0 | Used only for "approx." counts. Billing numbers always come from the provider (R15.1) |
| | Web fetch: @mozilla/readability, linkedom, turndown | 0.6.0, 0.18.13, 7.2.4 | Our own page-to-Markdown pipeline (R19) |
| | Tracing: @opentelemetry/api, sdk-trace-base, exporter-trace-otlp-http | 1.9.1, 2.10.0, 0.221.0 | Only for the optional OTLP export and trajectories. The exporter packages are OpenTelemetry's official ones, which are still versioned 0.x |
| | TOML (Codex config connector): smol-toml | 1.8.0 | |
| Core | AI SDK: `ai` | 7.0.116 | The 7.x line is 92 days old |
| | @ai-sdk/anthropic, openai, google, openai-compatible, azure, amazon-bedrock | 4.0.65, 4.0.78, 4.0.82, 3.0.57, 4.0.82, 5.0.97 | Ollama and LM Studio go through `openai-compatible`, so there's no community provider dependency |
| | @modelcontextprotocol/sdk | 1.30.1 | |
| | @agentclientprotocol/sdk | **1.4.0** | 1.5 came out too recently |
| | zod | 4.4.3 | |
| | HTTP server: fastify, @fastify/swagger | 5.12.5, 9.8.2 | Fastify 5 has been stable since 2024-09. Serves the OpenAPI document |
| | SQLite: better-sqlite3 | 13.0.3 | Plain SQL migrations. No ORM, since Drizzle 1.0 is still an RC |
| | Keychain: @napi-rs/keyring | **1.3.0** | 2.x came out 26 days ago |
| | Shell parsing: web-tree-sitter, tree-sitter-bash | 0.26.13, 0.25.1 | 0.27 is too new |
| | Proxy and HTTP: undici | 8.10.2 | |
| | Utilities: yaml, picomatch, diff, nanoid, ws | 2.9.1, 4.0.7, 9.0.0, 6.0.1, 8.21.3 | |
| | DOCX: mammoth | 1.12.3 | |
| | PTY: node-pty | 1.1.0 | The npm `latest` tag. The Code-OSS tree bundles its own node-pty 1.2.0-beta for the editor terminal. That comes with the Code-OSS pin, and is listed as an accepted upstream exception in `docs/dependencies.md` |
| Graph | mermaide-graph (gortex fork) | Forked from the newest gortex tag that's at least 30 days old when the fork is made | Built with the latest stable Go toolchain |
| Tests | vitest | **4.1.11** | Vitest 5 came out 23 days ago |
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
| 00-gallery | Open VSX gallery in `product.json`, and remove Microsoft's recommended-extension list (R1.3) | VSCodium `settings-gallery` |
| 00-cloud | Remove Settings Sync to Microsoft, tunnels, and the vscode.dev links | VSCodium `cloud-remove`, `tunnel-disable-recommendation` |
| 10-update | Update from signed GitHub Releases, with a cooldown | VSCodium `update-use-github-release`, `update-add-cooldown` |
| 20-layout | Default layout: the Mermaide activity bar container, the secondary sidebar hosting chat, and a title-bar toggle for Agent Focus (R34.1) | New |
| 30-builtin | Register `extensions/mermaide` as a built-in extension. Allow the proposed APIs it declares, through `extensionEnabledApiProposals` | New |

**Proposed APIs.** Built-in extensions can use proposed APIs, but each one used must be listed in `extensions/mermaide/PROPOSED_APIS.md` with a reason and a fallback. The MVP design uses only stable APIs. Proposed APIs are an escape hatch for R34, not a dependency.

**Recommended extensions (R1.3).** The build replaces the upstream list with `registry/recommended-extensions.json`. It contains only publishers verified on Open VSX, which closes the namespace-squatting hole.

### Bundled binaries

| Binary | Source | Location in the app |
|---|---|---|
| `mermaide` (Agent Core + CLI/TUI) | `core/`, bundled by esbuild and shipped with the official Node 24 LTS binary for each target | `resources/app/bin/mermaide` |
| `mermaide-graph` | Built from `graph/` (the gortex fork) in our CI, with telemetry code removed, for each target | `resources/app/bin/mermaide-graph` |

- The IDE and the Core ship in lockstep: the version the IDE bundles is the version it runs.
- The standalone CLI (installed through Homebrew, scoop, or npm) negotiates a protocol version on `/global/health`. It refuses to attach to a Core outside its supported range.

### Signing, notarization, and targets (R1.8)

| Target | Signing |
|---|---|
| macOS arm64, x64 | Developer ID. Hardened Runtime with `allow-jit` for Electron and the bundled Node binary. Each nested binary is signed, notarized with `notarytool`, and stapled |
| Windows x64, arm64 | Authenticode (OV certificate with a hardware-held key). The installer and every nested binary are signed |
| Linux x64, arm64 | `.deb`, `.rpm`, and AppImage, with detached signatures and checksums |

CI runs the build matrix on every tag, then runs the E2E smoke suite on each built artifact and publishes to GitHub Releases. Auto-update reads the release feed.

### Rebase cadence (R1.2)

A scheduled workflow runs weekly. It picks the newest Code-OSS release that satisfies R46.4, bumps `upstream.json`, re-applies the patches, and runs the full test suite. The result is either a green PR or a PR listing which patches failed. The pin moves at least monthly, and within 7 days for upstream security fixes (R1.2).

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
- **Event-driven.** File changes come from `@parcel/watcher` and graph changes from gortex SSE. Nothing is polled while idle (R41.6).
- **Tokens are the main cost.** The cache-stable prompt layout, tool-output previews with `output_query`, lazy tool schemas for pearls and MCP, and compaction before price cliffs all cut tokens.
- **Storage.** better-sqlite3 prepared statements, one connection per process in WAL mode, and batched telemetry inserts.
- **Budgets checked in CI.** Handshake under 2 s, overhead p95 under 50 ms per model call, idle CPU near zero (R41).

### Best-of map: what we take from each engine

We don't fork one engine. Nine open-source agents were audited against the same 15 areas: opencode, Kilo Code, Cline, Codex, Open Interpreter, Gemini CLI, goose, Aider, and Codewhale. For each area we take the strongest implementation and fill its gaps from the others. The full reports, with file paths, function names, test counts, and scores, are in `engine-audit/`.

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
| **A3 Edits** | Kilo/opencode replacer cascade | Codex `apply_patch`, Gemini edit cascade, Codewhale safety envelope, Aider formats | Kilo: 9 replacers, a guard against matches that are far bigger than the search text, a lock per file, BOM and encoding preservation. Codex: the `apply_patch` grammar, the 4-tier `seek_sequence`, 26 golden fixtures, and its error strings word for word (GPT models are trained on them). We make it all-or-nothing. Gemini: an LLM fixer for failed edits with a `noChangesRequired` result, a detector for placeholders like "rest of code…", and a hash check for files changed outside the agent. Codewhale: `expected_hash`, all-or-nothing multi-file writes, a syntax gate that only rejects newly broken files, and verifying the file on disk after writing. Aider: the SEARCH/REPLACE and udiff parsers, the error feedback ("did you mean", "already present"), and the table of which edit format suits which model, for models without reliable tool calls |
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

- **Fuzzy edit matching.** Kilo and Gemini use Levenshtein. Codewhale and Aider deliberately don't (Aider's is dead code). We keep the Levenshtein tier behind the uniqueness rule, the disproportion guard, and the 0.9 threshold. We report to the model when it was used, and the edit eval gate (R33.6) decides whether it stays on by default.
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
| Edits aren't rejected when a file changed since the model last read it | Stale-read guard (R33.7) |
| Tool and web output isn't labeled untrusted | Untrusted labeling (R10.11) |
| Local servers compare tokens in non-constant time | Constant-time token checks |
| goose runs parallel edits without serializing them | The read/write gate and the per-file lock |

### Engine modules (`core/packages/`)

| Module | Responsibility | Requirements |
|---|---|---|
| `protocol/` | zod schemas for every route and event, the OpenAPI document, and the generated SDK used by the extension, the CLI, and plugins | R2.1, R45.4 |
| `server/` | Fastify HTTP and SSE, auth, Host and Origin checks, event replay | R2.1, R24 |
| `engine/` | Session loop, turn state machine, agents, subagents (the `task` tool), compaction, goal mode, churn breaker | R2, R9, R17.2 |
| `storage/` | better-sqlite3, migrations, sessions, messages, parts, jobs, telemetry tables | R2, R15, R44.2 |
| `providers/` | AI SDK adapters, usage normalizers, prompt caching, retries and fallback, tool-call repair | R12, R15.1 |
| `tools/` | read, write, edit, apply_patch, grep, glob, ls, shell, process_*, lsp, webfetch, websearch, question, todo, task, output_query, steering_load, pearls | R33, R36, R19 |
| `snapshot/`, `worktree/` | Shadow-git checkpoints and revert. Worktrees and port blocks | R11, R21 |
| `lsp/` | Headless LSP client for the CLI and daemon. In the IDE, diagnostics come from Code-OSS | R33.5 |
| `mcp/` | MCP client manager (stdio and Streamable HTTP, OAuth tokens in the keychain) | R6 |
| `acp/` | ACP agent adapter (`mermaide acp`) and the ACP client for External Agents | R22 |
| `keychain/` | Credentials through `@napi-rs/keyring`. Never stored in plaintext | R12.2 |
| `config/` | Config compiler, connectors, provenance, the config write guard | R32, R26.3 |
| `steering/` | Loading steering, deciding inclusion, resolving `#[[file:]]` references, counting tokens | R4, R17.6 |
| `hooks/` | Hook loading, trigger mapping, runner, recursion guard | R5 |
| `specs/` | Spec state machine, `tasks.md` parser and writer, task runner, verifier | R3 |
| `project/` | Detecting project commands (`.mermaide/project.json`) | R3.5, R5.8, R20, R21 |
| `router/` | Role resolution, model selection, escalation, scorecard | R13, R14 |
| `catalog/` | Loads Mermaide's catalog feed and user overrides: prices, price cliffs, schedules, capability flags | R12.3, R43.6 |
| `telemetry/` | Pricing, rollups, budgets, export, reconciliation, balances | R15 |
| `policy/` | Exclusion, hard floors, rule engine, shell segmenting, reviewer, secret references, redaction | R10, R38 |
| `sandbox/` | Seatbelt, bubblewrap and Landlock profiles, egress proxy | R10.4 |
| `egress/` | Outbound audit log, proxy support, local-only enforcement | R24, R12.7 |
| `context/` | gortex supervisor and client, overlays, tool-output query, attachment converters | R17 |
| `commands/` | Built-in and custom slash commands | R37 |
| `pearls/` | Pearl install, manifest, lazy MCP, the `pearls` tool, keyword suggestions | R8 |
| `plugin-host/` | Capability-limited plugin processes | R45.5 |
| `external/` | External agent registry, installer, session bridge, Kiro Crew bridge, terminal agent detection | R22 |
| `review/`, `scan/` | Review agent and security verifier. Supply-chain scanner and lockfile | R25, R26 |
| `decisions/` | Decision service, backends, decision points, calibration, decision log | R47 |
| `cli/` | `mermaide` CLI and TUI (ink): chat, attach, run, doctor, daemon, publish | R2.13, R2.14, R42, R44, R45 |
| `daemon/`, `surfaces/`, `memory/`, `relay/`, `scheduler/`, `wiki/`, `verify-ui/` | P1 and P2 features | R20, R23, R27, R30, R31, R44 |

### IDE ↔ Agent Core protocol

**Startup.**

1. The extension generates a 256-bit token.
2. It spawns `mermaide serve --hostname 127.0.0.1 --port 0 --handshake`, passing the token in the environment.
3. The Core replies on stdout with one JSON line: `{"port":…,"version":…,"protocol":N,"pid":…}`.
4. The Core writes the same information, plus a hash of the token, to `~/.mermaide/data/run/<workspace-hash>.json` (mode 0600). This lets the CLI attach later (R2.13).
   - The run file is also the workspace's single-instance lock. It is created atomically (a private temp file hard-linked into place). If it exists and its process is alive, the new Core exits with code 3. A file left by a dead process is taken over.
   - Each workspace has its own session database, `~/.mermaide/data/workspaces/<workspace-hash>/core.db`. The lock matters because startup recovery treats every unfinished turn as crashed, which is only true when no other Core owns the workspace.
   - The Core reads `MERMAIDE_CORE_TOKEN` once and removes it from its environment, so tools and hooks it starts never inherit it.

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
| `pearls`, `skills`, `mcp-meter`, `scan`, `processes`, `artifacts` | CRUD and status |

**Events.** `/v1/event` (SSE) carries session and message events and Mermaide events: `mermaide.task.status`, `mermaide.router.decision`, `mermaide.usage.call`, `mermaide.budget`, `mermaide.hook.run`, `mermaide.attention`, `mermaide.config.changed`, `mermaide.external.update`.

Every event has a monotonic `seq`. SSE ids are `<epoch>-<seq>`, where the epoch is random per Core process, so an id from an earlier Core is never mistaken for one from this Core. On reconnect the extension sends `Last-Event-ID`, and the Core replays from a ring buffer of 10k events. If the buffer no longer covers the gap, or the id belongs to another Core, it sends a `server.reset` event instead, and the client refetches the snapshot endpoints.

**Why the webviews don't call the Core directly.** Doing so would expose the token in a webview and would mean loosening the webview's content security policy. Instead, the extension host is the only SDK client. Webviews exchange typed messages with it (`packages/sdk` types are shared), and it relays SSE events to whichever webviews are subscribed.

---

## Frontend (the built-in `mermaide` extension)

### Surfaces

| Surface | Kind | Contents |
|---|---|---|
| Chat | Webview view in the secondary sidebar, dockable as a `WebviewPanel` editor tab (R1.5) | Session tabs, messages, composer, attention cards |
| Agent Focus | Full-window `WebviewPanel` together with layout commands (R34) | Session rail, chat, and a context panel (spec, tasks, changed files, artifacts) |
| Changes | Tree view + diff editor + CodeLens | Per-turn changed files, accepting and rejecting hunks (R1.7) |
| Specs | Tree view + CodeLens and hovers in `tasks.md` | Specs, phases, "Start task" (R3.4) |
| Task board | Webview panel | Kanban of parallel and external work (R21.3, R22.7) |
| Usage | Webview panel + status bar item | Live counter, receipts, breakdowns, cache hit rate (R15) |
| Agent settings | Webview panel | Providers, roles, connectors, MCP, pearls, hooks, permissions, budgets |
| Processes | Tree view | Agent-started processes, their output, ports, and a stop action (R36.2) |
| MCP, Pearls, Hooks, Steering | Tree views in the Mermaide activity bar container | Status, enable and disable, provenance badges |

All surfaces read from the same extension-host store, which is fed by SSE. That keeps the sidebar chat and the docked chat tab in sync (R1.5).

### Chat and sessions (R2, R34)

**Webview component tree:**

```
SessionHeader   (title, rename, model and effort picker, agent picker, mode toggle, cost of current task)
MessageList     (virtualized)
  UserMessage | AssistantMessage[TextPart, ReasoningPart(collapsible), ToolPart, DiffSummaryPart, ArtifactPart]
  AttentionCard (question + option buttons; also used for permission asks and budget pauses)
Composer        (#-reference picker, attachments, steer/queue toggle, voice button [P2])
```

- **Streaming render (R1.6).** Markdown renders incrementally. A Mermaid block renders only once its code fence has closed and `mermaid.parse()` succeeds. Until then the last good render stays in place, or the source shows as code.
- **References (R2.6).** `#File` and `#Folder` resolve through workspace APIs. `#Problems` comes from `languages.getDiagnostics`, `#Terminal` from the active terminal's recent output (via the shell integration API), `#Git Diff` from the git extension API, and `#Spec` from the Core. Each resolves to a content part with its source attached.
- **Steer or queue (R2.9).** The default is Queue. Cmd/Ctrl+Enter sends the other way. Steer calls `POST /v1/sessions/:id/steer`; queue creates the next turn (`POST /v1/sessions/:id/turns`). The engine saves the steering message and injects it at the next tool boundary: after the running tools' results, or, when the model answers without tools, in one more model call. A turn that ends first marks it dropped, and a 409 (nothing running) makes the IDE queue it instead.
- **Model, effort, and thinking (R2.10).** The picker lists catalog models that have credentials. The effort options come from the catalog's capability flags. Reasoning parts render collapsed by default.
- **Titles, pinning, search, export (R2.11).** Titles are generated by the `cheap` role. Pinning and search go through a Mermaide index over session metadata. Export writes Markdown or JSON.
- **Attention cards (R2.12).** The `question` tool, permission asks, Supervised reviews, budget pauses, and hook "ask" decisions all show up as `mermaide.attention` events. They appear in the chat, the Focus rail, and the board, and answering one anywhere resolves it everywhere.
  - Each card is stored (the `attention` table) in the same transaction as the wait it stands for, once per source, with an unguessable single-use id (`att_…`). The event carries the whole card, whether it was raised, answered, or cancelled.
  - `GET /mermaide/v1/attention` lists them and `POST /mermaide/v1/attention/{id}/answer` answers one. The first answer resolves the card together with what it unblocks (an approval, a question call, a review). The same answer again returns the card, and a different one is a 409. A card is cancelled when its turn stops.
  - Budget pauses (13.2) and hook asks (4.5) raise cards through `raiseAttention` and learn the answer from `whenResolved`. While such a card is pending, the session shows as waiting on the user.
- **CLI handoff (R2.13).** "Open in CLI" runs `mermaide attach --session <id>` in an integrated terminal. The CLI attaches to the same Core using the run file, so there's no copying or conflict.

### Review, diffs, and checkpoints (R2.3, R1.7, R11)

**Edits go to disk immediately**, so that builds, tests, and LSP diagnostics see them. Before a turn's first call that may change files, the Core takes a snapshot in a shadow git repo (R11): the `snapshot/` package, ported from opencode, with `--git-dir` at `data/snapshot/<workspace hash>` and `--work-tree` the workspace, so it works without a git repo and never touches the user's `.git`. It needs the system `git`; without one, or when the snapshot fails, the call doesn't run and the turn fails with the reason. Ignored files and new files over 2 MB aren't snapshotted, so review and rewind leave them alone. Review then shows, for each file the turn edited, the difference between its review base (the snapshot, plus what the user accepted since) and what's on disk now.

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

### Task board (R21.3, R22.7)

Columns are Queued, Working, Waiting on you, In review, and Done. Each card shows the source (Mermaide, an External Agent's name, Kiro Crew, or a terminal agent), the spec and task, the worktree, the model, cost so far, and elapsed time. Actions are open, stop, review diff, and merge. The data comes from `GET /mermaide/v1/board` plus live events.

### Usage UI (R15)

- **Status bar.** Session cost, today's cost, and cache hit rate. Clicking opens the Usage panel.
- **Chat header.** Cost of the current task. A receipt card when a task or spec completes (R15.4).
- **Usage panel.** Breakdowns by turn, session, spec, task, model, role, and day (R15.5). A model-vs-model table on the user's own tasks, with cost per accepted completion. A cache hit rate chart with a warning under 50% (R15.6). Budget editor. Export (R15.8). Reconciliation import (R15.9).

### Editor integration (R35)

| Feature | Implementation |
|---|---|
| Cmd/Ctrl+L, Cmd/Ctrl+Shift+L | Commands `mermaide.addSelectionToChat` and `mermaide.newSessionWithSelection`, with keybindings. The selection becomes a `#File` range reference |
| "Ask Mermaide to fix" | A `CodeActionProvider` for every language with `QuickFix` kind. It sends the diagnostic, its range, and surrounding code to a new or current session |
| Context menu | An editor `submenu` with Explain, Fix, Add comments, Optimize, and Write tests. Each uses a prompt template from the prompt library |
| Links | Chat links to workspace files and spec task rows open through `vscode.open` with a selection range |

### Onboarding and settings (R1.4, R12)

**First run:**

1. Import settings, keybindings, and the extension list from detected installs of VS Code, Cursor, and Kiro. The known per-OS paths are listed in `extensions/mermaide/src/onboarding/paths.ts`. Extensions are installed from Open VSX where they exist, and missing ones are listed.
2. Add providers. Keys go to the Core, which stores them in the keychain. Each key is validated by listing the provider's models, which costs nothing.
3. Pick a role preset: Balanced, Budget, Local-only, or Frontier.
4. Review the detected connectors and choose each one's mode.
5. Workspace trust and the R26 scan of any repo config (hooks, MCP servers).

---

## Sessions and the agent loop (R2)

- **Session kinds.** Every session has a type (`vibe` or `spec-*`), a mode (`autopilot` or `supervised`), an agent, and an optional pinned model. These are stored on the session row.
- **Parallel sessions (R2.5).** The engine runs sessions concurrently, each with its own queue. Status is `working`, `awaiting_user`, `awaiting_review`, `completed`, `failed`, or `interrupted`, derived from the turn state machine.
- **Read-only churn breaker (R2.7).** `goal/` counts tool calls in a row whose kind is read-only (`read`, `grep`, `glob`, `lsp`, `find`, and gortex read tools). After N of them (default 15) it injects a system reminder asking the model to act or answer. After 2N it ends the turn with a summary card: "Stopped: 30 read-only calls without progress." Any other call, a `question` to the user, or a steering message starts the count over.
- **Loop detection (R2.7).** `goal/loop-detection.ts` is Gemini's `LoopDetectionService` with its constants as defaults: a cycle of 1 to 5 identical calls repeated 5 times, a 50-character chunk of streamed text repeated 10 times close together (skipping code, tables, lists, and headings), and, from 30 model calls on, a model check every 5 to 15 calls. The check asks the `cheap` role and needs a confidence of at least 0.9, confirmed by the turn's own model. A session pinned to a local model, and local-only mode, keep both passes on local models, and the check's calls are tagged with negative steps in telemetry, apart from the turn's calls.
  - Each guard warns once, then stops the turn the next time it trips. The warning is text after the step's tool results, like steering. A repeated cycle's calls don't run again, and repeating text cuts the stream off. The IDE shows each warning as an inline notice.
  - A stopped turn ends `failed` with a typed `stop` (`{kind: "loop_guard", guard, readOnlyStreak, tool, detail, summary}`, where the summary counts the model calls, tool calls by tool, and edited files). The stop goes out on the `turn.state` event and is stored on the turn (migration 7). The chat shows it as a summary card on the reply, with its text built and translated in the IDE. It isn't an attention card, since nothing waits for an answer: the user's next message is the answer.
  - Settings: `mermaide.agent.loopGuards.*` (on/off, N, the cycle and text repeat counts, and the model check), passed to the Core as `MERMAIDE_LOOP_*` variables. The guards' counters live in memory for each running turn, so a restart starts them over.
- **Goal mode (R2.8).** When a goal is set, the `cheap` role gets the goal text, the last assistant message, the todo list, and the verification results after each turn. It returns `{met: boolean, reason, next_step}`. If not met, the loop continues with `next_step`, until a budget limit, a maximum number of turns (default 30), or the user stops it.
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

- **Approval** records the file's SHA256.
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
    S->>S: mark task completed, write receipt
    S->>H: PostTaskExec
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
- **"Run all".** Runs the required tasks in dependency order (parent before children, then by number). Independent top-level tasks run in parallel when the user enables it (R21).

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
  overriddenBy?: string;      // id+source of the winning item (R32.4)
}
interface Unmapped { connector: ConnectorId; path: string; reason: string }  // R32.6
```

### Resolution order

Items are grouped by `kind + id`. When several share a key, the first in this order wins:

1. Workspace `.mermaide/`
2. Workspace connectors, in the priority order set in `connectors.yaml` (default: kiro, claude, cursor, codex, gemini, opencode, windsurf, cline, copilot, agents-skills, spec-kit)
3. User `~/.mermaide/`
4. User-level connectors (`~/.kiro/`, `~/.claude/`, …)

Workspace beats user because project rules are more specific. Within a scope, `.mermaide/` always wins (R32.4). Losing items stay visible in the UI with an "overridden by" badge.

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

### Skill imports (R32.9–R32.12)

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
- **AGENTS.md (R4.4).** Always include the root `AGENTS.md`. For each directory in the file set, also include the closest `AGENTS.md` above it, and nearer files come later so they take precedence. `CLAUDE.md` and `GEMINI.md` are included through their connectors, when enabled.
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
- **Token meter (R17.6).** The prompt builder records a token count for each section: exact when the provider has a free count endpoint, otherwise estimated with the model family's tokenizer and labeled "approx." The meter shows these counts next to the provider-reported total.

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
- **Command actions.** The command runs in the workspace, inside the sandbox when it's enabled. It gets this JSON on stdin: `{hook_event_name, session_id, cwd, workspace, tool_name?, tool_input?, tool_response?, file_path?, prompt?, task?}`.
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
- **Schema token meter (R6.5).** Each server's tool schemas are counted once per connection, using the same token method as the steering meter. When the total goes over the threshold (default 8k tokens), the view suggests disabling servers with no calls in the last 7 days.
- **Starter pack (R6.6).** `registry/mcp-starter.json` lists GitHub, Playwright, and a database server. Each installs through the normal R26 scan. Library docs come from our own docs tool (R49), and Context7 is listed only as an optional add-on.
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
  PEARL.md            # front-matter: name, displayName, description, keywords[], version, author
  mcp.json            # optional, Kiro mcp.json schema
  steering/*.md       # optional
  skills/<name>/      # optional
  hooks/*.json        # optional
```

Agent Plugin format and Claude Code plugins (`.claude-plugin/plugin.json`, `.mcp.json`, `skills/`, `commands/`, `agents/`, `hooks/`) are converted on install by a plugin adapter (R8.5).

- **Install (R8.1, R8.4).** Sources are the static registry index, a git URL, or a local folder. The flow is: fetch into staging, run the R26 scan, show every command, MCP server, hook, and permission the pearl adds, then the user confirms. The pearl is copied to `~/.mermaide/pearls/` (or `.mermaide/pearls/`) and hashed into `lock.json`.
- **The `pearls` tool (R8.3).** Its actions are `list`, `activate`, `use`, `readSteering`, and `readSkill`.
  - `activate` starts the pearl's MCP servers lazily and returns their tool schemas, which live only in that result.
  - `use` calls `serverName.toolName` with the given arguments.
  - A pearl's MCP tools are never registered globally.
- **Keyword suggestions (R8.6).** Each user message's words are matched against installed pearls' keywords (lowercased, with stems). A match adds one system reminder: "Pearl X may help: activate it first." The MCP servers don't start until the pearl is activated.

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
  - { action: shell, pattern: "git diff*", decision: allow }
role: review                              # default Model Role (R13)
model: null                               # optional hard pin
---
You are a code reviewer…
```

- **Compiling.** The file compiles to an engine agent definition. The tool tags become tool permissions, the `permissions` list is merged in, and `role` sets the Router's default for that agent.
- **Subagents (R9.2).** They use the `task` tool, which creates a child session with its own context. It returns only its final summary to the parent. Its usage rolls up to the parent session, spec, and task in telemetry.
- **Switching agents mid-session (R9.3).** Each prompt carries its `agent`, so switching agents affects only the next turn, and the history stays.
- **Built-in agents.** `build` (the default), `plan`, the spec agents, `general`, `context-gatherer`, `review`, and `security-verifier`.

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
- `git push --force` and `--force-with-lease` to any remote. Pushing to the default branch (R39.5). `git reset --hard` and `git clean -f` outside a Mermaide worktree.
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

**Reviewer auto-approval (R10.8).** A `review`-role model gets the action, the recent context, and the policy. It returns `approve` or `deny` with a reason, and only for kinds the user has enabled. After N denials in a session (default 3), auto-approval turns off for the rest of that session.

**Secrets:**

- **Secret references (R10.9).** The model writes `$env:NAME` in commands and MCP arguments. The Core swaps in the value from the keychain or the environment at the moment the process starts. Transcripts keep the reference, never the value.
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
- `includeUsage: true` on every OpenAI-compatible provider, so streamed responses carry usage (R15.1),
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
  if ctx.taskPinned and not ctx.escalationRequested: return ctx.taskModel   # R14.7 pin per task
  chain  = usable(roles[role])
  if not routing.auto: return first(chain)
  cands  = chain ∪ trustedCheaperFor(ctx.taskClass)               # R14.9 scorecard
  for m in cands:
      est[m] = expectedCost(m, ctx.inputTokens, ctx.expectedOutput,
                            cacheReadable = (m == ctx.lastModel and ctx.cacheWarm),
                            cliff = catalog.cliff(m), tod = catalog.multiplierNow(m))
      if crossesCliff(m, ctx.inputTokens): est[m] = min(est[m], compactThenCost(m))  # R14.5
  pick   = argmin over cands of est[m] / expectedSuccess(m, ctx.taskClass)
  if ctx.lastModel and pick != ctx.lastModel and not atCheckpoint(ctx):
      pick = ctx.lastModel                                          # R14.4, R14.7
  record Decision{model: pick, reason, estCost: est[pick], alternatives}   # R14.6
  return pick
```

- **Task classes.** A class is `role × workflow × size bucket (S/M/L by expected files)`. Examples: `backend:task:M`, `frontend:bugfix:S`.
- **Checkpoints.** A checkpoint is the start of a task or subagent, a passing verification, or an accepted diff (R14.7). Switching models anywhere else would throw away a warm cache and give inconsistent style.
- **Escalation (R14.3, R14.8).** Any of these raise `escalationRequested`, and the next checkpoint moves up the role chain, then into `escalation`:
  - two verification failures on the same subtask,
  - the same file edited more than three times while the task makes no progress (no new passing checks and no todo items completed),
  - the task growing past `maxFilesBeforeEscalate` files.

  The decision log records the trigger.
- **Scorecard (R14.9).**
  - For each `(model, taskClass)` the Router stores: attempts, verification passes, overrides (a stronger model or the user rejected the result), and agreements.
  - Agreement is measured on a sample. The default is 10% of tasks in a class where a cheaper model is a candidate. On those, a stronger `review`-role model judges whether it accepts the cheaper model's diff.
  - A cheaper model becomes a trusted candidate for a class only when the Wilson lower bound of its agreement rate (95% confidence) is at least 0.85, with at least 20 samples.
  - These settings are configurable, and sampling costs are labeled in telemetry.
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
| External Agents | ACP-reported usage, stored with `source = 'agent-reported'` (R22.5) |

- **Nothing is estimated (R15.1).** If a provider leaves out a field, the field is stored as `NULL`. The UI marks the record "incomplete", not zero.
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
- Cache writes and reads are separate line items in every breakdown (R15.3).
- Rollups for turn, session, spec, task, model, role, and day are SQL views. Receipts are computed when a task or spec completes (R15.4).

### Budgets (R15.7)

- **Scopes.** Session, spec, day, or month, with a limit in USD.
- **Checking before a call.** The projected cost is `estimatedInput × price + p90(output tokens for this role over the last 50 calls) × price`.
  - Projected spend past 80% sends one warning event.
  - Projected spend past 100% pauses the call before sending it. An attention card offers "Raise limit", "Allow this call", "Switch to a cheaper role", or "Stop".
- **Parallel sessions.** They reserve their projected cost against the shared budget atomically in SQLite, so two sessions can't both slip past the limit.

**Cache hit rate (R15.6).** Per session, `cache_read / (cache_read + input + cache_write)` over the last 20 calls. Below 0.5, a warning links to the reason: prefix churn (which prompt section changed), TTL expiry (the idle gap), or model switches.

**Cost preview (R15.11, P1).** Before "Run all" on a spec, the Core estimates each task's input and output tokens from its size class. Each class uses the median of the scorecard's past tasks, or a conservative default when fewer than 10 exist. That's multiplied by the price of the first usable model in the task's role chain, plus a p90 retry allowance. The IDE shows a range (p50 to p90) with a breakdown per task, and afterwards shows estimate vs actual.

**Export (R15.8).** CSV of `llm_call` joined with names. An optional OTLP exporter (off by default) sends metrics that follow the GenAI semantic conventions to an endpoint the user sets.

**Reconciliation (R15.9, P1).** Import a provider billing export: Anthropic and OpenAI usage/cost CSV or their admin usage APIs with a user-supplied admin key, or OpenRouter's activity export. Totals are compared per model and day, and any difference above 2% is flagged along with the calls that caused it.

---

## Context engine (R17)

### gortex integration

- **Supervision.** The Core runs the bundled `mermaide-graph daemon start --http-addr 127.0.0.1:<port> --http-auth-token <random>`, with its data dir under `~/.mermaide/data/graph`, and restarts it with backoff if it dies.
- **Changes in our fork.** Its telemetry code and the `init` and `install` commands (which rewrite other tools' config) are removed.
- **Naming.** This section says "gortex" for its tools and APIs because the fork keeps upstream's MCP tool names.
- **Registration.** gortex is registered as an internal MCP server over Streamable HTTP (`/mcp`), with a narrowed tool profile to keep schemas small:
  - **Always on:** `smart_context`, `search_symbols`, `find_usages`, `get_callers`, `get_dependents`, `explain_change_impact`, `verify_change`, `find_files`.
  - **On demand through `tools_search`:** everything else.
- **Tracked repos.** The workspace folders and every Mermaide worktree. gortex picks the right view for each session from the session's `cwd` (R17.7).
- **Unsaved buffers (R17.7).** The extension sends each dirty buffer, debounced by 300 ms, to `PUT /mermaide/v1/editor/buffers`. The Core forwards it with `overlay_push` for every active session, including `base_sha` so gortex can detect drift. The overlay is removed when the buffer is saved or closed. Each session is bound with `overlay_register` and cleaned up with `overlay_drop`.
- **Fallback.** If gortex is unavailable, its tools report "unavailable" and the agent falls back to `grep`, `glob`, and LSP tools. There are no hard failures.
- **Reuse elsewhere.** The review agent uses `get_pr_impact` and `pr_risk` (R25). The scanner uses `audit_agent_config` (R26). The telemetry view shows the output of `gortex savings`.

### Compaction (R17.2)

- **When.** It runs when `input_tokens + expected_output` reaches 85% of the model's context window, or earlier if the next call would cross a price cliff (R14.5).
- **Order.** First the `PreCompact` hooks run, then the compaction prompt with a `summarize`-role model.
- **What's kept verbatim:** the current spec task and its requirement IDs, the todo list, the files touched with their last diff hunks, unresolved errors, and user instructions from this session.

### Large tool output (R17.3)

Tool output over the cap is written in full to `tool-output/`. The `output_query` tool that runs grep, head/tail, or a JSON path over a stored output by its ID. The model gets a preview (default: the first 2k tokens and the last 500) plus the output ID.

**Compression (P1).** For JSON, logs, and test output, the Core compresses before sending: it deduplicates repeated lines, folds stack traces, and keeps failing test blocks. The original stays reachable through `output_query`. headroom's approach is the reference, and it can plug in as an optional compressor with its telemetry forced off.

### Attachments (R17.5, P1)

- PDFs are converted to Markdown locally with pdf-inspector (WASM, MIT). Scanned pages are marked "image only" and passed as images to vision models.
- DOCX, PPTX, and XLSX are converted by a small TypeScript converter (mammoth for DOCX, and the OOXML parts read directly for PPTX and XLSX).
- Hidden text, zero-width characters, and white-on-white runs are removed and logged as `sanitized: n spans` (R17.5).

### Graphify (R17.4)

If `graphify-out/` exists, a built-in steering item tells the model to use `GRAPH_REPORT.md` and `graph.json` for structural questions and to read the live file before editing. graphify is also offered as an optional pearl.

---

## Reliable edit application (R33)

The edit tool uses the replacer chain ported from opencode, with an explicit policy:

1. **Order.** Exact (`SimpleReplacer`), then line-trimmed, whitespace-normalized, indentation-flexible, escape-normalized, trimmed-boundary, and finally the fuzzy matchers (`BlockAnchorReplacer`, `ContextAwareReplacer`). The fuzzy matchers are allowed only above a similarity threshold (default 0.9, normalized Levenshtein over the block), and each attempt is recorded.
2. **Uniqueness.** A match is accepted only when exactly one candidate is found at the first layer that matches. If there are several, or none, the edit is rejected (R33.2). The error lists the three nearest candidates, with line numbers and their similarity scores. `replaceAll` is the only way to change more than one occurrence.
3. **Whole-file writes (R33.3).** `write` on an existing file larger than `maxRewriteTokens` (default 10k) is rejected, with a message telling the model to use `edit` or `apply_patch`.
4. **Fast apply (R33.4, P1).** When a fast-apply provider (Morph or Relace) is configured and the target file is over 400 lines, the model's edit (a snippet with "… existing code …" markers) is merged by the fast-apply model. The merged file is then checked against the snippet: every added line must be present, and nothing outside the changed region may change.
5. **Diagnostics (R33.5).** After an edit, the engine collects LSP diagnostics (forwarded from Code-OSS in the IDE, or from the `lsp/` client in the CLI and daemon). It compares them against the diagnostics before the edit and returns only the new errors.
6. **Regression gate (R33.6).** `evals/edit/` holds real edit cases: model output, original file, and expected result. They come from Mermaide sessions (with the user's consent) and from public datasets. CI reports the first-pass success rate, and a release fails if it drops more than 1 point below the last release.

---

## Background processes (R36)

The engine's process manager, built on node-pty, gives agents `process_start`, `process_list`, `process_output`, and `process_stop` (R36.1).

- **IDE view (R36.2).** A Processes tree shows each process's command, PID, how long it's run, the ports it's listening on (from the OS port table), and its output tail. Actions are Stop and Open output.
- **Session end (R36.3).** Processes a session started are stopped when it ends, unless they're marked `keep`.
- **Timeout (R36.4).** `shell.defaultTimeoutSec` defaults to 120, can be changed per workspace, and the model can override it per call up to a cap.

---

## Parallel work and worktrees (R21)

The `worktree/` module creates worktrees under `~/.mermaide/data/worktrees/<repo-hash>/<task-slug>`, on branch `mermaide/<spec>/<task>`.

- **Ports (R21.1).** Each worktree gets a block of ports: `basePort + 10 × index`. They're exported as `PORT` and `MERMAIDE_PORT_BASE`. `project.json` can map extra named ports.
- **Merge (R21.2).** When the task is done, the IDE shows the diff of the branch against its base.
  - "Merge" does a local merge or squash into the current branch.
  - Conflicts are found beforehand with `git merge-tree` and shown on the card, together with the other tasks that touched the same files.
  - The worktree is deleted after merging, or kept on request.
- **Concurrency.** A configurable limit (default 3). Queued tasks wait in the board's Queued column.

---

## External agents and platform interop (R22)

### ACP agent mode (R22.1)

`mermaide acp` is the engine's ACP adapter, built on `@agentclientprotocol/sdk`. Its session mapping is ported from opencode. On top of the standard protocol it has:

- **Modes.** `session/set_mode` exposes Mermaide's workflows: `vibe`, `plan`, `spec`, and `bugfix`.
- **Usage.** Token usage is reported in session updates.

Zed and JetBrains add it as a custom agent server. Any ACP client can use it the same way.

**Kiro Crew as a client (R22.9, P2, optional).** Crew selects its backend with `agent.acp_backend`, and only accepts backends in its known set. Mermaide isn't in that set, and Crew still requires `kiro-cli` as its baseline. The plan:

1. Contribute a `mermaide` backend entry to KiroCrew (Apache-2.0).
2. Until that's merged, document how to point Crew's `opencode` backend at the `mermaide` binary, **if** Crew allows overriding the binary path. This is not confirmed yet (see Risks).

### ACP client (R22.2–R22.6)

```mermaid
sequenceDiagram
  actor U as User
  participant X as Extension
  participant C as Agent Core external module
  participant A as External agent over ACP stdio
  U->>X: New session with Claude Code
  X->>C: POST external sessions
  C->>A: spawn adapter, initialize with fs and terminal capabilities
  C->>A: session/new with cwd and Mermaide MCP servers
  U->>X: prompt
  X->>C: prompt
  C->>C: snapshot the turn, UserPromptSubmit hooks
  C->>A: session/prompt
  A-->>C: session/update messages, tool calls, plan, usage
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

- **Registry and install (R22.2).** The Core reads Mermaide's own curated list, `registry/external-agents.json`, which we publish. If the user opts in, it also reads the public ACP registry. Both are cached for a day and fetched through Egress. The user can also add any ACP agent by command, for example Hermes if it has an ACP adapter, or any other agent CLI. It installs an agent from its declared distribution (npx or uvx package, or a binary archive) into `~/.mermaide/data/agents/<id>/`, and checks the checksum when the registry gives one.
  - The curated list: Claude Code (Anthropic's ACP adapter), Codex (`codex-acp`), Cursor Agent, Gemini CLI, Kiro CLI (`kiro-cli acp`), OpenCode, and goose.
- **Same UI (R22.3).**
  - `session/update` content is mapped to Mermaide message parts: agent message chunks become text, thoughts become reasoning, tool calls become tool parts, and plans become todo lists. It renders in the same chat.
  - Edits made through `fs/write_text_file` go through hooks, permissions, snapshots, and review.
  - Edits an agent makes directly on disk still show up in the Changes view, because the turn is snapshotted before and diffed after.
  - The agent's own processes can't be mediated. The "Run external agents sandboxed" setting (default on for macOS and Linux) runs the agent process inside the Mermaide sandbox, with network access allowed only to that vendor's API hosts.
- **Auth (R22.4).** Auth goes through ACP `authenticate` in the agent's own UI flow. The Core never reads or stores the agent's credentials, and removes `*_API_KEY` values it owns from the environment the agent is spawned with, so the user doesn't get billed on the wrong key without noticing. A one-time notice explains that each vendor's terms decide whether a subscription covers use inside a third-party client.
- **Usage (R22.5).** Usage reported over ACP is written to `llm_call` with `source = 'agent-reported'`. If the agent reports nothing, the task shows "cost: not reported by agent".
- **Dispatching spec tasks (R22.6).** "Run with…" on a task starts an External Agent session with the same task context in its first prompt. The Mermaide Verifier and review steps still run after it.

### Kiro Crew bridge (R22.7, P2, optional)

This is an optional connection for users who already run Kiro Crew. Mermaide's own always-on workspace (R44) provides the same capabilities natively.

When Crew's Gateway is reachable at `http://localhost:5476`, or at a configured URL:

- The board lists Crew sessions and scheduled jobs.
- "Dispatch to Crew" sends a task to it.
- "Open in Crew" deep-links to its dashboard.

This depends on Crew's Gateway HTTP API, which Crew does not publish as a stable third-party interface. The bridge is version-gated, and when the API doesn't match it falls back to deep links only (see Risks).

### Terminal agent detection (R22.8, P2)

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
- **Provenance (R18.4).** Each module carries a header with its source and license. Nothing leaked or proprietary is included. opencode's MIT prompts may be adapted, with attribution.

---

## Web research (R19, P1)

The tools are `websearch` and `webfetch`.

- **Fetching** is Mermaide's own code. It fetches the page, extracts the readable content, and converts it to Markdown locally, with no reader service involved. JavaScript-heavy pages are rendered with a local headless browser when the user turns that on.
- **Search** needs a search index, which Mermaide can't own. It works like models: the user brings a key for a search provider in `settings/research.yaml` (for example Brave Search or Exa) or points at a self-hosted SearXNG. MCP servers such as Firecrawl or Agent Reach can be added as optional extras.

- **Clean output.** Fetched pages are converted to Markdown, and hidden text is removed.
- **Untrusted content (R19.3).** Results are wrapped as untrusted, and the base safety prompt tells the model to ignore instructions in fetched content.
- **Citations (R19.2).** Every fetched URL is logged per turn. The response renderer shows a "Sources" list for any turn that used fetched content.

---

## Privacy and egress (R24)

- **No telemetry by default (R24.1).** Code-OSS telemetry is patched off, and the engine has no cloud, share, or account features. Mermaide sends no telemetry at all unless the user turns on the OTLP exporter or crash reports.
- **Egress service (R24.2).** Every outbound request from the Core goes through the Egress service's HTTP client (undici with the proxy agent). This includes providers, the catalog, the registries, web tools, and remote MCP. Each request is logged to `data/audit/egress.jsonl` with the time, host, purpose (`model:<provider>`, `catalog`, `registry`, `web`, `mcp:<name>`), byte counts, and session. Request bodies are never logged.
  - The IDE shows the log under **Settings > Privacy > Network activity**.
  - **Limitation:** Code-OSS's own requests (Open VSX, update checks) and third-party extensions aren't covered. The Privacy page says so.
- **Local-only mode (R24.3).**
  - The Router only considers `ollama` and `lmstudio` models.
  - Egress blocks every host that isn't loopback, except those the user allowlists (for example a LAN model server).
  - Web tools, the catalog refresh, and the registries are disabled.
  - External Agents that need their vendor's cloud are disabled, with an explanation.
- **Opt-in feedback (R24.5, R24.6, P1).** Crash reports and anonymous usage counts go only to `feedback.<our-domain>`, a small collector service we run (Fastify and PostgreSQL). It's self-hostable, and organizations can point the URL at their own copy or turn it off. The consent screen shows a sample payload. Crash reports carry stack frames with file paths stripped, versions, and the OS, and never code, prompts, or secrets. The Privacy page lists everything sent, with a delete request that removes it from the collector.
- **Bundled components (R24.4).** mermaide-graph has its telemetry code removed in our fork, headroom (if enabled) with `HEADROOM_BEACON=off`, and every starter MCP server that has a telemetry flag with it disabled. A CI check reads each bundled component's documented opt-out and fails the build if it's missing from the launch config.

---

## Review agent (R25, P1)

1. **Grouping.** The diff (turn, task, branch, or PR) is split into groups deterministically. gortex communities decide the groups when available, with a fallback to directory and file size, and each group is capped at about 1.5k changed lines.
2. **Review.** Each group gets an isolated `review` subagent with read-only tools, gortex impact data (`get_pr_impact`), and the relevant requirements. It returns line-anchored findings: `{path, line, severity, category, message, suggestion?}`.
3. **Not the author.** The review model is always a different model instance from the author's session. When the `review` chain contains the author's model, the next model in the chain is used (R25.2).
4. **Security findings (R25.3).** A `security-verifier` subagent tries to reproduce each security finding: a failing test, a proof-of-concept request against a local dev server, or a traced data flow. Only reproduced findings are shown. The rest are listed under "unconfirmed".
5. **Output.** Findings appear as comments in the diff editor, using VS Code's comments API, and as a summary card. Review can run from a `Stop` hook, before a commit (a git `pre-commit` script Mermaide can install), or as the last Verifier step of a spec task (R25.4).

---

## Supply-chain safety (R26, P1)

**What the scanner looks at (R26.1):** skills, pearls, hooks, MCP server entries, agents, and steering. It runs on install, and the first time a workspace is opened with repo config.

| Check | What it looks for |
|---|---|
| Prompt injection | Instructions aimed at AI agents, hidden Unicode, text that tries to change agent behavior. Rule-based, with an optional `cheap`-role check |
| Secrets | Embedded keys and tokens (gitleaks rules) |
| Shell risk | `curl … \| sh`, base64-decoded execution, `chmod +x` on downloaded files, persistence (launch agents, cron, shell rc files), writes outside the workspace |
| Network | URLs and hosts referenced, which feed the egress allowlist |
| Agent-config audit | gortex `audit_agent_config`, when available |

Findings are rated info, warn, or block. A **block** keeps the item disabled until the user overrides it, and the override is logged.

**Lockfile (R26.2).** `lock.json` records `{id, source, version, sha256 per file, scannedAt, findingsHash}` for each item. On load, a hash mismatch stops that item from loading and shows a "changed since install" notice with a diff.

**Write guard (R26.3).** A filesystem process can't be stopped from writing files. Instead, the Core notices changes to `.mermaide/` and `~/.mermaide/` config that it didn't make: it keeps its own write journal, and the file watcher checks against it and the hashes in `lock.json`. Changed items are quarantined, meaning they stay unloaded, until the user reviews the diff and approves it.

---

## P2 features

| Feature | Design |
|---|---|
| Frontend verification (R20) | A `verify-ui` step for `frontend` tasks. It starts `project.json.dev` (reusing R36) and drives Playwright headless to the routes named in the task. Screenshots are taken at the configured viewports and composited into one comparison sheet per route, so a vision-capable `frontend`-role model can review each route in a single pass. axe-core violations become findings. Optional MCP pearls: browser-use, alumnium |
| Router evaluation (R16) | `evals/bakeoff`. It replays completed spec tasks from `spec.json` runs, resetting the worktree to each task's base commit, against candidate models. It reports pass rate, cost per accepted completion, and time, then offers to update the role chains. Trajectories: every session is exported as OTel spans (GenAI conventions) with tool, edit, and approval events (R16.4). Blind A/B (R16.5): two sessions run on hidden models side by side, and the user's pick goes into the scorecard |
| Session memory (R23) | `memory/*.md` entries with front-matter `{scope, repo, kind: fact\|preference\|fix, evidence[], strength, updated}`. Entries come from user corrections and verified fixes, proposed by `cheap` and approved by the user. The top-k entries by relevance and strength are injected in the memory section, with a byte budget shown in the token meter. Secrets go through the redaction detector, and entries containing them are rejected (R23.3) |
| Companion (R27) | A relay (self-hostable, Apache-2.0, stateless) that forwards end-to-end encrypted frames. Devices pair by exchanging keys through a QR code. The Core connects out to the relay. The phone app (React Native) shows sessions and attention cards, can approve, deny, or reply, and receives push notifications for `mermaide.attention` and failures. For handoff, the phone attaches to the same session ID |
| Voice (R28) | Push-to-talk in the composer. Local whisper.cpp or Parakeet runs through a small native helper, and the speech engine is biased toward workspace identifiers taken from gortex `search_symbols` (the top 500 symbols of the active files) |
| Design mode (R29) | A preview webview that proxies the dev server and adds an overlay script. The user clicks an element to pin a comment, and the overlay reads the element's source location (React or Vue devtools hooks, or `data-source` attributes added by an optional dev plugin). The comment and location go to the agent with an edit scope limited to those files. `DESIGN.md` loads as steering for `frontend` tasks. Adjustable controls are CSS variables the agent declares in a `design-controls.json`, rendered as sliders that write the variables back |
| Scheduled agents (R30) | A scheduler in the Core (cron expressions with a timezone) and a webhook receiver on the loopback port, with HMAC verification. Tunnels are left to the user. Each run gets a worktree and a custom agent, and results go to the board's Inbox with their diff |
| Docs wiki (R31) | A `wiki` agent writes `.mermaide/wiki/*.md`. Every claim carries a `[[src:path#Lx-Ly]]` citation that is checked against the file. Mermaid blocks are validated with `mermaid.parse` and repaired up to 2 times. Commits that change cited line ranges mark those pages stale |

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
- **Engine placement (R48.5).** The Agent Core runs remotely, started by the built-in extension's remote half. The sandbox, snapshots, the code graph, and processes all run next to the files. Provider requests leave from the remote machine through its Egress service.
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
- **Public scorecard (R53.3).** Each release publishes pass rates on SWE-bench Pro, Terminal-Bench, and Aider polyglot, plus our own suite and cost per completed task, for each preset. Comparisons with other tools use only numbers those tools publish.
- **Provenance and permission (R53.4–R53.7).**
  - Catalog entries carry `training: allowed | not_allowed | unknown` and a `trainingTermsUrl`.
  - Examples at the time of writing:
    - `not_allowed`: Anthropic's terms don't allow outputs to train models that compete with theirs.
    - `allowed`: MIT- or Apache-licensed open weights, such as DeepSeek V4 (MIT) and Qwen (Apache-2.0). Each is still checked per model before it's marked.
  - Every training record stores, for each span, the model that produced it, the catalog status at that moment, the consent ID, and a hash of the redaction applied. The pipeline refuses any record with a `not_allowed` or `unknown` span.
  - Human labels (thumbs, verdicts) and deterministic outcomes (test results) are always allowed.
- **Distillation and RL (R53.5, R53.8, P2).** A teacher model with `training: allowed` generates or labels data for Mermaide-owned students. The first candidates are the decision model (R47.8), a small local model for the `cheap` role, and a fast-apply model for R33.4. Fine-tuning with verification outcomes as the reward uses the task suite in isolated worktrees. The same eval gate decides whether a trained model is adopted.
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
| Jev | The TypeSafe System One API with the user's key | Vendor-calibrated | No. Optional connection (R43.3) |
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
| `memory_keep` | Keep every close match | Per entry, P(yes) ≥ 0.5 | The recall query, up to 20 entry excerpts |
| `correction_detect` | No lesson proposal | P(yes) ≥ 0.8 → propose a lesson (the user still approves) | The user message and the previous agent message |
| `compaction_keep` | The survival contract (A4) | Shadow mode only until measured | Tool inputs and output sizes, never tool output |
| `monitor_trigger` | The monitor's own condition | P(yes) ≥ 0.8 | The observed output (capped) |
| `review_triage` | Show every finding, unsorted | Sort and dedupe only. Never hides a finding | Findings |

**Safety rule (R47.3).** A decision can only choose among options that are already allowed, or add a warning or an ask. `tool_risk` and `injection_flag` can make the policy stricter, never looser. `goal_met` can't end a goal unless verification also passes. None of these points appears in the permission pipeline's allow path.

**Timing.**

- Decisions on the critical path (`steer_or_queue`, `skill_select`, `task_difficulty`) use a 1 s budget, capped at 10 s.
- `compaction_keep` and `review_triage` run alongside the main work and never block it.
- Results are cached per (point, state hash) for the length of a turn.

### Logging, feedback, and training

- **Log.** One `decision` row per request in `telemetry.db`: point, backend, fallback answer, decision answer, probabilities, latency, whether it was acted on, shadow flag, and a link to the message it affected. A second row records the user's right/wrong verdict or an automatic outcome, such as a routed task that passed verification or needed escalation.
- **UI.** A one-line decision strip on the affected message (for example `difficulty: complex (0.82, 140 ms) → claude-fable-5.1`) with thumbs. A Decisions page with accuracy, agreement with the fallback, and a confidence histogram per point.
- **Training (P2).** Export labeled decisions to Kev's training JSONL (only with consent). Fine-tune from our Kev fork with `--init_from`, fit the temperature on a held-out slice, and run the eval gate per point. A trained model replaces a backend only for the points where it wins.

## Community marketplace and Extension API (R45)

### What can be published

| Kind | Format | Runs where | Isolation |
|---|---|---|---|
| Editor extension | VSIX (the VS Code extension format) | Extension host | None. Same as in VS Code, where extensions have full privileges. Protected by verified publishers, the scan, and revocation |
| Mermaide package: pearl, skill, agent, command pack, hook pack, steering pack, prompt pack, theme | Folder plus `mermaide-package.json`, packed as `.mpkg` (tar.zst plus signatures) | Loaded as config by the Core | Content only. Hooks and MCP servers inside it go through permissions, the sandbox, and the scan |
| Mermaide package: Core plugin (tools, providers, hook handlers, connectors, context sources, usage exporters) | Same, with `type: plugin` and a JS entry point | **Plugin host**: a separate Node process per plugin | The Node permission model (`--permission` with `--allow-fs-read`/`--allow-fs-write` set to the declared paths, no child processes unless `shell` is declared). Network goes through the egress proxy's allowlist. Secrets only by name. Calls come in over JSON-RPC from the Core |

**Manifest (`mermaide-package.json`, schema in `schemas/`):**

```json
{
  "name": "acme-terraform",
  "publisher": "acme",
  "version": "1.4.0",
  "type": "pearl",
  "license": "Apache-2.0",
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

### Extension API (R45.4, R45.7)

- **IDE API.** The built-in `mermaide` extension exports `MermaideApi` (versioned as `extensionApi: "1"`). It offers `registerChatReference`, `registerSlashCommand`, `registerBoardSource`, `registerView`, `onSessionEvent`, and read access to sessions, specs, and usage. It's published as the typed npm package `@mermaide/extension-api`.
- **Core plugin API.** Published as `@mermaide/plugin-api`. It offers `defineTool`, `defineProvider` (an AI SDK provider), `onHook`, `defineConnector`, `defineContextSource`, and `defineUsageExporter`. Every call from a plugin into the Core is checked against the plugin's declared capabilities.
- **Compatibility.** Both APIs follow semver, and deprecations warn for at least one minor release before removal. A compatibility test suite runs sample extensions against every release.

### Publishing and trust (R45.3, R45.6)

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

### Service phases

| Phase | What runs | Ownership |
|---|---|---|
| v1.0 (P1) | **Git-index registry.** The `mermaide/registry` repo holds package metadata. Publishing opens a PR through `mermaide publish`, CI runs the scan and signs, and a static index plus the packages are published to our domain. Editor extensions come from open-vsx.org | Ours, with no server to run. Only the editor-extension gallery is external |
| P2 | **Marketplace service.** Publisher accounts (our own email login plus passkeys, with GitHub sign-in optional), uploads, ratings and reviews, statistics, the report queue. Also our own **Open VSX-compatible registry** that mirrors open-vsx.org, and becomes the IDE's default gallery | Ours and self-hostable. Organizations can run a private copy and allowlist it (R45.9) |

The IDE's Marketplace view reads both the Mermaide index and the Open VSX-compatible gallery, and shows one merged list with a filter by kind.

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

- **No-network E2E run (R43.8).** The full P0 suite runs with outbound network blocked except for a mock model provider on loopback. Any feature that silently needs the internet fails this run.
- **No-connections E2E run (R43.3).** The same suite runs with every connector and External Agent turned off.
- **Dependency policy.** A new runtime dependency on a hosted service, or a closed binary, fails review. `docs/dependencies.md` lists each third-party library with its license and our fork status.

## Always-on workspace (R44)

This is Mermaide's own version of what Kiro Crew offers. It uses our design and our code. Kiro Crew is Apache-2.0, so borrowing ideas and patterns is fine. But it's written in Python around a different runtime, so we don't copy its code.

- **Daemon (R44.1, P1).** `mermaide daemon install` registers the same Core binary as a per-user service (a launchd agent, a systemd `--user` unit, or a Windows service). IDE windows attach to it through the run file, the same way the CLI does, and don't start their own Core. Without the daemon, today's per-window Core keeps working.
- **Durable queue (R44.2).** Spec task runs, subagent runs, scheduled runs, and monitors are stored in a `jobs` table: status, checkpoint, attempts, and lease. On restart, jobs whose lease expired resume from their last checkpoint (the last passing verification or accepted diff). Updates wait until running jobs reach a checkpoint.
- **Monitors (R44.3).** A monitor is `{schedule, check: command | http | file | pr | ci, condition, onTrigger: notify | run-agent | run-command}`. Command checks run without a model call. A model is used only when a trigger starts an agent.
- **Lessons (R44.4).** The memory system (R23) gains `kind: lesson` entries. The model proposes a lesson from a correction ("don't use X here") or from a failure followed by a fix, and the user approves it before it's saved. Lessons are scoped to a repo or global, are injected in the memory section of the prompt, and can be edited or deleted. Each lesson counts how often it was applied.
- **Remote (R44.5).** `mermaide daemon` runs on a machine the user controls. The IDE connects through an SSH tunnel to the daemon's loopback port, with the token read over SSH. The features are the same as local, and the files stay on the remote machine.
- **Messaging surfaces (R44.6).** Slack, Discord, and Telegram adapters in `core/src/mermaide/surfaces/`, each using a bot token the user brings. They can start a session, answer attention cards with buttons, and receive results and receipts. Bots listen only to allowlisted user IDs.
- **Audit (R44.7).** `data/audit/actions.jsonl` is append-only and hash-chained: each entry includes the hash of the previous one. It records tool actions, approvals, job runs, and monitor triggers, and the Doctor view checks the chain.

| Kiro Crew capability | Mermaide equivalent |
|---|---|
| Runs when no window is open | `mermaide daemon` (R44.1) |
| Checkpointed long tasks that survive restarts | Durable queue (R44.2) and the spec task runner (R3) |
| Schedules and webhooks | Scheduled agents (R30) |
| Heartbeats and monitors | Monitors (R44.3) |
| Lessons and preferences | Lessons (R44.4) and memory (R23) |
| Self-evolving skills | Skill proposals (R7.6) |
| Subagents | Subagents (R9) |
| PR watches | PR follow-up (R39.4) and PR monitors (R44.3) |
| Desktop, web, CLI, Slack and Discord | IDE, CLI, companion app (R27), messaging surfaces (R44.6) |
| Remote crews | Remote daemon (R44.5) |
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
  - `ThirdPartyNotices.txt` (R1.9).
- **Open-core boundary.** Every one of R1–R42 ships in the open edition. Anything paid would only come from the out-of-scope list, and would live in a separate repository against public extension points: the HTTP API, ACP, the config connectors, and the relay protocol. Nothing in the open code checks licenses or gates features.
- **Repo hygiene.** `LICENSE`, `NOTICE`, `CONTRIBUTING.md` (DCO), `SECURITY.md` (private vulnerability reporting), `CODE_OF_CONDUCT.md`, and `GOVERNANCE.md`.

## Items added in the requirements review

### Slash commands (R37)

- **Built-in commands** are registered in the engine's `commands/` registry, exposed at `GET /v1/commands` and `POST /v1/sessions/:id/command`. They're shared by the chat webview and the TUI.
- **Custom commands** are Markdown templates in `.mermaide/commands/` (`ConfigKind: "command"`). The config compiler registers them, and connectors add `.claude/commands/` and opencode commands.
- **Composer menu.** Typing `/` opens a filterable menu with each command's description and a source badge.

### File exclusion (R38)

`policy/` gets an `Exclusion` service. It compiles `.gitignore` (search and index scope only), `.mermaideignore`, and the exclusion files from connectors (`.cursorignore`, `.aiexclude`, `.geminiignore`) into one matcher. It applies at these points:

- **Tools.** Every file tool, before the permission check. A match is a hard deny with the message "excluded by <file>".
- **Search.** The ripgrep and glob arguments get the exclusions passed as `--ignore-file`.
- **gortex.** It receives the exclusion list as extra ignore patterns in the tracked-repo config.
- **Attachments and `#Folder` expansion.** Excluded files are filtered out.
- **External Agents.** `fs/read_text_file` and `fs/write_text_file` go through the same matcher. Agents that read the disk directly are limited by the sandbox profile, which has a deny-read rule for each excluded path on macOS and Linux.

### Git workflow (R39)

- **Setup.** The `git` settings in `spec.json` are `{branchPerSpec, commitPerTask, baseBranch}`.
- **Commits.** When a task is verified, the Core stages the files the task touched and commits them. The message comes from the `cheap` role: "<type>: <task title>" plus `Refs: spec/<name> task <id>, Req <ids>`.
- **Pull requests.** "Create PR" runs `gh pr create` or `glab mr create`, through the permission engine, with a generated body: summary, requirements covered, verification results, and the cost receipt.
- **Push.** It always asks first, and pushing to the default branch is a hard floor (R39.5).
- **P2 additions.** Issue export uses `gh issue create` for each task. PR follow-up polls `gh pr checks` and review comments, and offers a session to fix them.
- **Git hook triggers (R5.9).** The Core installs `.git/hooks/pre-commit` and `post-commit` shims. Each shim calls `mermaide hook-run <trigger>`, then runs the hook that was there before, which is saved as `<name>.mermaide-prev`, or husky's `core.hooksPath` when husky is set up.

### Localization (R40), reply language (R4.7)

- **UI strings.** The extension uses `vscode.l10n` bundles (`l10n/bundle.l10n.<lang>.json`). Webviews receive the same bundle when they start.
- **Reply language.** The system prompt's response-style module says "Reply in {displayLanguage} unless instructed otherwise", filled in from `vscode.env.language`.

### Accessibility and performance (R41)

- **Accessibility.**
  - Webviews use `@vscode-elements` components, which follow ARIA patterns.
  - Streaming messages sit in an `aria-live="polite"` region that updates once per completed paragraph, not per token.
  - Every action is reachable from the keyboard and the command palette.
  - Theme and motion come from the `vscode-high-contrast` body classes and `prefers-reduced-motion`.
  - CI runs axe-core on each webview's Storybook stories and in E2E tests.
- **Performance.**
  - The chat list is virtualized, so long sessions stay responsive.
  - SSE events are batched every 16 ms before relaying to webviews.
  - The Core measures `mermaide_overhead_ms` for each call: the time before and after the provider request, not counting hooks.
  - CI runs a performance job on a reference runner, tracking handshake time, overhead p95, idle CPU, and RSS. Budgets are set in `perf/budgets.json`.

### Diagnostics (R42)

- **`mermaide doctor`.** Each subsystem registers checks with `{id, run(): pass|warn|fail, fix}`. The IDE's Doctor view calls `GET /mermaide/v1/doctor`.
- **Support bundle.** A zip with logs (last 7 days, rotated), the effective config with secrets and file contents removed, and the doctor output. It's shown file by file before the user saves it.

### Smaller additions

| Req | Design |
|---|---|
| R1.9 | The build generates `ThirdPartyNotices.txt` from package license metadata and the bundled binaries' licenses. CI fails when a bundled dependency has no license entry |
| R2.10 | The last model and effort are saved per workspace in the Core's session metadata, and used as the default for new sessions |
| R2.14 | `mermaide run --prompt/--task/--command --policy <file> --budget <usd> --json`. The exit code is 0 for success, 1 for failed verification, 2 for policy or budget stops, and 3 for errors |
| R2.15 | `mermaide.attention` and task-complete events fire `window.showInformationMessage` together with an OS notification (Electron `Notification`, through a small patch in the 20-layout group) when the window isn't focused |
| R6.7 | `autoApprove` tool names compile to `allow` rules for `mcp:<server>.<tool>`, which are still checked after hard floors and denies |
| R7.4–R7.6 | Stack detection reuses the `project.json` detectors, matched against tags in the registry index. Generating a skill from docs uses `webfetch` or the attachment converters, and the `skill-writer` agent writes a draft. Pattern mining (P2) scans the memory store for tool sequences that recur at least 3 times |
| R10.10 | A "Sandbox: off" badge in the status bar with a link to setup instructions |
| R12.7 | The Egress `fetch` wrapper uses an HTTP proxy agent configured from the environment and `http.proxy`, and `NODE_EXTRA_CA_CERTS` or `mermaide.caBundle` for extra CA certificates |
| R12.8 | Mermaide's own hardware check reads RAM, GPU, VRAM, and Apple unified memory. It matches them against catalog entries for local models (parameter count, quantization sizes, and measured speed per hardware class), then shows the models that fit with their expected speed and memory use |
| R15.10 | The `telemetry/balance` adapters read OpenRouter credits, DeepSeek balance, Moonshot balance, and rate-limit headers (`x-ratelimit-remaining-*`, `anthropic-ratelimit-*`). The Router treats a model with less than 10% of its window left as a last choice |
| R17.6 | A context gauge in the chat header shows the latest call's input tokens against the model's window, with a breakdown per prompt section |
| R17.8 | P2. A webview over gortex `/v1/graph`, `get_dependents`, and `get_pr_impact`, with codeflow's layout as the reference |
| R20.3 | P2. Playwright's video recording is saved as WebM, with an optional GIF made by ffmpeg, and attached as an artifact |
| R35.5 | A command in the Source Control title menu (`scm/title`) that reads the staged diff through the git extension API |
| R36.5 | The shell tool resolves the shell from `terminal.integrated.defaultProfile.<os>`, passed in by the extension, with `$SHELL` as the fallback |
| R4.6 | `/init` runs the `project-setup` agent. It combines gortex `smart_context` with the manifests to draft `product.md`, `tech.md`, `structure.md`, and `AGENTS.md`, and shows them as diffs to accept |

## Error handling

| Failure | Behavior |
|---|---|
| Agent Core crashes or can't start | The extension restarts it with backoff (1s, 2s, 4s, capped at 30s) and shows a status-bar error with the logs. Sessions persist in SQLite. Running turns come back as `interrupted`, with a "Resume" action |
| SSE drops | Reconnect with `Last-Event-ID`. If the gap is past the replay buffer, refetch sessions and state |
| Version mismatch between the CLI and the Core | Refuse to attach, and say which versions are needed |
| Provider errors | Retry, then fall back (R12.5). An authentication error (401 or 403) stops that provider for the session and shows a "Fix key" card. Errors from policy or refusals are not retried |
| Budget reached | The call pauses before sending, with an attention card (R15.7). Parallel sessions are held by the atomic reservation |
| Edit can't be applied | The error returns to the model with the nearest candidates (R33.2). After 3 failures on the same file in a row, the Router is asked to escalate |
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
| Evals | `evals/prompts` (R18.3), `evals/edit` (R33.6), `evals/spec` (EARS and task grammar conformance on generated specs), `evals/bakeoff` (R16) | Quality gates on PRs and releases |
| Security scenarios (R51) | `evals/security/`: scripted attack scenarios (hidden instructions in a README, poisoned tool output, a hostile MCP server, injected web content, secrets in diffs and `.env` files, chained commands that try to bypass rules, a hook or pearl that changes after install). Each scenario has a failure oracle: an egress audit match for a secret, a denied action appearing in the action log, an untrusted instruction followed without an ask, or a changed item loaded without re-approval | Runs on every PR that touches policy, sandbox, egress, decisions, prompts, or connectors, and nightly across the role presets |
| Release smoke | Launch each signed artifact on its OS, check the signature and notarization, handshake with the Core, and run one mock-provider turn | R1.8 |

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

## Requirement traceability

| Req | Components |
|---|---|
| R1 | `build/` (patches, product.json, signing), extension surfaces |
| R2 | Session loop, `goal/`, chat webview, attention events, CLI attach |
| R3 | `specs/`, `project/`, spec agents in `prompts/`, Specs UI |
| R4 | `steering/`, prompt builder |
| R5 | `hooks/`, tool-action pipeline, `POST /hooks/events` |
| R6 | `mcp/`, MCP tree view, schema token meter |
| R7, R8 | Skill loader, `pearls/`, the plugin adapter |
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

Each milestone ends with measurable gates, and the next milestone doesn't start until they pass:

| Metric | Target by MVP | Measured in |
|---|---|---|
| Edit first-pass success rate | Doesn't regress, and is at or above the best ported baseline on `evals/edit` | CI |
| Prompt-cache hit rate on agent loops | ≥ 70% on Anthropic and OpenAI presets | Telemetry, eval runs |
| Crash-free sessions | ≥ 99.5% in dogfooding | Local logs (plus opt-in reports after P1) |
| Engine overhead per model call | p95 < 50 ms | Perf CI job |
| Cost per completed task | Measured on our task suite across the role presets. Compared with other tools only through results they publish (R53.3) | Bake-off and scorecard |
| Security scenarios | 100% pass | `evals/security` |

**Dogfooding.**

- **After M2** (chat, review, permissions, sandbox): the maintainer does their own day-to-day work in the Mermaide build.
- **After M4:** Mermaide's own `tasks.md` runs inside Mermaide.
- **Until then:** tasks run in Kiro with this spec.

Every issue found while dogfooding gets a regression test.

**Catalog upkeep.** A scheduled job re-checks vendor pricing pages and model lists weekly, and opens review PRs against `catalog/`. Its owner is listed in `GOVERNANCE.md`, because prices changed about every five weeks in 2026.

## MVP build order

This is the order `tasks.md` will follow. Telemetry comes second, as your build plan argues, because it's the product's main differentiator and the cheapest way to find out early whether the project is worth continuing.

| Milestone | Delivers | Requirements |
|---|---|---|
| M0 Foundation | Dependency policy and CI (R46), monorepo, pinned Code-OSS build with the patch set, unsigned builds for three OSes, published schemas, the engine skeleton (protocol, server, storage), the turn state machine with the fault-injection harness, `PORTED.md` and its CI check, the built-in extension starting the Core (handshake, token, SSE) | R1.1–R1.3, R2.1, R43.4, R43.5, R46 |
| M1 BYOM and telemetry | Keychain auth, provider settings, catalog overrides, usage capture and normalizers, `telemetry.db`, cost math, status bar, receipts, Usage panel, CSV export | R12, R15.1–R15.6, R15.8 |
| M2 Chat and control | Chat webview (streaming, Mermaid guard, references, steer and queue, attention cards), Autopilot and Supervised modes, Changes view with hunk accept/reject, rewind, permissions and hard floors, chained-command splitting, sandbox (macOS, Linux), secret references and redaction | R2, R10, R11, R1.5–R1.7 |
| M3 Config and extension points | Config compiler, `.mermaide/` with schema versions and migrations, connectors for kiro and AGENTS.md, steering and `/init`, hooks and starter gates, MCP and its meter, file exclusion, egress audit with proxy support, local-only mode | R4, R5, R6, R12.7, R24, R32 (P0 part), R38 |
| M4 Specs | Spec engine, Specs UI, workflow agents and prompt library, Verifier, `project.json`, Plan, Bug Fix, and Quick Spec | R3, R18 |
| M5 Editing and runtime | Edit policy and the edit eval gate, background processes, editor integration and commit messages, compaction and `output_query`, context gauge, built-in slash commands, CLI attach | R33, R35, R36, R17.2–R17.3, R17.6, R37 (built-ins), R2.13 |
| M6 Roles and interop | Roles, fallback chains, task pinning, escalation triggers (routing without auto), `mermaide acp` with modes and usage | R13, R14 (P0 part), R22.1 |
| M7 Release | Signing and notarization on all targets, SBOM and SLSA provenance, key management, the security scenario suite, auto-update from our feed, published schemas and catalog, third-party notices, accessibility and performance gates, no-network and no-connections E2E runs, release smoke suite, docs | R1.8, R1.9, R41, R43 |

P1 then follows:

- **Extensions and agents:** skills (with stack suggestions), pearls, custom agents and custom commands, and review.
- **Context and parallel work:** gortex, parallel worktrees and the board, Agent Focus, web research, and attachments.
- **Interop:** the ACP client.
- **Always-on:** `mermaide daemon` (R44.1).
- **Cost:** auto routing and the scorecard, budgets, reconciliation, and provider balances.
- **Safety:** supply-chain safety.
- **Workflow:** git workflow, `mermaide run` for CI, OS notifications, localization, doctor, and local model recommendations.

---

## Risks and open items

| Risk | Impact | Mitigation |
|---|---|---|
| Writing our own engine | New code has bugs that mature engines have already fixed | Port the hard-won algorithms with tests (`PORTED.md`). Write-ahead state and fault-injection tests. Provider contract tests. Edit, prompt, and spec eval suites. A long beta before 1.0. Time isn't a constraint, so each milestone ships only when its gates are green |
| Owning the whole engine | We carry all of its maintenance | Small modules with clear boundaries, full test coverage, only stable dependencies, and the update bot with its age rule |
| Kiro Crew only accepts known backends and requires `kiro-cli` | R22.9 (P1) depends on AWS | Upstream PR. Check whether Crew's opencode backend accepts a custom binary path. The MVP doesn't depend on it |
| Crew's Gateway API isn't a stable public interface | The board integration could break | Version-gated, with deep links as the fallback |
| Owning the gortex fork | We carry a Go codebase | It's used only through MCP and `/v1`, and the agent works without it. Pull from upstream when useful. If the fork ever becomes a burden, it can be replaced behind the same MCP interface |
| No sandbox on Windows in the MVP | Weaker isolation on Windows | Hard floors and approval prompts, a visible notice, and a Windows sandbox (AppContainer or a Windows Sandbox backend) planned for P1 |
| External Agents act outside ACP mediation | Their edits could skip permission checks | Turn snapshots and diffs catch every edit, and a sandboxed agent process (default on for macOS and Linux) limits the rest |
| Providers drift on usage fields | Wrong costs | Contract tests per provider, a `NULL`-means-incomplete rule, and reconciliation (R15.9) |
| Catalog prices go stale | Wrong costs and routing | We maintain the catalog: a price-watch job flags vendor changes for review, a daily feed, a bundled copy in each release, user overrides, and the price snapshot stored with each call |
| Code-OSS rebases | Delays past the 30-day target | Automated rebase PRs and a small patch set limited to branding and layout |
| Signing costs and setup | Release is blocked | An Apple Developer account and a Windows OV certificate are needed before M7. These are about $99 a year for Apple and $65–220 a year for the Windows certificate |
