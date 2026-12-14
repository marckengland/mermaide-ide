# Mermaide package format implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline. One fresh final reviewer follows implementation. No project Git publication.

**Goal:** Implement task 20.1 / R45.2, R45.3 and R45.10: the published manifest, bounded signed `.mpkg` format, local packing and reviewed git-index publication.

**Architecture:** Extend the existing package schema. A CLI-owned `packages/` module captures explicitly allowed source files without running package code, builds deterministic USTAR+Zstandard archives, and signs exact content metadata through DSSE v1 / Ed25519. A separate marketplace statement binds the publisher envelope, content and passed scan. Publishing proposes a version in a GitHub registry PR; it never lists, countersigns or installs that proposal.

**Tech stack:** Existing Node 24.21, crypto, zlib, Zod, published Ajv schema validator, Egress and keychain. No new dependencies.

**Spec:** `.kiro/specs/mermaide-ide/{requirements,design,decisions,tasks}.md`, task 20.1. Registry automation remains 20.4, plugin execution 20.2, APIs 20.3 and Marketplace UI 20.5.

## Global constraints

- Preserve all earlier dirty working-tree files using the private phase baseline. Keep IDs stable; no commits, pushes, PRs, merges, dependencies, real credentials or paid calls during implementation/verification.
- Continue inline without routine plan questions under the user's standing direction. Tests first; preserve every existing assertion. Routine fixture corrections and additive lists are authorized.
- Extend `schemas/v1/package.schema.json`; all eleven package kinds remain supported. Missing manifestVersion remains v1, but capabilities must be explicitly declared. Add an explicit `files` allowlist for packing; never recursively package a workspace by default.
- Publisher and marketplace Ed25519 keys are independent trust inputs. An embedded publisher public key proves integrity only, not ownership. Neither an unsigned archive nor a publisher-only archive is installable/listable. A marketplace statement requires a passed scan bound to exactly those contents. Do not manufacture a registry key or a passing scan in production.
- USTAR supports regular files only. Refuse links, special files, collisions, traversal, private-key/secret paths, malformed metadata and unsupported headers. Bound compressed bytes at32MiB, decoded bytes at64MiB, files at1000 and each source file at8MiB; include canonical manifest and license content. Normalize uid/gid/mtime and safe executable bits.
- `pack` never starts Core or executes package code. Read an explicitly supplied private Ed25519 key outside the payload; never serialize it. Output creation must preserve existing files.
- `publish` without confirmation/dry-run writes no remote state and resolves no token. A confirmed publication uses only GitHub's fixed API via Egress, refuses redirects, validates the registry publisher namespace/key, and proposes a new branch/PR in the operator's fork. New publisher keys are proposals requiring registry approval. No release listing is implied.
- Claim a private durable publication receipt before the first remote write; uncertain writes are not retried automatically. Never force-update an existing branch. Fake peers and disposable keys prove the flow; no live publication is authorized.

## Review focus

1. Untrusted tar headers, compressed bombs, duplicate/case-colliding paths and hidden members cannot change verified contents or write outside a destination.
2. Namespace/key substitution, role confusion, self-counter-signing and altered scan evidence cannot turn publisher integrity into marketplace trust.
3. Concurrent source/parent swaps, output collisions and source changes between manifest reads cannot capture unintended files, overwrite unrelated work or leak a signing key.
4. Lost GitHub responses, concurrent publish attempts and changed archive bytes cannot repeat an uncertain PR/commit, force-update a branch or publish unreviewed contents.
5. Malicious API responses, redirects and errors cannot send credentials to another origin, expose secrets, claim listing success or start any model/process from package contents.

## Task 1: Manifest and signed archive

**Files:** extend `schemas/v1/package.schema.json`; create `cli/src/packages/{manifest,glob,source,tar,signatures,format}.ts`; tests `cli/test/packages/{manifest,glob,source,format}.test.ts` plus additive schema cases.

**Interfaces:** `validateManifest(unknown): PackageManifest`; `collectPackage(root): Promise<PackageFile[]>`; `packPackage(files,privateKey): Buffer`; `inspectPackage(bytes): InspectedPackage`; `countersignPackage(bytes,{key,registry,scan}): Buffer`; `verifyPackage(bytes,{publisher,marketplace}): InspectedPackage`. Exact file bytes, sizes, executable bits and sorted paths are signed. Inspection returns publisher integrity with explicit unregistered trust; verification needs external keys and both roles.

- [x] Write and observe RED manifest cases for every kind, explicit capabilities, path/entry/contribution validity and semver versions.
- [x] Extend the existing schema and runtime semantic checks; keep existing valid fixtures and schema version semantics.
- [x] Write RED source tests for explicit allowlists, license inclusion, ignored secrets, symlinks, bounded reads, changing manifests and no package-code execution. Implement bounded capture in an isolated child with pinned working-directory identity and relative no-follow reads; package scripts are data only.
- [x] Write RED archive/signature cases for deterministic round-trip, independent signature verification, tampering, bad trust keys, missing countersignature, bad scan binding, duplicate/unsafe headers, malformed/trailing data and size bounds. Implement the minimal versioned format with native crypto/zlib. Compare exported tar bytes using the system archive tool in a disposable fixture.
- [x] Run focused package/schema tests and typecheck. Record observed results; no Git commit.

## Task 2: CLI packing and reviewed publication

**Files:** new `cli/src/packages/{args,command,output,publish,receipts}.ts`; modify `cli/src/{args,main,serve}.ts`; focused `cli/test/packages/{command,publish,receipts}.test.ts`.

**Interfaces:** CLI `pack <dir> --out <file> --key-file <private-pem> [--json]`; `publish <file> --registry <owner/repo> [--dry-run] [--confirm <sha256>] [--token-ref <keychain-reference>] [--json]`. `preparePublication(bytes,registry)` returns an exact archive digest, destination, capability review and proposed paths. `publishPackage(plan,{fetch,token,store})` verifies the same bytes and namespace, then opens a PR through fixed GitHub API paths. Receipts retain IDs/digests/status, not package bytes or credentials.

- [x] Write RED parsing/local CLI cases: pack succeeds in a subprocess, existing outputs survive, invalid/private inputs fail without contents, and publish preview makes zero requests/keychain calls.
- [x] Add CLI wiring and safe key/file reads. A mismatched/missing confirmation cannot publish.
- [x] Write RED publication tests with real Egress and local mocked GitHub responses: existing namespace key, proposed new namespace, fork ownership, exact immutable artifacts, no branch overwrite, redirects, malformed/oversized replies and confidential errors.
- [x] Implement the fork/branch/PR proposal protocol with bounded responses and explicit token references. Add durable claim-before-write receipts and restart/concurrent/unknown-outcome tests. Protect private receipt paths from Core tools.
- [x] Run package, CLI parsing, architecture-boundary and type checks. No live credentials or Git publication.

## Task 3: Documentation, packaged proof and final gates

**Files:** new `docs/packages.md`, registry submission contract documentation and `build/scripts/packages-smoke.mjs`; update design, schema docs, README, terminal guide, status, task evidence and `verify-build.mjs` below its shebang.

- [x] Add a packaged CLI proof that captures a disposable package, signs with a disposable external key, prepares the exact registry proposal, executes no package scripts and makes zero provider requests. Publication stays mocked.
- [x] Document archive/DSSE bytes, trust inputs, namespace review, receipt recovery, command usage and the task20.4 listing gate. Keep existing IDs and clearly distinguish a submitted proposal from an approved release.
- [x] Request one fresh final review of this phase's baseline diff. Root fixes Important/Critical findings through observed RED→GREEN tests in one pass; no second reviewer.
- [x] Freeze implementation/fixtures. Run `MERMAIDE_CHECK_WORKERS=1 npm run check` and `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide`. Then strict specs/local links, ID/dependency/HEAD preservation checks and honest task closeout.

The bounded regular-file format makes unusual paths, larger distributions and legacy tar extensions harder to add later. Publication proposals can be tested locally before registry deployment; live namespace governance, registry CI and actual public listing still require task20.4 and authorized publication.

## Final review disposition

One fresh independent review found four Important issues: resetting source root identity between captures, output-parent substitution, ignored trailing compressed bytes and allocation before rechecking opened source bounds. Each has an observed RED→GREEN regression. Root treated file/ancestor conflicts as Important because a portable package must form a materializable file tree; writer/parser regressions now reject them. Root also addressed receipt ancestry synchronization before claiming durable admission. The process-kill proof and synchronization-order test do not establish hardware power-loss behavior.

Registry governance, scanning/countersigning automation, revocation and listing remain task20.4. Installation/plugin execution remain later tasks. Live GitHub authorization and publication were not exercised. The final macOS/IDE gate passes; other platforms stay unverified. No second reviewer is planned.

A late author input-boundary probe after the first full pass found exponential native brace-glob expansion. The manifest rejection regression was observed RED, then native expansion was removed from package metadata/capture. V1 now uses a self-contained simple matcher with a total work budget and separate array entries for alternatives. Targeted118tests/11files and schema12tests pass; source/fixtures are refrozen and both required gates rerun. The earlier full pass remains historical evidence for its earlier source only.

## Observed final verification (2026-11-09)

- Final `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide`: PASS in 22m 01s, 4,040 Core tests/713 files, 15 existing skips, 163 script tests, all standard gates, four-theme webviews, desktop/server builds and packaged verification. Zero OS-keychain loads. Package-specific checks make zero provider requests.
- Standalone `npm run check`: PASS in 15m 53s before the last test-only Snapshot fixture correction. The final full run repeats every standard check on the final files. Focused package/args/Egress suite: 118 tests/11 files; schema: 12 tests; typecheck: PASS.
- Routine terminal readiness and Git-maintenance fixture corrections preserve every assertion and timeout. The initial Snapshot stamp failure was reproduced before any Snapshot operation; 100 independent metadata probes and all 52 affected Snapshot/terminal tests then passed. Both compiled and shipped CLI wildcard probes pass without package execution.
- Earlier failed/interrupted attempts are retained as local execution evidence, rather than counted as passes. GitHub 504s affected unchanged Electron typings/checksum downloads. A temporary loopback mirror served only checksum-verified pinned inputs: all 75 official manifest entries match the committed manifest, normal downloader and pinned checksum enforcement remain active, and the configured Electron bootstrap passes. The mirror is stopped after verification; no product setting, dependency or checksum was changed.
- Optional `check:linux`, `check:windows`, `smoke:providers` and `test:os-keychain` were not run: verification targets macOS with local fakes and memory credentials. Live publication, hardware keys, power-cut recovery and manual assistive technology remain unverified. Registry automation/listing stays task 20.4; no project Git publication or paid model calls.

Strict spec validation passes with 509 criteria, 179 tasks, full criterion coverage and no findings. All 195 local Markdown file targets exist. All 2,123 baseline files/modes, 37 dependency inputs, requirement bytes, task titles/IDs/order and HEAD/main are preserved; only task 20.1 gains a completion check. All 28 frozen implementation/fixture hashes match the final full gate. No source or fixture changes follow that gate.
