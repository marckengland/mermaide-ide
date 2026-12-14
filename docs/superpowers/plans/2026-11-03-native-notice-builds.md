# Native builds for complete notices (task 8.3)

## Approval proposal

Build the native payloads from recorded source inputs instead of trying to reconstruct missing producer inventories. Add the official Rust 1.95.0 toolchain as an isolated build prerequisite. Its release manifest is dated 2026-04-16 and identifies commit `59807616e1fa2540724bfbac14d7976d7e4a3860`, the compiler commit embedded in the existing keyring binary. Do not change any npm package version or JS wrapper.

This changes native build dependencies and staged binary bytes. It requires dependency approval before implementation. It adds build time and makes native upgrades require a lockfile, notice, and provenance refresh.

Approved by the user on 2026-11-03. Implemented and verified on macOS ARM64; Linux and Windows remain unverified.

## Source inputs

- Keyring 1.3.0: `Brooooooklyn/keyring-node@e46be75c3ba8d5fde6b88a17c6153b87ffe4b946`, identified by the npm SLSA provenance. Build logs for job 73748142660 return HTTP 410; the source has no Cargo.lock. Generate and record a reviewed lock before building with `--locked`.
- Ripgrep 15.0.0: `BurntSushi/ripgrep@3a612f88b805e14aef45bfa43e25a54abc6297fc`, existing Cargo.lock, the static PCRE2 feature, and original PCRE2/Unicode/WHATWG notices. Record a Cargo-resolved graph for the actual target.
- better-sqlite3 13.0.3, node-pty 1.1.0, and watcher 2.6.0: integrity-verified installed source archives, existing Node 24 headers and node-gyp tooling, and exact installed header dependencies. Preserve the SQLite public-domain declaration, all node-pty MIT terms, its embedded tmux notice, and the exact Node addon API header license.

## Implementation

- [x] Add additive regressions for input pinning, locked builds, native component/text coverage, binary binding, and staging refusal when source-build evidence is absent or stale. Preserve existing tests.
- [x] Build the native payloads into isolated generated output directories. Preserve installed npm packages. Install Rust only into the build cache, with its official manifest and checksums recorded. Record source archive hashes, compiler/header versions, dependency lock and graph hashes, and binary hashes.
- [x] Collect full original license and NOTICE texts for the resolved Rust crates, Rust standard library, copied native source, and header dependencies. Link every approved native review to the resulting binary hash and complete component records. Do not approve a review from wrapper metadata alone.
- [x] Stage these outputs beside the unchanged loaders, run native interface checks without accessing the OS keychain, run the full existing checks, verify successful archive creation, and update task 8.3 only after those checks pass.

## Constraints

R1.9 and R1.15 remain the authority. Keep all task and requirement IDs stable. No commits, pushes, merges, publication, npm version changes, test corrections without approval, or OS-keychain access. Linux and Windows require their own target builds and remain unverified until executed. Builds consume recorded local inputs; acquisition and review are explicit preparation steps.

## Review focus

Check locked resolution and target features, Rust standard-library and nested crate notices, native header versions, compiler-generated and statically embedded code, source/archive/binary hash binding, source-build cache invalidation, unchanged loader interfaces, startup and process behavior, architecture checks, incomplete review rejection, and packaging from the actual staged files. The native records support notice coverage; task 8.7 still owns the release SBOM and provenance publication.
