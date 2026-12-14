# Prepared upstream request: add a dedicated Mermaide ACP backend

**Status:** Local contribution brief, ready for maintainer discussion. Unpublished; no upstream implementation or acceptance is claimed. This addresses task 19.7 / R22.9 separately from Mermaide's Gateway client (R22.7 / R22.18).

**Proposed issue title:** Support Mermaide as a dedicated ACP backend

## Proposed issue body

Mermaide is an Apache-2.0 IDE and agent Core with a stdio ACP v1 adapter, launched as `mermaide acp`. Could Crew accept a dedicated `mermaide` backend? We would like to agree on the capability and security contract before submitting an implementation. This request is based on Crew 0.13.0, commit `911f409daa2cfe733e6663025904617d3a705705`; it is not a claim that an existing override works.

The proposed operator configuration is:

```toml
[agent]
acp_backend = "mermaide"
```

The launch row would identify `mermaide`, arguments `("acp",)`, ACP protocol version 1, and an optional explicit `MERMAIDE_BIN` executable override. It would use the installed executable without a shell, automatic download, login or provider selection. Mermaide attaches to or starts the workspace's owning Core. ACP stdout must contain protocol frames only. Missing binaries and incompatible protocol handshakes should fail with an actionable message.

The OpenCode override is insufficient: Crew's OpenCode harness verifies its tested major version and reads OpenCode config back. Mermaide should not emulate those checks or inherit unrelated OpenCode capabilities. Please confirm whether a baseline backend or an edition/plugin registration is preferred.

### Integration points and capability decisions

- Register the dedicated selectable backend through the existing registry in `agent_sdk/backends.py`. Preserve deployment policy denials; registration alone must not bypass them.
- Add its launch facts in `agent_sdk/backends_launch.py` and select the existing self-served stdio transport. Use a Mermaide handshake probe instead of `acp/harness/opencode.py` checks.
- Derive UI/config choices from the registry. Preserve the existing baseline setup requirements until maintainers explicitly support independent setup for this backend.
- Advertise only capabilities proved by the handshake and fixtures. Do not infer session sharing, process resume, tool identity, MCP injection, auth-file layout, prompt-cache support or OpenCode configuration semantics from backend identity.
- Preserve Crew's permission callbacks and Mermaide's policy/trust review. Agree on handling a required human answer in unattended jobs; refusal or a pending state must not become implicit permission. Crew-owned job scheduling must not bypass Core budgets or final verification.
- Define environment and working-directory handling explicitly. Do not copy Crew credentials into Mermaide config, invent auth paths or add home remaps without evidence. Do not claim an ACP session ID is interchangeable with Crew's persisted session ID.

### Proposed acceptance checks for the follow-up patch

1. Leaf registry/config tests load `mermaide` without config-import cycles, preserve denied selections and leave all existing backends unchanged.
2. A local fake executable proves exact argv, working directory, environment filtering, no shell, missing-binary errors and ACP v1 negotiation. It rejects an incompatible handshake without falling through to Kiro/OpenCode.
3. A local real Mermaide Core with a scripted provider proves session creation, prompt streaming, permission/question handling, cancellation and clean shutdown. No real credentials or paid model calls are needed.
4. Restart tests preserve the explicit Crew-to-ACP session mapping and reject stale ownership. Unsupported resume or auth operations return unsupported outcomes rather than succeeding silently.
5. A disposable scheduled job proves a human-required permission remains pending/refused and cannot be reported as verified completion. A transport interruption cannot auto-repeat an uncertain prompt submission.
6. Crew's configured lint/type/unit/conformance checks and Mermaide's standard/full macOS checks pass. Vendor login, production billing and other platforms remain separate evidence.

No changes to Crew's existing OpenCode harness, credentials, sandbox policy or installation defaults are proposed. The tradeoff is a separate backend contract that maintainers must keep compatible; it avoids coupling Mermaide to OpenCode internals.

## Pinned source evidence

These upstream files were read as reference material; no Crew source was copied into Mermaide or installed as a dependency.

- [Capability registry](https://github.com/kirodotdev/KiroCrew/blob/911f409daa2cfe733e6663025904617d3a705705/src/kiro_crew/agent_sdk/backends.py): selectable backends and capability boundaries.
- [Self-served launch descriptors](https://github.com/kirodotdev/KiroCrew/blob/911f409daa2cfe733e6663025904617d3a705705/src/kiro_crew/agent_sdk/backends_launch.py): executable, args and override fields.
- [OpenCode harness checks](https://github.com/kirodotdev/KiroCrew/blob/911f409daa2cfe733e6663025904617d3a705705/src/kiro_crew/acp/harness/opencode.py): tested major version and OpenCode configuration validation.
- [Mermaide ACP contract](../../acp.md): existing local adapter and its limits.

Publishing this request requires the repository owner's explicit instruction under AGENTS.md. The Gateway connection does not require an upstream change. Acceptance and an implemented dedicated backend are still external prerequisites for R22.9.
