# Task 19.5: messaging surfaces

Implement R44.6 inline against the accepted daemon design. Preserve the existing dirty checkout and stable IDs. Do not publish Git changes, add dependencies, use real credentials, or send messages to real accounts.

## Contract and approach

Slack Socket Mode, Discord Gateway and Telegram long polling are the providers' established outbound bot interfaces. Use the existing Egress dispatcher and Core HTTP client. Slack also requires an app-level token. Configuration is explicit, private and workspace-scoped; credentials remain in the existing keychain. Only allowlisted human users in private conversations can create supervised sessions or answer cards. Messaging owns only sessions it creates. Core remains authoritative for permissions, budgets, trust, review, cancellation and receipts.

Outbound messages disclose selected session results and bounded complete attention previews to the configured provider. Refuse truncated or unsupported approvals and direct the user to the IDE. Recheck current configuration, ownership and card contents before every answer. Claim inbound event IDs before effects; never replay uncertain work automatically. Persist IDs and delivery progress, not prompts or transcripts. An uncertain outbound delivery may repeat a result; it cannot repeat a Core action.

## Steps

### 1. Private setup and transport

- [x] Write failing tests for private configuration, deny-by-default allowlists, credential references and revocation; implement the CLI setup/status/disable boundary.
- [x] Write failing tests for audited, proxy-aware WebSockets cut by local-only mode; add the smallest Egress extension using its existing undici dependency.
- [x] Implement provider codecs and outbound connections after failing tests for real wire payloads, bot/group rejection, acknowledgements, size limits, heartbeat/reconnect and cancellation.

### 2. Core-owned work and daemon integration

- [x] Write failing tests for new supervised sessions, idempotent inbound admission, owner-only followups/Stop, stale and cross-user buttons, unsupported previews, result/receipt delivery and restart reconciliation.
- [x] Implement a bounded private state store and Core client runtime, then integrate it into ordinary daemon startup and shutdown. Diagnostics and invocation-owned CI never start surfaces.
- [x] Exercise all three adapters through isolated local peers and a real Core with a scripted local provider. Prove allowlist denial, normal policy/attention gates, completion, restart and zero unsolicited model calls.

### 3. Evidence and completion

- [x] Document setup/scopes, private-chat commands, third-party disclosure, limits and revocation; update design references and contributor indexes.
- [x] One fresh final reviewer on the most capable available model; root fixes Important/Critical findings with RED-to-GREEN regressions, without another review cycle.
- [x] Freeze source and tests. Run the configured standard and full macOS checks, including the packaged IDE build. Keep every assertion and timeout; use the supported single-worker setting on this busy host.
- [x] Mark only task 19.5 complete after observed passes. Check strict specs, links, stable IDs, dependencies, HEAD and unrelated changes against the private phase baseline.

## Review focus and tradeoffs

Check identity changes while a request is in flight, stale buttons after restart, group-message metadata, ambiguous Core submissions after crashes, provider retry/rate-limit behavior, and secrets in errors/audit/state. Tests must exercise these failure classes. Outbound-only private conversations make shared-channel collaboration and attachment workflows harder later. Live provider accounts and non-macOS service behavior remain unverified unless separately exercised. Rollback disables the surface and closes owned connections; it retains Core history and never undoes user-approved tool effects. No database migration is planned.

## Verification result

Complete on macOS (local), Node 24.21.0. The standard check passed in 15m 07s. The final full `--ide` gate passed in 22m 02s with 3,883 Core tests across 688 files, 15 existing skips, 163 script tests, all webview checks, desktop/remote-server builds and packaged verification. It reruns every standard step after the Slack fallback correction. The three packaged messaging assertions pass; all three isolated provider protocols use a real Core and exactly six local fake model calls. OS-keychain loads and refusals are zero.

The single independent review found three Important issues, all fixed with failing-then-passing regressions: Discord close-code recovery, bounded current-turn results and polling failure isolation. Root regressions also fix expired-button refresh, WebSocket watch cleanup and admission audit, and Slack's documented screen-reader fallback behavior. The last native-only fixture correction normalizes Monaco spaces before its first consuming check, preserving every expected value and timeout; Core source/tests remained frozen. Earlier interrupted attempts are not verified and are recorded in task 19.5.

No dependency or Git publication changes were made. Live accounts, real keychain integration, sustained provider workloads, manual assistive technology, Linux and Windows remain unverified. Optional platform, paid-provider and OS-keychain commands were not run for this macOS/local-peer/memory scope. Existing upstream build advisories remain. The local execution workspace is retained because these changes are uncommitted; the private notes are not a public build dependency.
