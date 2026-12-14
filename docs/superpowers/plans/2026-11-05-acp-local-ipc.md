# Explicit local IPC for external agents

OpenCode 2.2.5 starts a private HTTP backend before serving ACP. Its [standalone launcher](https://github.com/anomalyco/opencode/blob/v2.2.5/packages/cli/src/services/standalone.ts) always requests an ephemeral local port. Mermaide's current sandbox correctly refuses that listener, so the isolated handshake fails before initialization. Claude, Codex and Kiro handshakes pass with networking denied.

## Proposed behavior

- Add a per-agent **Allow Local Agent Servers…** control. The setting is off by default, stored separately from registry metadata and available only through explicit host configuration.
- The confirmation states that the agent may create loopback listeners and connect to other local services. Reviewed internet API hosts remain a separate permission. Changing the setting stops active leases and changes their admission identity.
- On macOS, the enforceable scope is this machine, including its non-loopback addresses. A listener bound to a non-loopback interface can be reached from the LAN. The opt-in confirmation must disclose that scope. Keep existing filesystem, credential-store, Core-data and external-internet restrictions.
- Refuse the opt-in on platforms without a verified implementation. Preserve the default behavior on every platform.
- Test default refusal, an opted-in child server, access to an owned endpoint through this machine's non-loopback address, and an immediate sandbox denial for a reserved non-local test address. Keep snapshots, callbacks and process cleanup unchanged.

The tradeoff is access to other services on this machine and the ability to publish listeners reachable from its network. macOS cannot constrain arbitrary ephemeral listeners to loopback or one child process. This limitation is documented in [Bazel's sandbox implementation](https://bazel.googlesource.com/bazel/%2B/696734cfd3d338d04a885fa65b996ece43fe365c%5E!/). Mermaide must disclose the wider scope rather than silently enabling it for OpenCode.

## Isolated conformance request

Allow this capability only for the disposable OpenCode profile in the approved four-vendor handshake run. The profile still denies reads of the real home, uses no inherited credentials and sends no `authenticate` request or model prompt. Other vendor probes retain denied networking. The report must label OpenCode's network scope as `local-machine`, rather than `denied` or `loopback-only`. The original loopback-only approval does not cover this broader capability; obtain explicit approval before enabling it.

This proposal does not authorize a real account login, model spending, unrestricted networking, Git publication, or enabling local IPC for any existing user agent.

## Approval and local evidence

On November 5, 2026, the user approved the disclosed machine-service and potentially LAN-reachable listener scope. The option is implemented, off by default and enabled only in the disposable OpenCode conformance profile for this check. Both macOS sandbox cases passed, including default refusal, the owned local endpoint, external-address denial and credential denial. All four vendor setup probes then passed without login or model prompts. Linux and Windows remain unverified.
