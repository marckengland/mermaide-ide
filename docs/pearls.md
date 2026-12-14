# Install and use Pearls

Pearls bundle reviewed MCP servers, steering, skills, and hooks. Install a bundle through a review plan, then explicitly activate its MCP servers in a session. Opening the inventory, preparing a plan, installing, and matching a keyword never start an MCP server.

## Install a bundle

1. Open **Mermaide: Open Pearls** in the command palette. The existing Skills and Agent Config panel contains the Pearl inventory and review controls.
2. Select **Pearl** under **Resource kind**. Choose a workspace or user target and a source:
   - **Folder:** a prepared local bundle. **Mermaide: Prepare Pearl Install from Folder** opens the folder picker.
   - **Repository:** a public HTTPS `github.com/owner/repository` URL, an optional ref, and an optional source subfolder. Core resolves the ref to a commit and checks each downloaded blob against its tree identity.
   - **Registry:** a bundled registry ID. The inventory offers an authored `mermaide-review-kit` entry containing guidance only.
3. Select **Prepare review plan**. Review the source, resolved revision, hashes, file modes, changed files, scanner findings, every declared command, MCP launch configuration, hook, and requested permission. Process previews include the workspace and separate plugin-data write roots. An MCP allow list does not override policy denials or hard floors.
4. Resolve manual-content conflicts explicitly. Blocking findings require an explicit override and a reason; incomplete inspection cannot be overridden.
5. Select **I reviewed this exact plan**, then **Apply reviewed plan**.

Original files remain intact under `.mermaide/pearls/<name>/` or the user config folder's `pearls/<name>/`. Installation records the approved tree in the lock and content store. The source and destination must still match the preview when it is applied. Failed or stale updates retain the previous installation.

Sources are limited to 500 regular files, one MiB per file, ten MiB total, and 20 directory levels for source loading. Links, escaping paths, and credential-store paths are refused. Binary resources retain their bytes. New files receive owner-only permissions; executable files retain owner execute intent. Review and restore bind those modes as well as content.

Use a prepared local checkout for private repositories, other Git hosts, archives, and installer-dependent bundles. Mermaide does not run an installer script during preview or installation. Live GitHub interoperability remains separate from the bounded fixture checks.

## Use a reviewed bundle

Ask the agent to list the available Pearls. The single `pearls` tool provides these actions:

| Action | Arguments after `action` | Result |
|---|---|---|
| `list` | None | Admitted bundle names, descriptions, revisions, resource names, and server names |
| `activate` | `name`, `revision` | Starts that bundle's servers in this session and returns their tool schemas and connection states |
| `use` | `name`, `revision`, `server`, `tool`, `arguments` | Calls an activated server tool and returns its final result |
| `readSteering` | `name`, `revision`, `resource` | Reads an approved steering resource; file references use the normal read checks |
| `readSkill` | `name`, `revision`, `resource` | Reads an approved skill resource |

Copy `revision` from the current `list` result. Changing a resource or file mode invalidates that revision. An old call cannot authorize the replacement. Activation and use follow agent restrictions, permission cards, hooks, checkpoints, cancellation, redaction, and the normal side-effect rules. A server's read-only hint does not grant access to a read-only agent.

MCP schemas appear in the activation result. Individual Pearl MCP tools never join the global tool catalog. Activation belongs to one session. Another session activates separately; restarting Core leaves all Pearl servers inactive. Explicit reactivation retries failed servers and retains healthy connections. End Session closes that session's bindings. At most 32 session/bundle bindings can remain active at once.

The logical capability for bundle `review-kit` is `pearl.review-kit`. A custom agent needs `mcp:pearl.review-kit` to activate or use it. Individual policy targets add the original server and tool names, such as `pearl.review-kit.local.inspect`. Overlapping bundle names such as `kit` and `kit.local`, overlapping server names such as `local` and `local.extra`, and native MCP ancestor/descendant collisions prevent MCP activation and use. Conflicted private allow rules are removed. Guidance remains readable; rename or disable a conflicting owner before activating. This conservative restriction preserves existing permission identifiers. Plain read access permits resource reads and inventory; it does not permit activation.

Installed keywords produce at most three metadata reminders per message, using bounded whole-word and suffix-stem matching. Suggestions do not activate servers or load their schemas.

## Update, disable, or restore

Select **Review Pearl**, then prepare an update. The existing activation choice is retained. A bundle cannot rename itself through an update.

Use **Preview disabling** to prepare a disabled state. Applying it revokes bundled skills and hooks and closes active bindings, while retaining the original files. **Preview enabling** prepares manual availability again. Enabling does not start MCP servers.

Use **Preview locked restore** in a review plan to restore an approved version from the local content store. Restore works without the original source or network. Missing cached content is an error. External changes quarantine the whole bundle; review or restore them before using it again.

## Bundle formats

A native bundle has this layout:

```text
PEARL.md
mcp.json
steering/*.md
skills/<name>/SKILL.md
hooks/*.json
```

The optional component files use Mermaide's existing formats. A minimal manifest is:

```yaml
---
name: review-kit
description: Review changes against requirements and report evidence.
keywords: [review, regression]
pearlVersion: 1.0.0
---
Bundle overview.
```

`version` selects the front-matter schema and defaults to 1. `pearlVersion` identifies the bundle release. Native stdio servers start in the bundle root. Native hooks retain the ordinary workspace working directory; use an explicit package path for a bundled script.

Mermaide also interprets original [Agent Plugins 1.0](https://agent-plugins.org/specification) and manifested [Claude plugins](https://code.claude.com/docs/en/plugins-reference) in memory. Installation does not create a converted `PEARL.md`:

| Format | Supported components | Variable behavior |
|---|---|---|
| Agent Plugins 1.0 | Versioned root `plugin.json`, fixed `skills/`, `mcp.json`; stdio and Streamable HTTP | Single-pass `PLUGIN_ROOT`/`PLUGIN_DATA` expansion in the specified stdio fields. Remote URLs and headers stay literal. Host-owned environment values take precedence. |
| Claude plugins | `.claude-plugin/plugin.json`, default or declared skill paths, `.mcp.json` and declared JSON MCP entries, supported command hooks | Host-owned `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, and `CLAUDE_PROJECT_DIR`. Hook shell variables remain shell variables. |

Foreign values resembling Mermaide's `$env:NAME` syntax stay literal; they do not request Core secrets. Writable plugin data lives outside the immutable bundle, in the config root's `data/pearls/<name>/`. Sandboxed launch profiles retain the existing read protections, make the bundle read-only, and admit its separate data directory.

Unsupported component fields, hook actions/events, legacy SSE, MCP archives, and foreign host capabilities are reported and remain disabled. Valid independent components remain available. Claude commands, agents, LSP settings, and other host-only extensions are preserved as files and are not enabled by this adapter. A malformed required manifest prevents the bundle from loading.

The local checks use authored fixtures and a loopback fake provider. Linux, Windows, manual assistive-technology use, live third-party plugins, live repository imports, external OAuth, and hosted registry services remain unverified. A scanner result and review do not certify an executable or its transitive dependencies. See [Skills and configuration review](skills.md), [permission review](permissions.md), and [verification commands](../CONTRIBUTING.md#local-verification).
