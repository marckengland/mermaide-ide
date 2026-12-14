# Registry indexes

This directory contains the indexes currently bundled with Mermaide:

| File | Purpose |
|---|---|
| `recommended-extensions.json` | Recommended editor extensions from verified Open VSX namespaces |
| `pearls.json` | Authored guidance-only Pearl bundles embedded in Core |
| `external-agents.json` | Pinned ACP distribution metadata for the external-agent client |
| `mcp-starter.json` | The starter MCP pack |
| `mcp-starter.schema.json` | The starter pack's schema |

Bundled skill suggestions are authored TypeScript, React, and Python packs embedded in `core/packages/config/src/skill-registry.ts`. Core detects stack hints without running project code. Suggestions require a reviewed install plan. See the [Skills guide](../docs/skills.md).

The [Pearl guide](../docs/pearls.md) covers reviewed folder, pinned public GitHub, and bundled-registry installs. The bundled review kit starts no process and makes no network request.

The [external-agent guide](../docs/external-agents.md) covers the offline curated index, opt-in daily public cache, explicit managed installs and custom commands.

Hosted Mermaide Pearl, skill, and external-agent feeds remain planned work. See [tasks.md](../.kiro/specs/mermaide-ide/tasks.md), groups 10, 12, and 20. Requirement 43.6 defines configurable publication URLs; the bundled indexes do not establish that a hosted feed is available.

[Package submission contract v1](PACKAGES.md) defines the task 20.1 proposal layout, namespace profiles and publisher/marketplace trust boundary. The [git-index operator guide](../docs/registry.md) documents task 20.4’s standalone scan/release tool and generated repository kit. Its public repository and HTTPS launch require separate observed evidence.
