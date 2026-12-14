# Mermaide

Mermaide is an AI coding IDE built on Code-OSS, with its own agent engine. Use it to chat about code, work from reviewed specs, run tasks, and inspect changes before accepting them. You choose the model providers and keep their keys in your OS keychain. The same engine also serves the terminal and ACP clients.

**Pre-v1, experimental.** Development is verified locally on macOS. Signing, release security, performance and dogfood gates remain open. See [current status and limits](docs/status.md) before treating a completed task as release readiness.

## Start here

| You want to… | Read |
|---|---|
| Set up the app and save a provider key | [First-run setup](docs/onboarding.md) |
| Choose models or set a spending limit | [Model roles](docs/models.md), [budgets](docs/budgets-and-pairing.md) |
| Work from requirements, design and tasks | [Spec workflow and verification](docs/spec-workflow.md) |
| Understand how the IDE and engine connect | [Architecture and data flow](docs/architecture.md) |
| Build or contribute | [Source setup](#develop-from-source), [Contributing](CONTRIBUTING.md) |
| Find another feature or reference | [Documentation index](docs/README.md) |

## How it fits together

```mermaid
flowchart LR
    IDE[Code-OSS IDE] --> Extension[Built-in extension]
    Extension <-->|Authenticated HTTP and events| Core[Agent Core]
    CLI[Terminal client] <--> Core
    ACP[ACP client] <--> Adapter[Mermaide ACP adapter]
    Adapter <--> Core
    Core --> Models[Your model providers]
    Core --> Tools[Reviewed tools and sandboxed commands]
    Core --> State[Local history, checkpoints and usage]
```

The extension starts or attaches to the Core for the workspace. Core owns sessions, model calls, tool permissions and task verification. Editor controls and file navigation stay in the extension host. [External ACP agents](docs/external-agents.md) can also use the shared chat and Changes view; they manage their own model authentication and may report less usage information.

## Develop from source

Use the Node 24 version in [.nvmrc](.nvmrc) before installing dependencies. macOS is the current verification target. Native builds also need Git, Python 3 and Xcode command-line tools; see [pinned native inputs and prerequisites](docs/third-party-notices.md#prepare-and-build-native-inputs).

Run from the repository root:

```sh
npm ci
npm run native:prepare
npm run build:native
npm run check
```

| Command | Purpose |
|---|---|
| `npm run build:core` | Bundle the Core and CLI |
| `npm run build:extension` | Build the extension and webviews |
| `npm run catalog:build` | Validate and compile the model catalog |
| `npm run check` | Run the standard tests, typecheck, builds and policy checks |
| `npm run check:full` | Add browser checks and, when build inputs changed, IDE build and packaged verification |
| `npm run build:ide` | Build the IDE from pinned Code-OSS sources |

The [build guide](build/README.md) covers the full app. [Contributing](CONTRIBUTING.md#local-verification) defines the checks, Node selection, platform evidence and pre-push hook. Standard checks use local fake providers and memory credentials; live model tests require a separate opt-in.

## Where things live

| Path | Contents |
|---|---|
| [core/](core/README.md) | Agent engine, CLI, HTTP protocol, tools, persistence and public SDKs |
| [extensions/mermaide/](extensions/mermaide/README.md) | Built-in extension, native editor actions and React webviews |
| [build/](build/README.md) | Code-OSS pin, patches, branding, build and packaged checks |
| [catalog/](catalog/README.md) | Provider/model metadata, prices and role presets |
| [prompts/](prompts/README.md) | Versioned prompt library and reply guidance |
| [schemas/](schemas/README.md) | Configuration schemas |
| `registry/` | Bundled extension recommendations, MCP starter data and signed-index tooling |
| `apps/companion/`, `relay/` | Optional phone app and its separately deployed [relay](docs/companion-relay.md) |
| `evals/`, `perf/`, `scripts/` | Regression cases, performance budgets and verification tools |
| [docs/](docs/README.md) | Feature guides, architecture and maintenance references |

Workspace configuration lives in `.mermaide/`; user configuration lives in `~/.mermaide/`. Provider keys belong in the OS keychain, not YAML or editor settings. Nothing automatically loads a `.env` file. [.env.example](.env.example) lists supported process variables with empty values.

## Product contract and contributing

The active specification is split into [requirements](.kiro/specs/mermaide-ide/requirements.md), [design](.kiro/specs/mermaide-ide/design.md), [accepted decisions](.kiro/specs/mermaide-ide/decisions.md) and [tasks with evidence](.kiro/specs/mermaide-ide/tasks.md). Keep their IDs stable when changing behavior.

Read [Contributing](CONTRIBUTING.md) before submitting work. Commits require a DCO sign-off (`git commit -s`). General GitHub workflows remain manual; the security-scenario and Kiro ACP jobs are the approved automatic exceptions.

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
