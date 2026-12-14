# Build the Mermaide IDE

The build combines a pinned Code-OSS commit, Mermaide patches and the bundled extension/Core. Its scripts are a Node port of VSCodium's MIT build scripts; attribution is in [VSCodium.LICENSE](licenses/VSCodium.LICENSE).

Start with [source setup](../README.md#develop-from-source) and the [verification rules](../CONTRIBUTING.md#local-verification). See [architecture](../docs/architecture.md) for the runtime and [all documentation](../docs/README.md) for feature guides.

## Build locally

macOS is the current verified IDE build target. Before installing dependencies, select Node 24 using the version in [.nvmrc](../.nvmrc).

| Prerequisite | Used for |
|---|---|
| Node 24 and npm | Repository scripts, Core and Code-OSS build |
| Git | Fetching the exact upstream commit and applying patches |
| Python 3 and Xcode command-line tools | Native addon compilation on macOS |
| Network access for preparation | Pinned source, toolchain and dependency downloads |
| Disk space for sources and output | Code-OSS checkout, caches, native inputs and compiled app |

Run from the repository root:

```sh
npm ci
npm run native:prepare
npm run build:native
npm run build:ide
npm run verify:ide
npm run package:ide
```

Native preparation downloads pinned sources, headers and an isolated Rust toolchain. It does not replace your system Rust installation. See [native inputs](../docs/third-party-notices.md#prepare-and-build-native-inputs) for locks, hashes and platform prerequisites.

The work directory defaults to `~/.cache/mermaide-build`; override it with `MERMAIDE_BUILD_ROOT`. Build time and disk use depend on the host and existing caches. After a successful first build, `node build/scripts/build.mjs --skip-fetch --skip-install` reuses prepared upstream inputs. Do not use those flags to hide a changed pin or lockfile.

```mermaid
flowchart TD
    Pin[Read upstream pin] --> Fetch[Fetch exact commit]
    Fetch --> Patch[Apply patches and branding]
    Patch --> Install[Install locked dependencies]
    Install --> Compile[Compile Code-OSS]
    Compile --> Stage[Stage extension, Core, native payloads and notices]
    Stage --> Verify[Launch and run packaged checks]
    Verify --> Archive[Create unsigned archive and checksum]
```

`npm run check:full` runs the standard and webview checks, then builds and verifies the IDE when relevant inputs changed against `origin/main`. `--ide` forces those steps. The normal main pre-push hook uses this full gate. The archive above is unsigned; signing and notarization remain task 8.1.

## Build inputs and scripts

| File | Responsibility |
|---|---|
| [upstream.json](upstream.json) | Exact Code-OSS tag/commit and runtime versions |
| [product.json](product.json) | Mermaide product values; a `null` removes an upstream key |
| [patches/](patches/) | Ordered patches with attribution and VSCodium placeholder substitution |
| [get-upstream.mjs](scripts/get-upstream.mjs) | Fetch the pin and check its tag identity |
| [apply-patches.mjs](scripts/apply-patches.mjs) | Reset the build checkout and apply patches; `--check` checks applicability and restores it |
| [prepare.mjs](scripts/prepare.mjs) | Brand the app, write metadata and include the built-in extension |
| [scrub-telemetry.mjs](scripts/scrub-telemetry.mjs) | Disable upstream Microsoft telemetry destinations |
| [build.mjs](scripts/build.mjs) | Coordinate preparation, dependency installation and compilation |
| [verify-build.mjs](scripts/verify-build.mjs) | Launch the app, check network boundaries and exercise packaged features |
| [package.mjs](scripts/package.mjs) | Produce an unsigned archive and SHA-256 with notice/payload gates |
| [update-upstream.mjs](scripts/update-upstream.mjs) | Propose a policy-compliant upstream pin; `--write` updates the pin |
| [verify-recommendations.mjs](scripts/verify-recommendations.mjs) | Check recommended extensions and verified Open VSX namespaces |

## Patch groups

| Prefix | Current scope |
|---|---|
| `00-brand` | Product and binary identity |
| `00-cloud` | Copilot/edit-session removal, tunnel recommendations and reviewed dependency patches |
| `00-gallery` | Gallery endpoints and settings |
| `00-telemetry` | Upstream telemetry defaults |
| `20-builtin` | Built-in localization |
| `20-layout` | Focus layout and notification behavior |
| `21-builtin` | Remote server integration |
| `22-builtin` | Marketplace editor integration |

The [patch directory](patches/) is the complete inventory. The built-in Mermaide extension is copied by `prepare.mjs`, rather than a separate patch group.

After a Code-OSS update, run `node build/scripts/apply-patches.mjs --check`. Repair failed patches in the disposable build checkout, regenerate them with `git diff`, and keep each attribution header and standard `NN-group-name.patch` filename. Then run the configured checks, including packaged verification. The [maintainer checklist](../docs/maintainer-checklist.md) covers updates and releases.

Linux and Windows IDE builds remain in the [Platform backlog](../.kiro/specs/mermaide-ide/tasks.md#platform-backlog-linux-windows-ci). A workflow file that can target a platform is not evidence that its build passed.
