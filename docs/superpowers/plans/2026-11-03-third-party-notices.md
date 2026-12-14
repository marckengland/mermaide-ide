# Third-party notices (task 8.3)

## Goal

Generate complete notices for Mermaide's bundled packages and binaries. Refuse builds and archives with missing or stale notices. Preserve R1.9, R1.15, and all existing task IDs.

## Architecture

Extend the existing offline license collector. Use actual esbuild and Vite inputs, exact package identities, and reviewed SHA-256-pinned upstream texts when published packages omit them. Keep upstream Code-OSS and Electron notices. Bind generated notices to their component files so packaging can reject stale artifacts.

This approach makes dependency updates require a review of omitted license texts. It does not replace the release SBOM and provenance work in task 8.7.

## Tech stack and spec

Node 24, existing esbuild and Vite, and node:test. The accepted design is in `.kiro/specs/mermaide-ide/design.md`, Licensing and project structure, and its R1.9/R1.15 verification row. Task 8.3 defines the completion condition.

## Global constraints

Preserve the existing checkout and uncommitted work. Add no dependencies. Do not commit, push, merge, or publish. Ask before correcting any existing test. Generate notices without network access; source review happens before the build.

## Implementation

- [x] 1. Add regression tests for complete package coverage, full Apache terms, pinned fallbacks, and missing or changed notice inputs. Extend the collector while retaining its existing text API.
- [x] 2. Resolve missing upstream texts. Generate Core, extension, and webview notices from actual build inputs, retaining ported-code notices and WASM licenses. Verify the affected tests and builds.
- [x] 3. Stage Node's full license and target-specific native package notices. Aggregate them with upstream IDE notices. Gate archive creation and CI on complete, current notice artifacts. Verify synthetic package failures and the real staged app.
- [x] 4. Run one fresh review, address material findings, run strict spec lint, `npm run check`, and `npm run check:full -- --ide`. Update contributor instructions and task 8.3 with observed evidence and platform limits.

## Review focus

Check nested and scoped package identities, query and virtual Vite inputs, source-map contents, missing metadata or empty texts, exact fallback version and hash, parent symlinks, duplicate package copies, Apache NOTICE preservation, Node archive layouts on all targets, native package selection, repeated aggregation, upstream notice preservation, stale bundles, and packaging without notice files. Do not infer license coverage from package metadata alone.

## Remaining completion blocker

The initial source-bundle phase implemented staging and the archive guard, but left step 3 open because producer inventories were unavailable. The user then approved an isolated Rust 1.95.0 toolchain and locked native source builds. The [native build plan](2026-11-03-native-notice-builds.md) records that follow-up. Wrapper metadata alone still cannot approve a native binary. The follow-up binds rebuilt outputs to source inputs, complete original notices, and binary hashes; the full macOS ARM64 checks and unsigned archive verification passed, completing task 8.3. Linux and Windows remain in the platform backlog.
