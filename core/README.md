# Agent Core

Mermaide's own agent engine, in plain TypeScript on Node 24 LTS. `npm run build:core` bundles it with esbuild into `dist/mermaide.mjs` (the `mermaide` CLI; `mermaide serve` runs the workspace Core that IDE and terminal clients start or attach to). After `npm ci`, run `npm run native:prepare` and `npm run build:native` to prepare the pinned native source builds before building or testing. See [native inputs and notices](../docs/third-party-notices.md). Code ported from other projects is listed in `PORTED.md` (task 1.4), and their licenses are in `licenses/`.

See [architecture and data flow](../docs/architecture.md) for the component boundaries and stored data, or [all documentation](../docs/README.md) for user guides.

The [terminal guide](../docs/cli.md) covers shared slash commands, `chat`, `attach`, session ownership, and private local authentication.
The [model roles guide](../docs/models.md) covers reviewed workspace chains, model pins, escalation, and decision details.
The [task board guide](../docs/task-board.md) covers independent worktree dispatch, worker activity, execution identity and verified receipts.

Packages live in `packages/`:

| Package | What it does |
|---|---|
| `acp` | ACP v1 adapter, workflow modes, usage updates, and session identity mapping |
| `cli` | The `mermaide` binary; `serve.ts` wires every package into a running Core |
| `server` | Fastify HTTP and SSE on `127.0.0.1`, with bearer-token, Host, and Origin checks |
| `extension-api` | Standalone public IDE SDK: registrations, session events, and read ports |
| `plugin-api` | Standalone public Core plugin definitions and AI SDK provider types |
| `protocol` | The wire contract: zod schemas, routes, OpenAPI, the typed client |
| `engine` | Sessions, the turn state machine, the tool pipeline, prompts, compaction, subagents, review, checkpoint-aware model routing |
| `providers` | Model providers on the Vercel AI SDK, fallback chains, usage capture |
| `catalog` | The model catalog, signed feed, prices, roles, and presets |
| `companion` | Phone pairing, encrypted channels and shared transport contracts; see [Companion](../docs/companion.md) |
| `tools` | Built-in tools: read, write, edit, apply_patch, ls, glob, grep, shell, lsp, output_query, process controls, and the file watcher |
| `policy` | Permissions, hard floors, shell parsing, exclusion, redaction, secret references |
| `sandbox` | Seatbelt on macOS; bubblewrap, seccomp, and Landlock on Linux |
| `egress` | Core HTTP egress: proxies, local-only mode and network audit logging |
| `keychain` | Secrets in the OS keychain (or memory, for tests) |
| `storage` | The per-workspace SQLite store and its migrations |
| `telemetry` | Usage, cost, budgets, cache health, reconciliation, provider observations, OTLP metrics, and the dogfood record |
| `snapshot` | Shadow Git checkpoints; owned task worktrees, port blocks, exact review, and local merge/squash |
| `config` | The config compiler, connectors, exact-content admission, scanner, and reviewed write transactions |
| `steering` | Guarded steering and skill guidance, `#[[file:]]` includes, reviewed skill/Pearl source and plan services |
| `hooks` | Hook definitions, the sandboxed command runner, hook drafts |
| `mcp` | MCP clients (stdio and remote, OAuth) and their tools |
| `lsp` | A language-server client for diagnostics |
| `specs` | The spec workflow: phases, approvals, the task runner, the verifier, Bug Fix |
| `project` | `project.json` detection and trust confirmations |

Compaction uses the configured `summarize` role before the 85% context threshold or a price cliff. It retains canonical task state and user constraints separately from model-written summaries, records validation receipts, and preserves original messages on rejection. Oversized tool results have bounded previews and session-scoped `output_query` IDs. See the [scripted compaction comparison](../evals/compaction/README.md) for the retention probes, token accounting, file-read overhead, and limits.

`edit` and `apply_patch` share read hashes, path admission, per-file locks, staged diagnostics, and write-failure rollback with `write`. Unavailable language diagnostics stay explicit. Optional edit repair supplies an advisory suggestion after a missing match; the model must resubmit it. The [edit regression gate](../evals/edit/README.md) runs before packaging.

Background processes use the configured terminal shell and profile in the sandbox. Tools can access only their owning session. The explicit End Session action stops non-kept processes; completing an ordinary turn does not. Core shutdown stops all processes. Process keep flags do not bypass timeouts.

The [design](../.kiro/specs/mermaide-ide/design.md) describes the target architecture and current implementation contracts. The [task log](../.kiro/specs/mermaide-ide/tasks.md) distinguishes implemented work from release obligations. The protocol's typed client shares the server's route definitions; there is no separately generated HTTP client SDK. The public author SDKs are separate packages; see [the plugin and IDE API guide](../docs/plugins.md) for their contracts, isolation boundaries, and release gate.

Session artifacts use migration 14 and authenticated session-scoped save/list/get routes. The `artifact` tool derives session, turn and retry identity from Core context; previews use immutable IDs and metadata-only events. See [Agent Focus and session artifacts](../docs/agent-focus.md) for quotas and backup recovery.

Independent review uses migration 16, the Engine review coordinator, and the CLI source/worker adapter. Models run through normal budget and policy admission in isolated read-only sessions. Run history is saved metadata; individual reads and completion gates validate source and configuration identity. See [code reviews](../docs/code-reviews.md) for source limits, security evidence and optional integration.
