# Accepted design decisions

This summary preserves the reasoning needed to review the active specification. It describes the chosen approach, including planned components; the [task log](tasks.md) records what is implemented. Historical comparisons and exploratory research are maintained separately and do not override the [requirements](requirements.md).

## Build the IDE from pinned Code-OSS

Mermaide uses the VSCodium approach: a pinned Code-OSS revision, build scripts, and a patch set. Agent features live in the built-in extension and the Core sidecar. This keeps upstream integration focused on the patch set rather than a large, divergent editor fork.

The tradeoff is owning the build, upstream patch compatibility, distribution, and release signing. See the [build guide](../../../build/README.md) and Requirement 1.

## Own the TypeScript Agent Core

The Core runs as a Node 24 sidecar. Mermaide owns the model-call and tool-action pipelines so routing, telemetry, policy, hooks, and durable turn state can share their contracts.

Owning the engine adds implementation and maintenance work. Selected algorithms can be ported under the project's license policy, with tests and attribution. [PORTED.md](../../../core/PORTED.md) records actual ports and their source revisions; research comparisons do not authorize copying code or adding dependencies. Requirement 46 governs dependency adoption.

## Keep configuration native and integrations optional

`.mermaide/` holds native configuration. Connectors provide compatibility with other tools' configuration folders, with precedence defined by the configuration design. External-agent connections are optional under Requirement 43.

The tradeoff is maintaining Mermaide's implementation and connector compatibility. Accepted behavior must not depend on access to another agent product or to private project notes.

## Plan the code graph as an owned component

The design selects a gortex-based graph component for editor overlays, session-specific graph state, and live updates. These are design requirements, not a claim that a graph fork is already present or verified.

The tradeoff is owning integration and maintenance of that component. Dependency and license review still apply before adoption. See Requirements 17 and 21 and the graph sections of [design.md](design.md).

## Keep model defaults in the catalog

The checked-in [catalog](../../../catalog/README.md) and role presets define model defaults. Historical benchmark rankings and suggested model chains are not current configuration. Provider-reported token usage and the call's catalog price snapshot determine recorded cost; missing inputs remain incomplete under Requirement 15.

Changing a model default requires reviewing its catalog entry and applicable permissions. Training and prompt work remain subject to Requirement 53 and the [contribution rules](../../../CONTRIBUTING.md).

## Build recommendation work on verified task evidence

Accepted on 2026-11-02. Complete the nine findings in the [completed-task review](../../../docs/task-review.md) before task 5.9's read-only Spec Map. Then implement 6.5's compaction validation and the reviewed skill-update flow across 14.2, 10.1, and 10.5. The [execution order](tasks.md#current-implementation-order-2026-11-02) records the gates. Early scheduling does not promote P1 or P2 requirements to MVP release obligations.

The Spec Map extends the existing spec parsers and receipts. Compaction extends the existing survival contract. Skill updates combine discovery, connector precedence, and the existing lock/write guard into one reviewed transaction. These choices avoid duplicate stores, parsers, and task owners. The tradeoffs are evidence/receipt storage, validation overhead, and more deliberate skill updates. Read-only graph rendering leaves visual authoring for later.

Later recommendations extend existing owners: task 15.5 for local-model measurement provenance, 11.2 for worker activity, 19.1 for durable handoffs, 16.1 for real-session evaluation, 19.3 for reviewed lessons, and 9.5 for sandboxed document conversion. Their design sections link the upstream prior art. React Flow, Promptfoo, and MarkItDown are candidates, not adopted dependencies. The graph design keeps mermaide-graph; the Core stays TypeScript. Any source port needs attribution and tests, and dependency adoption still needs separate approval under repository policy.

## Host the git-index registry under the maintainer account

Selected by the user on 2026-11-16: use `marckengland/mermaide-registry` and `https://mermaide.marckengland.com/registry/v1/`. This replaces the earlier illustrative `mermaide/registry` repository name without changing task or requirement IDs. The site root remains available for the project homepage and documentation.

The static registry reuses the existing DSSE/Ed25519 package format and separates untrusted submissions from protected namespace authorization and signing. Signed index and revocation snapshots expire after 24 hours and advance one sequence at a time. DNS verification is bound to the namespace and signing key. This requires periodic refresh and explicit root-key custody; it does not provide measured download counts or automatic root-key rotation. The user approved the separate repository, CI signing secret, Pages/HTTPS and DNS launch on 2026-11-16. The initial registry uses a dedicated Ed25519 key in a main-restricted GitHub environment, with a private local backup; this is the explicitly approved launch custody, not evidence of hardware-backed storage or a two-maintainer key ceremony. Those release requirements remain open in task 8.7 (R50.3, R50.6). The scan/release workflow and exact Pages build passed on 2026-11-16, with enforced HTTPS and a public sequence-two snapshot verified against the IDE-pinned key. Task 20.4 records the evidence and limits. See [registry operations](../../../docs/registry.md).
