# Extension APIs (task 20.3)

Implement requirements R45.4, R45.7, R45.17, and R45.18 using the accepted two-layer design. Keep task and requirement IDs stable.

## Contracts and dependencies

Create standalone ESM packages `@mermaide/extension-api` and `@mermaide/plugin-api` at version `1.0.0`. Build declarations and JavaScript with the existing TypeScript toolchain. The IDE contract identifies its compatible major as `extensionApi: "1"`. Public types must not depend on private `@mermaide/protocol` packages.

Proposed dependency changes require user approval before manifest or lockfile edits: add those two first-party workspace packages and exact `1.0.0` links where consumed; reuse the installed `@ai-sdk/provider` `4.0.18` for plugin SDK type declarations. No new third-party versions, browser downloads, paid services, or Git publication are included. Local package tarballs are verification artifacts. Uploading them to npm requires separate approval after artifact review.

## Implementation

1. Add public IDE and plugin contracts, runtime definition validation, version negotiation, and a release/deprecation compatibility policy. Prove standalone consumers compile against packed SDKs.
2. Export the IDE API from the built-in extension. Connect references, slash commands, board sources, views, session events, and read-only sessions/specs/usage to existing host paths. Registrations return disposables and reject collisions.
3. Extend the isolated plugin worker and runtime for tools, AI SDK providers, hooks, connectors, context sources, and usage exporters. Preserve capability admission, process isolation, cancellation, redaction, model accounting, configuration review, and exclusions.
4. Add sample extensions/plugins and a compatibility suite to the configured release checks. Exercise real host dispatch and package consumers rather than only definition helpers.
5. Update public author documentation and design references. Run focused tests, obtain one independent final review, fix findings, then run `npm run check` and `npm run check:full -- --ide` on macOS.

## Boundaries

Use the existing checkout and preserve unrelated changes. Do not commit, push, open a PR, merge, or upload packages. Registry scanning/revocation belongs to 20.4 and Marketplace installation UI to 20.5. Linux and Windows execution remain unverified unless their optional platform checks run.

Versioning public contracts makes later incompatible API changes harder: they require a new major and an observed deprecation warning in an earlier minor release. Compatibility fixtures and release history verify that obligation.
