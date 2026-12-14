# Third-party notice artifacts

Task 8.3 covers R1.9 and R1.15. Notices follow the code shipped in each component, including native payloads built from pinned sources. The archive gate rejects missing texts, stale payloads, and incomplete native reviews.

## Generated files

| Location | Contents |
|---|---|
| `core/dist/ThirdPartyNotices.txt` | Full license and NOTICE texts for Core source inputs, WASM packages, and attributed ports |
| `extensions/mermaide/dist/ThirdPartyNotices.txt` | Full texts for the extension and every emitted webview chunk |
| `ThirdPartyNotices.json` beside each component's text | Component identities, declared licenses, document hashes, payload hashes, and native reviews |
| Packaged `core/Node.LICENSE` and `core/Node.SOURCE.json` | Official Node distribution's complete license, archive checksum, executable hash, and license hash |
| Packaged `core/NativeBuild.SOURCE.json` | Source and toolchain pins, input hashes, target-resolved Cargo graphs, and native compilation records |
| Packaged app root `ThirdPartyNotices.txt` | Preserved Code-OSS notices, Electron's original HTML notices, and Mermaide component texts |
| Packaged app root `ThirdPartyNotices.CodeOSS.txt` | Unchanged upstream Code-OSS notice file |

Core uses esbuild inputs, including source-map inputs and copied WASM packages. Extension coverage combines esbuild inputs with the modules in every emitted Vite chunk. Development dependencies enter the notices only when their code enters a bundle.

The collector retains original copyright and NOTICE texts. Full Apache-2.0 terms accompany upstream licenses that contain only the short declaration. Identical entries appear once. Native source and wrapper entries can contribute complementary documents for the same identity; conflicting licenses or document bytes fail generation.

The extension excludes source maps through `.vscodeignore`. Its inventory permits that exclusion and still checks every runtime payload. Core retains its source maps.

## Prepare and build native inputs

After `npm ci`, prepare the native inputs once on the target host:

```sh
npm run native:prepare
npm run build:native
```

Preparation downloads checksum-pinned source archives, Node headers, Node addon API headers, and the official Rust 1.95.0 toolchain. On Windows it also pins the matching Node release's `node.lib` for the target architecture and installs it beside the headers for offline linking. Rust installs only under `build/output/toolchains`; it does not replace the user's toolchain. Cargo fetches the checked-in locks. macOS also needs Xcode command-line tools. Linux needs a C/C++ compiler and Python; Windows needs Visual Studio C++ build tools, Python, and a shell capable of running the official Rust component installers.

`npm run build:core` verifies these inputs and builds native payloads when their recorded inputs change. Compilation and notice generation consume local inputs with Cargo's frozen/offline settings. Run preparation again when a pin changes or verification detects changed prepared sources. Use `npm run build:native -- --rebuild` to force compilation. Installed npm versions and JS loaders remain unchanged.

The macOS keyring addon retains its release symbols to avoid the pinned Rust toolchain's [Mach-O stripping defect](https://github.com/rust-lang/rust/issues/157750). This increases the addon size without changing its dependencies. Native compilation and Core staging each test that the exact addon loads and exports `AsyncEntry`. The probe runs in a child without credential environment variables; it never constructs a keychain entry or calls a credential API. This catches loader failures while the regular tests continue using an in-memory keychain.

The native dependency inventory is recorded in `build/native/sources.json`, `build/native/locks/`, `build/native/license-overrides.json`, and `build/native/embedded-licenses.json`. `docs/dependencies.md` remains the generated direct npm inventory. Native dependency changes require review of the locks, source checksums, target graph, original license texts, and resulting binaries. These inputs make upgrades require more maintenance and add compilation time to a fresh build.

## Native notice coverage

The source build covers keyring, ripgrep, better-sqlite3, node-pty, and watcher. On macOS ARM64 these produce six payloads, including node-pty's spawn helper. Every payload is bound to its SHA-256 and component identities before staging beside the unchanged loader.

Rust notices include the target's normal and build dependency closure, nested original licenses, Unicode and WHATWG texts, and Rust's complete standard-library copyright inventory. Exact-version fallback texts for omitted NAPI crate licenses also require the crate's recorded upstream commit. C/C++ notices include original source headers, SQLite's complete public-domain declaration, node-pty's MIT terms and embedded tmux ISC notice, Node's full distribution license, and the exact Node addon API header versions.

Ripgrep's `pcre2-sys` 0.2.10 source embeds PCRE2 **10.46** and SLJIT. Its stale Rust version constants report 10.45 in `rg --version`; the notice identity follows the C header actually compiled. The original PCRE2 terms and embedded BSD notices are retained separately from the Rust wrapper's MIT license.

`core/licenses/sources.json` holds exact-version fallbacks for source bundles. Native overrides and toolchain pins reference reviewed local texts under `core/licenses/native/`. Builds reject changed text hashes rather than downloading replacement licenses.

## Patched Code-OSS dependencies

The approved `00-cloud-security-dependencies.patch` updates only Code-OSS's desktop and remote manifests/locks: `shell-quote` 1.11.0, `ip-address` 10.7.4, and `undici` 7.30.1, all MIT licensed. The Code-OSS/Electron source pins and Mermaide's root/Core/mobile dependency graphs stay separate. See the [approved security scope](superpowers/plans/2026-11-04-codeoss-security-patches.md).

After installation, the build checks shell-comment quoting, the full IPv6 link-local boundary, and preservation of an HTTPS Agent's custom certificate rejection against the actual desktop and remote packages. It appends their original installed license texts to Code-OSS's upstream notice without replacing that original text. The normal IDE notice assembly retains the augmented upstream copy.

Packaged verification uses Electron's ASAR-aware Node runtime to repeat those behavioral checks against the shipped archive and match its package identities and original license texts to the combined notice. These npm patches do not update Node's built-in Undici or resolve every upstream advisory. Remaining Code-OSS security work stays open under the release gates.

## Verification and release

`npm run check` generates both source notice artifacts and runs the script regressions. The manual CI and Build IDE workflows prepare native inputs before building. `npm run check:full -- --ide` also stages the native outputs and exercises the packaged app. All normal checks keep OS keychain access disabled.

`npm run package:ide` verifies actual shipped files and combined notices before creating an archive. Missing, added, or changed payloads require a rebuild. Wrapper SPDX metadata alone cannot authorize a native binary. Unknown native payloads and mismatched binary hashes remain release blockers.

The macOS ARM64 full check and unsigned archive verification passed on 2026-11-03: 219 staged Core entries and six reviewed native payloads. Native interface checks covered SQLite, PTY/helper, watcher, and PCRE2; keyring registration was inspected without loading the addon.

Each platform and architecture requires its own source build and verification. Linux and Windows remain unverified under backlog tasks 27.10 and 27.2. OS credential operations require the separate opt-in keychain suite. Task 8.7 owns release SBOMs and published provenance. Task 8.1 owns signing: signing changes binary bytes, so signed releases must retain unsigned source-build evidence and refresh and verify final payload hashes before archiving.
