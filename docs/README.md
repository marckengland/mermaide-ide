# Mermaide documentation

Start with [first-run setup](onboarding.md) to use the app, or the [repository README](../README.md#develop-from-source) to build it. [Architecture](architecture.md) explains the parts and their data flow. [Development status](status.md) separates delivered work from release blockers.

## Use the IDE and agents

| Goal | Guide |
|---|---|
| Set up providers, save keys and import a profile | [Onboarding](onboarding.md), [migrate a Kiro project](migration.md) |
| Plan work and verify tasks | [Spec workflow and Spec Map](spec-workflow.md) |
| Choose models, roles and routing | [Models](models.md), [local model recommendations](local-models.md) |
| Limit spending and understand reported costs | [Budgets and pairing](budgets-and-pairing.md), [billing, balances and metrics](billing-and-metrics.md) |
| Use the terminal or run without an interactive UI | [CLI and slash commands](cli.md), [CI runs](ci.md) |
| Review edits and independent findings | [Code reviews](code-reviews.md), [Git workflow](git-workflow.md) |
| Work on independent tasks in parallel | [Task worktrees](worktrees.md), [Task Board](task-board.md) |
| Use full-window chat and saved previews | [Agent Focus and artifacts](agent-focus.md) |
| Check reply clarity, tables and charts | [Chat quality](chat-quality.md) |
| Research pages and retain sources | [Web research](web-research.md) |
| Run goals and control notifications | [Goals and notifications](goals-and-notifications.md) |
| Review and recall durable knowledge | [Session memory](memory.md) |
| Configure advisory points, inspect predictions, and label outcomes | [Decisions](decisions.md) |
| Use another display language | [Localization](localization.md) |

## Configure and extend

| Goal | Guide |
|---|---|
| Review executable configuration and skills | [Skills and agent config](skills.md) |
| Create agents or reusable commands | [Custom agents](custom-agents.md), [custom commands](custom-commands.md) |
| Install capability bundles and activate MCP tools | [Pearls](pearls.md) |
| Browse packages and editor extensions | [Marketplace](marketplace.md) |
| Build and submit a package | [Package format and CLI](packages.md) |
| Write a plugin or integrate an IDE extension | [Plugin host and APIs](plugins.md), [Extension SDK](../core/packages/extension-api/README.md), [Plugin SDK](../core/packages/plugin-api/README.md) |
| Operate a signed package index | [Registry operator guide](registry.md) |
| Run another ACP agent inside Mermaide | [External agents](external-agents.md) |
| Use Mermaide from Zed or a JetBrains ACP client | [Mermaide ACP server](acp.md) |
| Connect Kiro Crew | [Crew connection and remaining upstream work](kiro-crew.md) |

## Operate and troubleshoot

| Goal | Guide |
|---|---|
| Understand tool isolation and permission review | [Sandbox](sandbox.md), [permission review](permissions.md) |
| Diagnose a problem or prepare a support bundle | [Doctor](doctor.md) |
| Inspect actions and integrity checks | [Audit log](audit-log.md) |
| Set retention, clean storage or restore a backup | [Storage](storage.md) |
| Keep Core running without an IDE window | [User daemon](daemon.md) |
| Inspect interrupted work and restart behavior | [Durable jobs](jobs.md) |
| Schedule bounded recurring checks | [Monitors](monitors.md) |
| Attach to another machine | [Remote daemons](remote-daemons.md) |
| Connect private messaging bots | [Messaging surfaces](messaging-surfaces.md) |
| Continue a session from a phone | [Companion](companion.md), [relay operations](companion-relay.md) |

## Develop and maintain

| Reference | What it covers |
|---|---|
| [Architecture](architecture.md) | Components, request flow, trust boundaries and stored data |
| [Contributing](../CONTRIBUTING.md), [verification rules](../.kiro/steering/verification.md) | Setup, DCO, configured checks and evidence requirements |
| [Core](../core/README.md), [extension](../extensions/mermaide/README.md), [IDE build](../build/README.md) | Source layout, ownership and build steps |
| [Model catalog](../catalog/README.md), [prompts](../prompts/README.md), [schemas](../schemas/README.md) | Model data, prompt changes and config contracts |
| [Local checks and CI costs](ci-and-costs.md) | Manual workflows and approved automatic jobs |
| [Maintainer checklist](maintainer-checklist.md), [publication](publication.md) | Update and release procedures |
| [Dogfood](dogfood.md), [issue log](dogfood/issues.yaml) | Dogfood evidence and outstanding issues |
| [Packaged performance](performance.md) | Reference measurements and performance gate |
| [Dependencies](dependencies.md), [native inputs and notices](third-party-notices.md) | Generated inventory, pinned native builds and license evidence |
| [Security scenarios](../evals/security/README.md), [Windows VM](windows-vm.md) | Attack/control cases and optional platform checks |

## Specifications and historical evidence

| Document | Authority |
|---|---|
| [Requirements](../.kiro/specs/mermaide-ide/requirements.md) | Product obligations and stable acceptance-criterion IDs |
| [Design](../.kiro/specs/mermaide-ide/design.md) | Target architecture and implementation contracts |
| [Accepted decisions](../.kiro/specs/mermaide-ide/decisions.md) | Recorded choices and their reasons |
| [Tasks](../.kiro/specs/mermaide-ide/tasks.md) | Delivery state, per-task evidence, dependencies and release blockers |
| [Spec templates](../.spec-workflow/user-templates/README.md) | Structure for new project specs |
| [Completed-task review](task-review.md), [criterion migration](../.kiro/specs/mermaide-ide/criterion-migration.md) | Historical audit and earlier criterion splits |

A task link describes intended coverage. Verification needs current evidence; a checked task alone does not prove every linked criterion. Historical plans and audits retain the scope of their original revision. Use the current guides and task log when they differ from an old plan.

Private research and handoffs may exist in an optional sibling notes checkout. Public builds, checks and contributor instructions do not depend on it.
