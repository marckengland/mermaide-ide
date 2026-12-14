# First-run onboarding implementation

The accepted R1.4 design uses a five-step setup flow. Keep the existing provider,
role, connector, workspace trust, and R26 review policies. Native VS Code quick
picks and preview documents fit the existing IDE and support keyboard access.

1. Detect installed VS Code, Cursor, and Kiro profiles using known OS paths.
   Preview an import of safe editor preferences, keybindings, and extension IDs.
   Keep existing preferences and shortcuts, reject executable settings and secrets,
   and check the preview again before writing. Install only selected extension IDs
   from verified Open VSX namespaces and report unavailable entries.
2. Offer provider setup through the authenticated Core with password inputs and
   explicit model-list validation. Keep keys out of extension storage and logs.
3. Pick an existing Core role preset, including local-only network policy.
4. Present each detected connector's supported modes without changing defaults
   until the user chooses and confirms a mode.
5. Keep native workspace trust separate from exact-content R26 config review.
   Offer the existing review panel and let its current approvals decide execution.

Verification uses temporary profiles, a fake Core, and native-control adapters.
Cover first launch, rerun, cancellation, import conflicts, secret filtering,
verified namespace checks, provider validation, role selection, and trust review.
The parent runs the combined full repository checks after integration.

This approach makes importing arbitrary extension settings harder: each new safe
setting needs an explicit admission rule instead of inheriting executable config.
Real editor profiles, OS keychains, provider APIs, and extension installation are
excluded from automated verification.

## Reviewed extension installation boundary

The native public `workbench.extensions.installExtension` handler does not forward
`donotIncludePackAndDependencies`. Its CLI supports a separate flag, but onboarding
does not introduce a second process or profile-selection path. Automatic import
therefore rejects dependency-bearing extensions and extension packs.

Automatic import also requires a universal target and a download map containing
only the universal artifact. Any platform-specific or malformed entry in
`allTargetPlatformVersions` requires manual review. This conservative check prevents
the native gallery from choosing a platform package whose manifest was not checked
by the default registry metadata request. Every field and shape was inspected in
Open VSX commit `39abcf8af7c612d062ed563c9431de9fd1cef3d5`:

- [ExtensionJson](https://github.com/eclipse-openvsx/openvsx/blob/39abcf8af7c612d062ed563c9431de9fd1cef3d5/server/src/main/java/org/eclipse/openvsx/json/ExtensionJson.java)
- [VersionTargetPlatformsJson](https://github.com/eclipse-openvsx/openvsx/blob/39abcf8af7c612d062ed563c9431de9fd1cef3d5/server/src/main/java/org/eclipse/openvsx/json/VersionTargetPlatformsJson.java)
- [TargetPlatformActiveJson](https://github.com/eclipse-openvsx/openvsx/blob/39abcf8af7c612d062ed563c9431de9fd1cef3d5/server/src/main/java/org/eclipse/openvsx/json/TargetPlatformActiveJson.java)

This makes automatic migration of native or platform-specific extensions harder.
Those entries remain visible with a manual-review reason and can be managed in the
Extensions view separately.

## Registry metadata stays inside Core egress

Onboarding sends metadata operations to the authenticated host-only
`getOpenVsxMetadata` route. The route accepts a namespace and an optional extension
name, not a URL. Browser and webview origins are refused, and no webview receives a
route grant. `readOpenVsxMetadata` in `@mermaide/egress` fixes the destination to
`https://open-vsx.org/api/`, uses the existing Core dispatcher and proxy, and records
traffic with the `registry` purpose. Core local-only mode refuses these operations
even when the host is in the allowed-host list. Responses are bounded to 1 MiB and
10 seconds. Redirects are refused. The extension admission helper has no default
network implementation and uses only the reader supplied by the extension host.

Verified on macOS (local), 2026-11-03: final full check passed in 7m 00s, including real native first-run import/connector/preset/finish/reopen smoke checks. Core registry metadata is host-only and audited. Independent review fixes cover live-policy races and unchecked dependency/pack expansion; platform variants are refused conservatively. See task 8.6 for unverified paths and platform limits.
