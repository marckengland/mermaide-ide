# Git-index registry implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task by task. The user authorized inline implementation and full checks. Do not commit, push, create a PR, change dependencies, or deploy without the required explicit authorization.

**Goal:** Implement task 20.4's independently scanned, countersigned static package registry, signed revocations and DNS publisher verification.

**Architecture:** Reuse the existing `.mpkg` parser and DSSE/Ed25519 signatures. Keep publisher authorization, untrusted submissions and release output separate. A standalone bundled registry tool supports credential-free PR scans and protected releases; consumers verify signed metadata and package bytes before admitting a version.

**Tech stack:** Existing Node 24, Zod, esbuild, package signatures and agent-config/OSV scanners. No new dependencies.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R26 and R45.3, R45.6, R45.10, R45.14–R45.16; `design.md` Publishing and trust; `registry/PACKAGES.md`.

## Global constraints

- Keep requirement and task IDs stable. Preserve the existing dirty checkout and work inline, as previously authorized.
- Use `https://mermaide.marckengland.com/registry/v1/` as the proposed public feed base. The user selected the subdomain. DNS and GitHub ownership need observed launch evidence.
- The user selected `marckengland/mermaide-registry` after the linked GitHub account listed no organizations. This replaces the spec's earlier illustrative `mermaide/registry` target. Do not claim a live launch without publication.
- Never execute submitted package code, lifecycle scripts, shell, templates, Git hooks or dependency installs. The signing key is absent from untrusted PR jobs.
- Trust namespace keys only from protected maintainer inputs. Self-proposed publisher profiles and archive-embedded keys cannot grant namespace ownership or a verified badge.
- Fail incomplete scans closed. Static findings are not proof that arbitrary code is benign; retain explicit limits and maintainer review.
- Publish only immutable content-addressed archives with both signatures. Sign index and revocations with distinct payload types, registry identity, monotonic sequence and expiration. Retain revoked identities and reasons across releases.
- Never fabricate install counts; static metadata represents unmeasured counts as unknown. Marketplace UI and installed-package lifecycle remain task 20.5.
- Public releases cannot recall downloaded copies. Test restoring a prior static snapshot without rolling back revocations; do not remove a valid revocation to undo a deploy.

## Review focus

1. A proposed namespace/profile/workflow change cannot authorize its own package or obtain a signing secret.
2. A clean report for one archive cannot authorize different bytes; tampering, duplicate versions and changed keys fail before output.
3. Expired, replayed, wrong-registry or role-substituted metadata cannot hide revocations or restore a revoked version.
4. DNS proof is bound to the exact namespace, registry and key, expires, and fails closed on lookup errors; a claimed domain alone earns no badge.
5. CLI paths, symlinks, oversized inputs and partially failed publication cannot overwrite source state, expose secrets or replace an existing release.

## Task 1: Trusted feed and verification

**Files:** create `core/packages/cli/src/registry/schema.ts`, `feed.ts`, and `core/packages/cli/test/registry/feed.test.ts`.

**Interfaces:** Consume existing `inspectPackage`, `verifyPackage`, `signEnvelope`, `verifyEnvelope`. Produce strict registry settings, publisher authorization, index/revocation schemas, signed snapshot construction and consumer verification.

- [ ] Write tests for successful independent signatures, package metadata, unknown counts and disabled revoked versions.
- [ ] Observe failures before implementation. Implement bounded strict schemas, exact registry/key/content binding, independent keys, expiration and minimum-sequence checks.
- [ ] Cover changed archives, wrong namespace/key/registry, duplicate identities, missing/expired revocations, rollback and retained revocations.
- [ ] Run `npm run test:core -- core/packages/cli/test/registry/feed.test.ts`; expect all tests passing.

## Task 2: Scan and DNS gate

**Files:** create `core/packages/cli/src/registry/scan.ts`, `publishers.ts`, and tests under `core/packages/cli/test/registry/`.

**Interfaces:** Consume Task 1 settings/authorizations and existing configuration scanner/OSV checker. Produce a content-bound complete scan report and bounded DNS verification evidence for the release.

- [ ] Write failing tests for malicious instructions, secrets, suspicious execution, undeclared hosts, uninspectable contents, incomplete/failed malware queries and untrusted namespace keys.
- [ ] Implement rule inspection without evaluating package contents. Validate exact external dependency versions before OSV queries; retain only safe finding metadata.
- [ ] Write DNS tests with real record parsing and a lookup-only test port: exact namespace/key proof succeeds, missing/mismatched/expired/error cases remain unverified.
- [ ] Run `npm run test:core -- core/packages/cli/test/registry`; expect all tests passing.

## Task 3: Standalone maintainer tool and registry repository kit

**Files:** create `core/packages/cli/src/registry/{command,files,submissions}.ts`, the standalone network entry `registry/service/entry.ts`, `scripts/build-registry.mjs`, `registry/git-index/` templates and CLI/build/integration tests; add the root `registry:build` script.

**Interfaces:** Consume scan/feed functions. Produce `registry-tool.mjs` and schema/notices assets, a repository kit, strict proposal admission, protected release/site staging, and signed revocations. The kit's CI runs trusted tools against submission data, never PR-owned executable files.

- [ ] Write failing real-filesystem/CLI tests for admission, bounded reads, metadata binding, namespace authorization, immutable outputs and complete snapshot restore.
- [ ] Implement maintainer commands to scan, release and verify a static snapshot. Keep release key input outside the source tree; never log key values or scanned source.
- [ ] Build the standalone tool with the existing bundler and notice collector. Test it outside the checkout using disposable signing keys and packages.
- [ ] Prepare a separate registry repository layout, CODEOWNERS, report form and credential-free PR/protected release workflow templates. Keep this repository's automatic-workflow policy unchanged.
- [ ] Run the registry suite and script tests; expect a valid static site, rejection of unsafe proposals and no package execution.

## Task 4: Integration, operations and full verification

**Files:** update `registry/{README,PACKAGES}.md`, `docs/packages.md`, add `docs/registry.md`, and update design/task status without changing IDs.

- [ ] Document namespace registration, DNS TXT proof, signing-key custody, report/revocation process, deployment checks, unknown install statistics and static-scan limits.
- [ ] Prepare a concrete launch proposal and tested static recovery procedure. Record the existing DNS/hosting/repository state read-only. Request only remaining external decisions/approval after the kit is reviewable.
- [ ] Run registry tests, `npm run typecheck`, strict spec validation and one fresh final security review. Address important findings with failing-then-passing regressions.
- [ ] Run `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide`; expect all configured checks passing, zero OS-keychain loads and no paid model calls.
- [ ] Launch only with confirmed ownership and explicit publication authority. Keep task 20.4 open if required production repository/CI/domain/key evidence is unavailable; record local completion and the exact remaining launch steps truthfully.

This static design makes real install/download statistics and immediate revocation delivery harder; task 20.5 consumes update checks, while the later service phase owns measured statistics. Scans can reject recognized risks but cannot establish arbitrary program correctness.
