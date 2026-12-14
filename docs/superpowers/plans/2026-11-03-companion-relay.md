# Companion relay and app implementation plan

> **For agentic workers:** Execute inline with `superpowers:executing-plans`. The user authorized continuous work and routine fixture corrections. Dependency installation still requires approval. Preserve the existing dirty checkout, take a phase snapshot, and do not commit, publish, or use paid providers.

**Goal:** Implement task 18.1: pair a phone with one workspace, show its sessions and attention, answer through existing Core gates, receive generic push notices, and attach to the same session from desktop or phone.

**Architecture:** An optional self-hosted relay forwards bounded opaque frames between an outbound Core connection and a React Native app. HTTPS long polling reuses audited Core HTTP egress and avoids another socket implementation. Device keys stay at the endpoints. The relay keeps only bounded, expiring delivery state in memory.

**Tech stack:** Existing Node 24, Fastify, Zod, and TypeScript. Desktop and CLI retain React 19.2.8; mobile uses the approved Expo 58 bundle and React 19.3.0 described in the [security update](2026-11-04-companion-security-update.md). No hosted account, provider key, or paid service is needed for automated checks.

**Spec:** R27.1–3, task 18.1, and the Companion row in `.kiro/specs/mermaide-ide/design.md`. R14 permission gates, R19 egress, R24 privacy, R46 dependency policy, and R52 import trust boundaries also apply.

## Proposed dependencies

The original proposal below was approved, then its seven mobile pins were superseded by the approved [2026-11-04 security update](2026-11-04-companion-security-update.md). Use that update for current mobile versions, scoped overrides, and exact age exceptions. The encryption and QR pins below remain current.

These original versions were checked against public npm release metadata on 2026-11-03. All have MIT licenses and stable releases older than 30 days. Their release lines and majors must also pass the repository policy before use. Expo 57.0.26's bundled module manifest specifies the proposed React Native and Expo module versions. React Native accepts the project's existing React 19.2.8 pin.

| Package | Exact version | Purpose |
|---|---|---|
| expo | 57.0.26 | Local React Native build and module integration |
| react-native | 0.86.3 | Phone UI and native runtime |
| expo-camera | 57.0.6 | Scan the desktop pairing QR |
| expo-notifications | 57.0.21 | Device notification registration and handling |
| expo-secure-store | 57.0.4 | Phone pairing key storage |
| expo-crypto | 57.0.3 | Native cryptographic random bytes |
| @noble/ciphers | 2.4.0 | Shared authenticated frame encryption |
| @noble/hashes | 2.4.0 | Shared HKDF and handshake authentication |
| qrcode | 1.5.4 | Desktop pairing QR rendering |
| @types/qrcode | 1.5.6 | QR renderer TypeScript declarations |

The proposal includes their locked transitive dependencies, workspace wiring, and reuse of existing React, protocol, Fastify, and Zod pins. Do not silently substitute a newer dependency if any proposed version fails policy. Prepare a specific correction instead.

Primary references: [Expo 57 modules](https://docs.expo.dev/versions/v57.0.0/), [React Native versions](https://reactnative.dev/versions), [HKDF, RFC 5869](https://www.rfc-editor.org/rfc/rfc5869), and the selected libraries' published package metadata. The protocol uses established authenticated encryption and QR secret bootstrapping; it does not implement a cipher.

## Global constraints and decisions

- Pairing is off by default. The desktop user chooses and reviews a relay URL, then explicitly accepts the scanned device. A QR contains a short-lived, single-use random pairing secret and an opaque route identifier. Treat its contents as credentials: no logs, telemetry, browser URL query, or tracked fixtures.
- Use the OS keychain on desktop and SecureStore on phone. Tests use memory adapters. Imported archives must not restore pairing trust, active connections, or push registrations.
- Derive separate send and receive keys for each freshly authenticated connection using HKDF and fresh nonces from both endpoints. Authenticate the transcript and direction. Use the library's XChaCha20-Poly1305 implementation, fresh 24-byte nonces, authenticated routing/version metadata, and connection-bound sequence checks. Reject replay, altered frames, wrong devices, old connections, and unknown versions before parsing actions.
- This initial protocol has no forward secrecy after a pairing secret is compromised. Document that limit and require revocation and fresh pairing after suspected compromise. Do not claim TLS or authenticated encryption hides traffic metadata from the relay.
- Relay memory is bounded by route count, frame size, queued bytes, and expiry. It stores no session content or pairing keys on disk and has no content-reading administration API. HTTPS is required except explicit loopback development fixtures.
- The remote client has a narrow allowlist: list/read sessions, attach, submit a user reply, stop, and resolve current attention. No generic Core HTTP proxy, filesystem path operations, terminal, configuration writes, or provider-key transfer.
- Recheck attention identity and session/workspace ownership at answer time. Approval uses the same Core API, permission, checkpoint, budget, and stale-card checks as desktop. Losing a connection never implies approval.
- Handoff attaches to the existing session ID; it does not clone sessions or start another Core. Desktop stays authoritative. Use request IDs to prevent duplicate submissions after reconnect.
- Push payloads contain only a generic attention/failure notice and an opaque device identifier. Session titles, paths, prompts, answers, and permission details are fetched through encryption after opening the app. Delivery credentials come from user configuration; never create accounts or send real pushes in automated verification.
- Retain current desktop behavior when the relay is disabled or unavailable. Report offline and expired pairing states clearly. Polling or notification handling must not start model calls.

HTTPS long polling makes delivery less immediate than a persistent socket and needs bounded reconnect backoff. It preserves the existing audited egress boundary. Adding group devices, forward secrecy, or background synchronization later requires a versioned protocol change.

## Review focus

- A malicious relay reorders, duplicates, delays, changes, or replays packets across reconnects. Verify no unauthorized action or plaintext disclosure.
- A pairing expires or is revoked while an answer is queued. Reject it before resolving attention or submitting a turn.
- Two workspaces expose the same-looking session or attention IDs. Bind every operation to the paired workspace and current session ownership.
- An import, restart, or restored phone state contains old connection counters. Fresh authenticated connections must not reuse traffic keys or accept old frames.
- Push delivery fails, a phone is locked, or an OS denies permissions. Keep content generic, preserve desktop attention, and report the delivery limit without fabricating success.

## Task 1: Authenticated frame and pairing primitives

Files: new `core/packages/companion/` shared schemas/crypto/client state, protocol exports as needed, package/workspace wiring, and focused tests. Add mobile dependencies only after approval.

Interfaces:

- `PairingOffer`: version, relay origin, route ID, expiration, and a one-time secret, serialized only for the QR or explicit local pairing display.
- `CompanionChannel`: authenticate a fresh connection, seal typed frames, open authenticated frames, and invalidate on revocation. Keys and secret-bearing offers must not enter public events or error objects.
- `CompanionRequest`: strict discriminated union of the allowed read, attach, reply, stop, and attention actions; bounded strings and request IDs.

- [x] Verify approved package versions, major/line ages, licenses, compatibility, and repository dependency checks. Lock exact inputs and regenerate notices/inventory through repository commands.
- [x] Write failing tests for valid desktop/phone interoperability, wrong keys, direction reflection, nonce/transcript alteration, replay, reconnect replay, expiry, malformed and oversized envelopes, and error redaction.
- [x] Observe RED, implement the shared channel with library primitives and injected secure randomness, then observe GREEN. Independently test both endpoints' wire fixtures.
- [x] Run the focused package tests, typecheck, and standard check before closing this task boundary.

## Task 2: Self-hostable opaque relay

Files: new `relay/` service and tests, local launch/build wiring, and a deployment guide. Reuse the approved Fastify pin.

Interfaces:

- `createRelay(options)` returns a closable Fastify server. Routes open a delivery channel, send opaque frames, and poll bounded deliveries. Random routing credentials are independent of endpoint encryption keys.
- Push transport is an injected `sendWakeup(device, kind)` port. Production adapters use explicit user-supplied APNs or FCM configuration; tests use local fakes.

- [x] Add real HTTP tests for two endpoints, unknown routes, rate/size/queue limits, poll cancellation, expiry, duplicate delivery, restart losing only ephemeral state, and logs containing neither frames nor credentials.
- [x] Observe RED, implement bounded in-memory delivery and generic wakeups, and observe GREEN. A malicious-relay fixture must be able to inspect all stored bytes and still find no session plaintext.
- [x] Verify self-hosted local launch and shutdown. Document TLS termination, bounds, push setup, and metadata visibility.
- [x] Run relay, shared-channel, and standard checks.

## Task 3: Core attachment and desktop pairing

Files: CLI serve lifecycle/args, existing egress and keychain adapters, session/attention routes or extracted shared operations, extension pairing commands/UI, archive runtime-trust omissions, and focused integration tests.

Interfaces:

- `CompanionService`: disabled/enabled state, create/revoke pairing, confirm device, dispatch allowlisted requests, and stop connections.
- Core owns workspace binding and request deduplication. Extension commands create, display, confirm, and revoke pairings without giving the webview a generic HTTP grant.
- `Handoff`: attached workspace/session IDs and replay cursor; no second session or ownership process.

- [x] Add real-Core tests for outbound-only connection, policy denial before network, explicit pairing confirmation, current attention approval/denial/reply, stale and cross-workspace rejection, duplicate reply IDs, reconnect, revoke, and same-session handoff.
- [x] Add archive/import tests proving machine-local pairing trust and active transport state are excluded. Existing data categories and recovery behavior stay unchanged.
- [x] Observe RED, implement through existing authenticated operations and runtime gates, and observe GREEN with a fake provider. Assert read/attach/poll produce zero provider calls.
- [x] Run focused Core/extension/archive tests and the standard check.

## Task 4: React Native companion

Files: new `apps/companion/` entry, native adapters, pairing/session/attention screens, app configuration, typecheck/build scripts, and local tests.

Interfaces:

- Mobile adapters provide secure randomness, SecureStore, camera scanning, generic push registration, and the shared channel transport.
- The app shows pairing/offline/revoked states, session history, current attention, reply/stop controls, and the same attached session ID. Action results are current Core responses, not optimistic fabricated approvals.

- [x] Add failing tests for QR expiry/malformed origins, secure key persistence and removal, reconnect, stale cards, pending-action locking, explicit approve/deny/reply, failure notifications, and same-session attachment.
- [x] Observe RED, implement using the approved native modules and existing project language/copy conventions, then observe GREEN. Do not replace the required React Native deliverable with a browser-only mock.
- [x] Build and run locally on an available simulator/device. Record unavailable runtimes, credentials, and real push delivery honestly; do not install additional SDKs or accept legal agreements without authority.
- [x] Verify keyboard/screen-reader labels and notification privacy in the available runtime. Automated UI checks do not establish manual assistive-technology coverage.

## Task 5: End-to-end acceptance and documentation

- [x] Run an isolated desktop ↔ relay ↔ mobile-client scenario with fake provider and push adapters: pair, read, wait for attention, approve/deny/reply, reconnect, revoke, and attach to the same session from both clients. Inject tampering and replay; assert zero unauthorized executions.
- [x] Add packaged desktop pairing/revocation checks and production theme/CSP/accessibility coverage for new desktop UI. Protect the developer's real data, keychain, phone registrations, and provider budget.
- [x] Complete one fresh final review against the phase snapshot. Fix material findings with observed RED-to-GREEN regressions and a green suite. Record all rulings and platform/manual gaps.
- [x] Update accepted design details, the companion guide, status, and task 18.1 without changing requirement/task IDs or duplicating owners.
- [x] Run `npm run check`, `npm run check:full -- --ide`, `npm run eval:spec -- --strict`, and `git diff --check`. Mark completion only to the scope actually verified. No commit, push, release, paid call, or real push send is part of this plan.
