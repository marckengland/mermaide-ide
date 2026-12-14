# Graph engine dependency proposal

Task 9.1 requires a Mermaide-owned gortex fork, supervised by Core and shipped as `mermaide-graph`. This proposal requests dependency approval only. It does not approve publication, paid services, dependency-policy exceptions, or a release claim.

## Proposed inputs

| Input | Exact selection | Evidence |
|---|---|---|
| Source | `zzet/gortex` tag `v0.64.7`, commit `d8c130ff9b8f63306ace76eb4bbaa7dda594d2a2` | [Tag reference](https://api.github.com/repos/zzet/gortex/git/ref/tags/v0.64.7), [release](https://github.com/zzet/gortex/releases/tag/v0.64.7) |
| Source license | Apache-2.0; retain upstream license and notices | [License](https://github.com/zzet/gortex/blob/v0.64.7/LICENSE.md), [vendored notices](https://github.com/zzet/gortex/blob/v0.64.7/NOTICE) |
| Go build toolchain | Go `1.27.3`, isolated from the system installation | [Official downloads](https://go.dev/dl/); the selected source requires Go `1.27.0` |
| macOS arm64 toolchain archive | `go1.27.3.darwin-arm64.tar.gz`, SHA-256 `dd3908cf20959d798c1e06ebe5b72213f0505ce01373b40ce3110975a6cd99c2` | Official download checksum, checked 2026-11-04 |
| Go modules | The selected commit's original `go.mod` and `go.sum`, including its two in-tree replacements | [Module declarations](https://github.com/zzet/gortex/blob/v0.64.7/go.mod), [checksums](https://github.com/zzet/gortex/blob/v0.64.7/go.sum) |

The release was published on 2026-10-04 at 16:18 UTC. It is the newest of the five current releases that is at least 30 days old on 2026-11-04, matching the graph selection rule in the accepted design. The newer four releases are younger than 30 days. The source is not archived as of this review.

The upstream module file declares 343 versioned module requirements. That is a substantial native dependency graph, not a small JavaScript package. Upstream's third-party document lists modules but does not establish every module's license or the compiled binary's complete notice closure. Those checks remain required before adoption can be called complete.

## Implementation boundaries after approval

- Import the pinned source under `graph/` with provenance. Preserve original license and notice text, record every local modification, and remove telemetry and config-rewriting `init`/`install` behavior as task 9.1 requires.
- Keep the TypeScript Core. Add supervision, authenticated local transport, restart backoff, and the accepted narrow internal MCP tool profile. Existing grep and LSP remain available when the graph is unavailable.
- Keep the original module checksums. Do not run an unreviewed upgrade or silently accept a different module version. Report dependency-age, license, vulnerability, and toolchain problems before requesting any necessary exception.
- Integrate source builds and notice verification with the existing build policy. Automatic workflows retain their existing manual-only policy; this proposal adds no new automatic Actions exception.
- Use isolated temporary workspaces and local fake providers. Do not read project credentials, call paid providers, publish artifacts, or create a remote GitHub fork.

This approach preserves the accepted graph architecture and its upstream behavior. It adds Go/CGo builds and a large module graph to maintain. Keeping a long-lived source fork also makes future upstream merges harder; the provenance record and focused local patch set must make those merges reviewable.

## Required verification

Before completion, verify pinned source and module hashes, original license text for the actual compiled closure, dependency policy, telemetry removal, and the absence of config-rewriting commands. Exercise real local daemon startup, authentication rejection, bounded restarts, shutdown, narrowed tools, and fallback without a daemon. Run the upstream checks relevant to the retained source and Mermaide's configured `npm run check` and `npm run check:full -- --ide` with in-memory credentials.

Task 9.1 also requests builds for all six targets. A macOS build alone cannot satisfy that obligation. Record unavailable platform/toolchain checks explicitly and leave the task open if its required build evidence is missing. Do not claim CI execution before publication and observed runs.

## Approval scope

Approval permits this exact source import, its pinned Go dependency graph, the isolated Go toolchain, and build/runtime wiring. Dependency or license exceptions, unrelated npm changes, signing, hosted services, and Git publication require separate authorization. Approval was requested before installing these inputs; isolated preflight results follow.

## Approved preflight and current hold

The user approved the proposed inputs on 2026-11-04. An isolated checkout verified the source commit, and the isolated Go toolchain matched the official checksum and reported `go1.27.3 darwin/arm64`. Downloading the original module graph completed successfully: 341 downloaded modules plus two in-tree replacements. No graph source or module dependency has been imported into the Mermaide working tree.

License review found no root license file in these six pinned module archives or their corresponding repository trees:

| Module under `github.com/gortexhq/` | Pinned version | Inspected repository tree |
|---|---|---|
| `tree-sitter-dart` | `v0.1.0` | [Pinned tree](https://github.com/gortexhq/tree-sitter-dart/tree/v0.1.0) |
| `tree-sitter-dockerfile` | `v0.1.0` | [Pinned tree](https://github.com/gortexhq/tree-sitter-dockerfile/tree/v0.1.0) |
| `tree-sitter-markdown` | `v0.1.0` | [Pinned tree](https://github.com/gortexhq/tree-sitter-markdown/tree/v0.1.0) |
| `tree-sitter-protobuf` | `v0.1.0` | [Pinned tree](https://github.com/gortexhq/tree-sitter-protobuf/tree/v0.1.0) |
| `tree-sitter-sql` | `v0.1.0` | [Pinned tree](https://github.com/gortexhq/tree-sitter-sql/tree/v0.1.0) |
| `tree-sitter-swift` | `v0.1.1-0.20260424235305-8dde3a3327dd` | [Pinned tree](https://github.com/gortexhq/tree-sitter-swift/tree/8dde3a3327dd) |

Each inspected tree contains `README.md`, `bindings/`, `go.mod`, and `src/`. Their README files and inspected binding headers did not establish a license grant; GitHub also reported no detected repository license. The parent gortex license does not establish the licensing of separately fetched modules. This finding is a missing-evidence result, not a claim that the original grammars have no license.

Task 9.1 remains open. Before importing the fork, establish the applicable grants and notices for the exact module contents, or prepare a separately reviewed proposal for licensed replacements. Approval of this proposal did not waive the license gate. No upstream build, graph integration, six-target build, or runtime graph check has passed during this preflight. Independent prerequisite-ready tasks can continue while this is resolved.
