# Architecture and data flow

Mermaide combines a Code-OSS editor with its own Node 24 agent engine. The built-in extension connects the editor to that engine. Terminal and ACP clients can use the same Core services without the IDE.

This guide describes the current component boundaries. The [design specification](../.kiro/specs/mermaide-ide/design.md) defines detailed contracts; [status](status.md) records unfinished work and platform limits. Find feature instructions in the [documentation index](README.md).

## Components

```mermaid
flowchart TB
    subgraph Clients
        Views[Chat and feature webviews]
        Native[Native editor controls]
        Terminal[Terminal client]
        ACPClient[External ACP client]
    end
    Views -->|Validated messages| Host[Built-in extension host]
    Native <--> Host
    Host <-->|Authenticated HTTP and SSE| API[Core API]
    Terminal <--> API
    ACPClient <--> ACPAdapter[Mermaide ACP adapter]
    ACPAdapter <--> API
    API --> Engine[Sessions and turn engine]
    Engine --> Models[Model selection and budget admission]
    Models --> Egress[Core HTTP egress]
    Egress --> Provider[Configured provider]
    Engine --> Policy[Tool policy, hooks and checkpoints]
    Policy --> Tools[Tools and sandboxed processes]
    Tools --> Workspace[Workspace files]
    Engine --> Store[Workspace history and receipts]
    Models --> Usage[Usage and shared budgets]
```

| Part | Owns | Source entry point |
|---|---|---|
| IDE build | Code-OSS pin, patches, branding and bundled payloads | [Build guide](../build/README.md) |
| Extension host | Core attachment/startup, native editor actions and webview route grants | [Extension guide](../extensions/mermaide/README.md) |
| Core launcher | Service wiring, workspace ownership and shutdown | [serve.ts](../core/packages/cli/src/serve.ts) |
| API and protocol | Authenticated routes, event streams, schemas and typed client | [server](../core/packages/server/), [protocol](../core/packages/protocol/) |
| Engine | Sessions, prompts, turns, compaction and model/tool coordination | [engine](../core/packages/engine/) |
| Advisory decisions | Bounded questions, model admission, metadata and feedback | [Decisions](decisions.md), [engine decision service](../core/packages/engine/src/decisions/) |
| Execution boundary | Permission decisions, hooks, checkpoints, tools and OS isolation | [Core package map](../core/README.md), [sandbox guide](sandbox.md) |
| Spec services | Document approvals, task execution, checks and receipts | [specs](../core/packages/specs/), [workflow guide](spec-workflow.md) |

## From a message to a reply

```mermaid
sequenceDiagram
    actor User
    participant UI as Chat
    participant Host as Extension host
    participant Core as Agent Core
    participant Model as Model provider
    participant Tool as Tool pipeline
    User->>UI: Submit message and references
    UI->>Host: Send typed request
    Host->>Core: Validate and submit
    Core->>Core: Assemble context, choose model, admit budget
    Core->>Model: Send request through Egress
    Model-->>Core: Stream text or request a tool
    opt Model requests a tool
        Core->>Tool: Check paths, policy and hooks
        opt Permission answer required
            Core-->>Host: Pending attention card
            Host-->>UI: Show permission request
            User->>UI: Answer
            UI->>Host: Submit answer
            Host->>Core: Validate current card and answer
        end
        Tool-->>Core: Result and tracked edits
        Core->>Model: Continue with tool result
    end
    Core-->>Host: Events, reply and usage state
    Host-->>UI: Update shared session
```

A provider can request several tools and model calls during a turn. A denied action stays denied; a model reply cannot grant permission. Completing a turn does not automatically accept its edits or certify a spec task. Task verification and change review have their own gates.

For native agents, Core assembles the prompt library and reviewed guidance. Compaction keeps canonical task state and constraints separate from model-written summaries. Large tool outputs have bounded previews and session-scoped lookup IDs. See [Core behavior](../core/README.md) and [compaction evaluation](../evals/compaction/README.md).

## Trust and network boundaries

| Boundary | Rule | Details |
|---|---|---|
| Webview → extension host | Webviews receive narrow route grants. Native file actions remain in the host; stored credential values are not returned to webviews | [Extension guide](../extensions/mermaide/README.md) |
| Client → Core | Local HTTP uses bearer authentication with Host and Origin checks. Workspace attachment checks private discovery files and a local credential endpoint. On Windows, the native broker verifies the storage and pipe ACLs and the peer logon identity | [CLI ownership](cli.md) |
| Workspace config → active agent | Native workspace trust and exact-content agent-config review are separate gates | [Skills and config](skills.md), [onboarding](onboarding.md) |
| Model → tool | Core derives actions and applies policy, hooks, path checks and supported OS isolation | [Sandbox](sandbox.md), [permission review](permissions.md) |
| Core → HTTP destination | Egress applies network policy, local-only restrictions and audit logging | [Privacy and sandbox](sandbox.md), [audit log](audit-log.md) |
| Package → plugin execution | Signatures, scan evidence and reviewed capabilities precede isolated execution | [Marketplace](marketplace.md), [plugin host](plugins.md) |

Egress is the Core's HTTP boundary. External agent processes, MCP servers and SSH connections have their own launch and transport restrictions; they are not all HTTP requests through Egress. An external ACP agent owns its model authentication and may report less usage than a native provider. See [external agents](external-agents.md) before comparing their cost records.

## Where data goes

Default paths below can change through explicit runtime configuration. Nothing automatically loads a `.env` file.

| Data | Default location or owner | Notes |
|---|---|---|
| Workspace configuration and specs | `.mermaide/`; supported connectors can read `.kiro/` | Executable configuration requires review |
| User model settings | `~/.mermaide/models.yaml` | Workspace role overrides cannot replace user credentials or provider endpoints |
| Provider credentials | OS keychain | Entered through a password control; saved keys are not returned to the UI or stored in model YAML |
| Session history and workspace receipts | `~/.mermaide/data/workspaces/<workspace hash>/core.db` | Workspace identity uses its canonical path |
| Reported usage, calculated cost and shared budgets | `~/.mermaide/data/telemetry.db` | Missing billable usage stays explicit; a subtotal is not a complete bill |
| Core discovery metadata | Private files under `~/.mermaide/data/run/` | Used for attachment; not a public API or portable backup |
| Checkpoints and artifacts | Core-managed storage | Retention and backup rules vary by category |

See [storage and recovery](storage.md) for cleanup and portable archives, [billing](billing-and-metrics.md) for reconciliation and optional OTLP export, and [model roles](models.md) for configuration precedence. The default paths come from [discovery.ts](../core/packages/cli/src/discovery.ts), [runfile.ts](../core/packages/cli/src/runfile.ts) and [service wiring](../core/packages/cli/src/serve.ts).

## Find the relevant checks

| Change | Evidence to inspect or run |
|---|---|
| Protocol or Core behavior | `npm run check`; tests beside the owning package |
| Webview interaction or accessibility | `npm run test:webviews` |
| Native editor behavior or packaged payloads | `npm run check:full -- --ide` |
| Public SDK contract | `npm run check:apis` |
| Spec structure or references | `npm run eval:spec -- --strict` |
| Reply formatting | [Chat evaluation](chat-quality.md); live calls are a separate opt-in |

These are navigation hints, not a substitute for the [verification rules](../CONTRIBUTING.md#local-verification). Local macOS results do not establish Linux, Windows or release readiness.
