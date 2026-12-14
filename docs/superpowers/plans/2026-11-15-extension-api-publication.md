# Publish the Extension API packages

Task 20.3 published these Apache-2.0 packages publicly on npm:

| Package | Version | SHA-256 of the reviewed tarball |
|---|---|---|
| `@mermaide/extension-api` | `1.0.0` | `8606aadef21f3260857839a2f49925487ca0bc939314bc38cd17cc975e41b7c6` |
| `@mermaide/plugin-api` | `1.0.0` | `b25641ce451dc5feaf4973bb142c9d2cbb7dcde866f25f218a0a7cdcc0fb426b` |

Each archive contains `LICENSE`, `README.md`, `dist/index.js`, `dist/index.d.ts`, and `package.json`. Neither package depends on private Mermaide workspace packages. The plugin SDK's public provider types use the existing exact `@ai-sdk/provider` 4.0.18 dependency.

Upload requires an npm account authorized for the `@mermaide` scope and explicit user approval. The SDK dependency-wiring approval excluded registry uploads. Sign in using npm's terminal/browser flow rather than putting credentials in repository files or chat.

Before upload, require a passing `npm run check:full -- --ide`, compare the tarball hashes above, and verify that the planned versions can be published by the authenticated account. Publish the reviewed archives with public access to `https://registry.npmjs.org`. Verify the uploaded version and integrity afterward.

This proposal does not authorize Git commits, tags, pushes, pull requests, app distribution, or registry-index publication. Do not change package versions or replace the reviewed archives as part of upload. If access or a version conflict blocks publication, retain the artifacts and report the blocker.

## Recovery boundary

A public release cannot recall downloaded copies. A Git revert does not undo npm publication. The pre-release safeguard is `npm publish <reviewed archive> --dry-run --ignore-scripts --access public`, the passing gate, and exact SHA-256 comparison. Both reviewed archives passed that dry run without an upload.

If an upload or integrity check fails, stop before any remaining upload and preserve its result. Query the existing version before retrying so an uncertain response cannot cause a different release. Never force a replacement, change `latest` on an unexpected existing package, or unpublish automatically.

If a verified release later needs withdrawal, obtain explicit approval to deprecate only the affected `@mermaide/extension-api@1.0.0` or `@mermaide/plugin-api@1.0.0` version. A corrected version requires a new reviewed release and approval. Deprecation warns consumers but does not erase the archive or restore the absence of a public version. That external effect has no lossless round trip; it is not described as reversible.

## Verified release (2026-11-15)

The user approved both uploads. Both versions are public: [@mermaide/extension-api 1.0.0](https://www.npmjs.com/package/@mermaide/extension-api/v/1.0.0) and [@mermaide/plugin-api 1.0.0](https://www.npmjs.com/package/@mermaide/plugin-api/v/1.0.0). The registry processed each new package before exposing its public version. Final verification read each version without credentials, checked its package name, version and SHA-512 integrity, downloaded its registry tarball, and matched the SHA-256 values above. No archive was replaced or version changed.

The source fingerprint still matches the successful `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide` run: all standard checks, four-theme webviews, desktop/remote builds and packaged verification passed in 27m 07s. That run passed 4,112 Core tests across 724 files (15 existing skips) and 165 script tests, with zero OS-keychain loads. Only documentation status changed after that gate. Linux, Windows, live-provider and OS-keychain checks remain unverified as recorded in task 20.3. No project Git publication, deprecation or unpublish action was performed.
