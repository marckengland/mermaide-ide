# Marketplace

Run **Mermaide: Open Marketplace** from the command palette. The view searches signed Mermaide packages and Open VSX editor extensions in one list. Use **Package kind** to filter by contribution type or show installed entries.

Select a result to inspect its publisher, version, declared capabilities, scan status, license and changelog. Unknown install counts stay unknown. Open VSX download counts are reported by that gallery; they are not Mermaide installation counts. An Open VSX namespace badge describes namespace membership, not ownership of a verified domain.

## Review an installation change

Choose **Install**, **Update**, **Enable**, **Disable** or **Remove**. Read the exact version and authority in the review, check the confirmation box, then choose **Confirm change**. Canceling a review leaves the current installation unchanged.

A package review binds the signed archive digest, accepted registry sequence and previous installation state. It expires after five minutes and works once. An update that adds filesystem, network, shell or named-secret capabilities shows those additions separately. Updating a disabled package keeps it disabled. Incompatible Mermaide versions and unsupported Extension API majors cannot activate.

Editor extensions use the IDE's native extension manager. They have native editor authority rather than Core plugin capability isolation. Mermaide package signatures and scan results do not apply to them. New editor installations and updates require a verified Open VSX namespace, a compatible pinned version, universal platform metadata and no undeclared dependency or extension-pack expansion. Already installed editor versions can be explicitly enabled, disabled or removed offline. Native policy remains in force, and a reload may be required to finish a native change.

## Package contributions

Installed packages contribute only the resources selected by their manifest. Skills, steering, agents, commands, hooks and Pearls use the existing configuration consumers and review gate. Package files do not overwrite workspace configuration. MCP services still require their ordinary session activation and launch checks.

Prompt packs add explicit user-prompt templates. They do not replace system prompts. Theme packs register local color themes through a generated metadata-only extension; installation does not select a theme automatically. Theme includes and external token-color files are refused. Generated theme registrations are scoped to the workspace, contain no executable entry point, and are withdrawn when the approved contribution disappears.

Plugin, connector and model-provider packages use the existing isolated plugin worker. Every invocation rechecks package admission, and broker operations retain both declared-capability and Core permission checks.

## Registry freshness and revocation

Opening Marketplace checks the signed catalog. With installed packages and workspace trust, Core also checks at startup and every six hours. An empty, idle Core makes no registry or gallery requests. **Check updates** requests a fresh check. It preserves accepted sequences, immutable versions and known revocations across restart. A higher signed sequence cannot erase an earlier revocation. A fresh signed cache may restore a previously approved package offline; expired or uncertain metadata cannot authorize activation.

A discovered revocation disables the matching installed version before the refresh completes. The view shows its reason. Changed managed files are quarantined, and old configuration references lose their approval. Storage failures or interrupted state updates block activation until a valid refresh can establish current authority. Disable and remove remain available offline.

Core owns private installation state and content-addressed archives below its data directory. Managed configuration lives in an owned subdirectory of the user configuration directory. Removal withdraws authority and cleans unchanged owned files. Modified cached files remain inert and are preserved for inspection.

Local-only mode blocks remote registry and gallery reads, including when a host is otherwise allowlisted. Responses are bounded, redirects are refused, and requests use Core's Egress audit. Catalog contents never become executable HTML in the view.

## Report a package

Choose **Report package**. For a Mermaide package, the host offers to open a draft issue in the configured registry repository. For an editor extension, it offers the fixed Open VSX entry. Review and submit the report yourself. Opening the view or preparing a report posts nothing and sends no project contents.

See [registry operations](registry.md), [package format](packages.md) and [Core plugin development](plugins.md).

## Verification limits

Local tests use ephemeral signing keys, audited local HTTPS, disposable editor extensions and memory keychains. They do not require production signing keys or model API credits. Other-platform installation, live publisher submissions, real-gallery update failures, physical power-loss durability and hostile same-user filesystem races require separate evidence. Automated accessibility checks do not establish manual screen-reader support.
