# Marketplace view implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan inline, with one fresh review after integration. Preserve existing working-tree changes.

**Goal:** Complete task 20.5: one searchable Marketplace for signed Mermaide packages and Open VSX editor extensions, with reviewed installation, updates, disable/remove, reporting and enforced revocations.

**Architecture:** Core owns registry verification, persisted accepted sequences, immutable package bytes, installation state and one-use approval plans. The IDE merges these results with its native extension inventory and delegates editor-extension operations to a narrow native command. Managed package contributions reuse existing configuration, prompt, plugin and theme owners; the webview never chooses paths, arbitrary commands or download origins.

**Tech stack:** Existing TypeScript, Node 24, Zod, React, VS Code webview toolkit, Core Egress, DSSE/Ed25519 and native extension services. No model calls.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R45.1, R45.6, R45.13–16 and `.kiro/specs/mermaide-ide/design.md` Marketplace/publishing sections. Keep task and requirement IDs stable.

## Global constraints

- Use the independently pinned marketplace key and the existing signed index/revocation/archive formats. Publisher keys embedded in an archive do not establish trust.
- Install only independently verified, passed-scan versions. Preserve accepted minimum sequences and known revocations across restart; expired, incomplete or conflicting metadata cannot grant authority.
- Show exact capabilities before installation and added capabilities for updates. Confirmation binds exact bytes, operation and prior installed state; plans expire and work once.
- Keep all Core HTTP requests in audited Egress, including local-only checks, redirect refusal and bounded responses. No arbitrary proxy or webview network access.
- Preserve workspace trust, configuration review, user-authored files, native extension checks and runtime capability enforcement. Revocation must remove runtime authority before reporting success.
- Use existing UI controls and theme tokens. Cover loading, empty, partial/error, disabled, stale/restarted and keyboard states in all four supported themes.
- Dependencies require separate approval. Do not open a PR or merge. Commit/push verified changes only after reviewing the unpublished prerequisite closure.

## Dependency proposal

Use `semver` **7.8.5** as an exact CLI runtime dependency for real engine-range and update ordering checks, plus dev-only `@types/semver` **7.8.0**. The workspace already contains semver 7.8.5 transitively. npm metadata inspected on 2026-11-16 records ISC licensing and release 2026-06-19 for semver, MIT licensing and release 2026-08-02 for its types. These satisfy the existing age policy; no exception or unrelated upgrade is proposed. Run the repository dependency, inventory and license checks after approval. Until approved, do not change dependency manifests or the lockfile.

## Approach and tradeoffs

The VS Code extension manager is prior art for editor-extension lifecycle operations; reuse it rather than mutating its directories or inventing command arguments. The signed-registry client follows the existing DSSE verifier and persistent anti-rollback model. A separate unverified web catalog or webview-owned installer would duplicate authority and permit stale approval races, so neither is used.

This approach makes offline installation depend on a non-expired verified snapshot. Adding another registry later also needs its own explicitly configured trust root and namespace policy.

## Review focus

1. A newer valid index with missing prior revocations or replaced immutable versions must be rejected; restart cannot lower the accepted sequence.
2. A prepared install/update followed by revocation, changed installed state or expired metadata must have zero activation effects.
3. A changed managed file, interrupted install or failed disable must never retain an apparently enabled executable/configuration contribution.
4. Package and editor identities must remain distinct; a similarly named VSIX cannot inherit a package's signatures, scan or capability approval.
5. Native extension results and asynchronous webview replies must reflect actual selected versions and current workspace; stale replies cannot operate on another selection.

---

### Task 1: Persist verified registry and installation state

**Files:** Create `core/packages/cli/src/marketplace/{store,registry,service}.ts`, `core/packages/protocol/src/marketplace.ts`, and focused tests under `core/packages/cli/test/marketplace/`.

**Interfaces:** A `MarketplaceService` consumes fixed registry settings, an Egress fetch port, a private workspace-specific directory, a clock, the running version and a runtime adapter. It produces `list`, `refresh`, `prepare`, `apply`, `report` and `close`. `MarketplaceReview` exposes the exact operation, archive digest, manifest/capabilities, added capabilities, expiry and applicable state; it never contains credentials or writable paths.

- [x] Write independent, signed-fixture tests for restart/sequence rollback, mismatched or expired pairs, omitted revocations, tampered archives and namespace/registry confusion. Observe the missing behavior fail.
- [x] Implement bounded private storage and exact verified snapshot admission using `registry/feed.ts`; write accepted trust state before exposing it. Keep immutable archives content addressed.
- [x] Write install/update/enable/disable/remove tests covering one-use/expired/stale approvals, declined escalation, concurrent refresh and revoked installed versions.
- [x] Implement serialized operations and truthful installed/error states. Every successful refresh disables matching revoked versions before returning. Startup checks and periodic refresh reuse the same path.
- [x] Run the focused Marketplace and registry suites; record observed red/green evidence.

### Task 2: Connect managed contributions to existing runtime owners

**Files:** Create `cli/src/marketplace/{activation,contributions}.ts`; modify `cli/src/serve.ts`, existing plugin/runtime and configuration owners only where needed; add focused runtime tests.

**Interfaces:** The runtime adapter consumes verified package bytes and a host-owned installed identity. Its `enable` and `disable` await actual contribution registration/drain. Managed configuration authority is bound to verified package ownership and exact captured bytes; externally supplied configuration cannot manufacture that authority.

- [x] Test declared skill/agent/command/steering/hook/Pearl projections in native formats, and run a representative reviewed skill through the real configuration compiler and Core, including trust and disable/revocation. Existing configuration tests cover collisions.
- [x] Test executable package registration through the isolated plugin host, including provider/connector kinds and unloading an active contribution after revocation.
- [x] Wire prompt contributions into existing prompt-template ownership and themes through the native theme adapter. Keep generated host metadata separate from signed original bytes.
- [x] Test restart restoration, modified files, failed registration and interrupted operations. Failed updates preserve the last valid installation; failed revocations stay visibly blocked and cannot run.
- [x] Run the affected configuration, plugin, prompt and Marketplace tests.

### Task 3: Authenticated APIs, Open VSX search and native editor lifecycle

**Files:** Add `server/src/marketplace.ts`; modify protocol routes/OpenAPI, server composition and extension relay. Add `build/patches/22-builtin-marketplace-editor.patch`, native adapter tests and server boundary tests.

**Interfaces:** Core routes expose the bounded Marketplace DTOs and review/apply operations. A native `mermaide.marketplace.editor` command accepts only typed list/install/update/enable/disable/remove operations and exact extension identities. It uses native extension services and refuses built-in removal and unconfirmed operations.

- [x] Test auth, unavailable service, malformed requests, exact review identity and zero side effects on denied/stale requests.
- [x] Add bounded Open VSX search through Egress, preserve unknown metadata explicitly, and verify namespace/version/platform/dependency metadata before native installation.
- [x] Implement and execute the native adapter against the pinned Code-OSS services. The host enriches gallery rows with native installed versions and enablement; Core package rows remain distinct.
- [x] Reporting prepares a fixed registry issue destination for the selected package. The host asks the user to open/submit it; it never silently posts a report or sends credentials.
- [x] Run focused API, native-host and relay tests; additive API-path expectations retain all old entries.

### Task 4: Accessible merged Marketplace view

**Files:** Create `extensions/mermaide/{src/marketplace/,webview/marketplace/}`; modify extension registration, package contributions, panel/view registration, webview build entries and localization assets. Add browser and four-theme accessibility tests.

**Interfaces:** The view uses only its explicit Core routes and typed Marketplace host messages. It displays one merged searchable list, source/kind filters, installed state, publisher verification, install counts, scan status, license and changelog. Unknown counts and unavailable editor scan data stay explicit.

- [x] Write browser tests for merged results, identity separation, search/filter, empty/error/loading, pagination and stale replies.
- [x] Implement the existing IDE visual style, keyboard selection, accessible status updates and a detail/review pane. Render all catalog text as text, never untrusted HTML.
- [x] Show every requested capability before install and added capabilities for updates; require explicit confirmation and retain disabled state on decline.
- [x] Exercise search/install/update/disable/enable/remove/report and visible revocation reasons through actual host boundaries. Controls reflect completed operations, not optimistic success.
- [x] Run focused webview tests and the four-theme accessibility harness.

### Task 5: Packaged verification, review, documentation and publication

**Files:** Add `build/scripts/marketplace-smoke.mjs`; extend packaged verification below its shebang; update public Marketplace/operator/plugin guides and task/design status without changing IDs.

- [x] Run the real Core against an audited local signed HTTPS registry, and the packaged IDE against a disposable native extension. Prove reviewed package installation, capability escalation refusal/approval, restart persistence and revocation in Core tests; prove native disable/enable/remove and workspace theme registration/withdrawal in the package. Test report destinations and zero model calls. Live gallery mutation remains separate evidence.
- [x] Run one fresh whole-change review. Resolve important findings in one regression-backed fix pass; record any remaining limits explicitly.
- [x] Run `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide`, strict spec validation and relevant whitespace/link checks. Interrupted or skipped checks are not passes.
- [x] Review the task diff and unpublished prerequisite closure. Exclude private metadata, secrets and unrelated changes, preserve their staging, prepare separate DCO commits and verify the inverse Marketplace patch. Publish the coherent branch with the normal pre-push checks; do not open a PR or merge.
- [x] Mark 20.5 complete only after observed evidence. Record unverified real-gallery/provider/platform/assistive-technology paths and the first scheduled refresh separately.

## Review decisions and costs

The fresh review found five important issues: workspace theme ownership, stale Prepare locking, downgrade admission, selected-version metadata and archive reclamation. Each has a failing-then-passing regression. Managed plugin publication admission was also tightened and tested. No minor findings were deferred.

Decisions made during implementation, in order:

1. Continue in the existing feature checkout and preserve a task-start baseline. This keeps the authorized unpublished work available; reviewing and publishing its dependency closure is broader than this feature.
2. Reuse the existing IDE controls and native extension services. Unsupported native operations fail visibly; their failure semantics remain those of the native manager.
3. Keep managed configuration in an owned user-configuration subdirectory. User files remain intact; derived registration bytes must stay bound to the verified package.
4. Allow isolated embedding tests to supply a signing root explicitly. Production CLI configuration retains the product pin; embedding callers are responsible for their chosen root.
5. Allow reviewed enablement of an already installed editor version offline. No new archive is admitted, but new gallery revocations cannot be inspected offline.
6. Split signed-registry and native packaged verification. This avoids production signing secrets and a gallery trust override; real-gallery install/update failures remain unverified.
7. Register generated themes as native workspace resources. This delegates multiple-window ownership to the native manager; packaged registration and withdrawal must verify that boundary.
8. Retain native installation rollback rather than inventing an installer. Partial native installs and policy changes during in-flight downloads require separate real-gallery evidence.
9. Leave Linux/Windows, manual screen readers, paid providers, hostile same-user races, physical power loss and the first scheduled refresh unverified. Defects specific to those paths may remain.
10. Limit the fresh review to this task's delta. Prior unpublished features rely on their earlier reviews and the combined current gate.
11. Keep empty idle Core startup free of catalog requests. Explicit Marketplace browsing fetches first; that first opening can wait for the catalog.
12. Try the configured three-worker mode after targeted proofs. Resource contention caused failures; the next decision supersedes this experiment.
13. Return to one worker after those files passed unchanged individually. Assertions and timeouts stay intact; verification takes longer.
14. Preserve original license and line-ending fixture bytes with narrow Git attributes. New files in the two specified fixture directories also keep their original endings.
15. Publish prerequisite work and Marketplace as separate signed-off commits. Marketplace can be reverted independently; the prerequisite commit remains broad. No PR or merge is authorized.

Task 20.5 adds no database migration. Its rollback is a revert of the Marketplace commit after disabling/removing its managed contributions; retain private data for inspection. Verify the inverse against the prerequisite tree before publication.

## Completion evidence

Verified on 2026-11-16, macOS (local), Node 24.21.0. Final `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide --keep-going` passed every step in 23m 14s: 4,197 Core tests across 744 files (15 existing skips), all 174 script tests, all standard checks, four-theme production-CSP webviews, desktop and matching remote-server builds, and complete packaged verification. OS keychain loads: zero.

Packaged Marketplace checks use actual native inventory and explicit cancel/disable/enable/remove reviews, then verify workspace theme registration/withdrawal and zero model calls. Real-Core signed-registry checks use local audited HTTPS, independent ephemeral signing roots, installation/restart/revocation and memory credentials. The final native regressions cover synchronous service capture, actual imported bindings and semver-safe theme digest identifiers.

`check:linux`, `check:windows`, `smoke:providers` and `test:os-keychain` were not run because this phase targets macOS, local fake providers and memory credentials; other platforms remain unverified (backlog 27.2 and 27.10). Real-gallery install/update failure recovery and in-flight network-policy changes, manual screen readers, hostile same-user filesystem races, physical power-loss durability and the first six-hour client refresh remain unverified. Existing upstream Code-OSS audit advisories remain unchanged; this is not release readiness.

The public branch is `codex/marketplace-view`. Prerequisites and Marketplace are separate signed-off commits; the tested inverse reproduces the prerequisite tree exactly. Unrelated Serena settings stay local. No PR or merge is part of this task.
