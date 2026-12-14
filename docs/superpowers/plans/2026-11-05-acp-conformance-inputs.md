# Isolated ACP conformance inputs

Task 12.2 needs compatibility checks against four vendor agents. The deterministic suite already uses authored peers. This proposal adds isolated vendor executables for protocol handshakes only.

## Proposed inputs

| Agent | Exact input | Source and integrity |
|---|---|---|
| Claude ACP | `@agentclientprotocol/claude-agent-acp@0.100.0` | npm, Apache-2.0, published November 2, 2026; `sha512-X+f2M5RiehzSzWRJjDSf0Sbzoc8JK66l85YnYW5TAdHJX53CLQV00v2M72bfCKJ4IZ11qt+WQ/Yg9NVKcuDAhQ==` |
| Codex ACP | `@agentclientprotocol/codex-acp@2.5.0` | npm, Apache-2.0, published October 29, 2026; `sha512-7e/4OhJwpvSTqsjiokoVYRV7O1XGem1CAsQgO1opmGYbRD5LvmydwDlJrldzQYO5TcPWueGzQ2Jdvyvp6l3qDw==` |
| OpenCode ACP | `opencode` v2.2.5, macOS arm64 ZIP | [GitHub release](https://github.com/anomalyco/opencode/releases/tag/v2.2.5), MIT, published October 30, 2026; SHA-256 `25ba9908979fa7d764792c82589b4b5768ab1511154e0317d98aa77d216ce767` |
| Kiro ACP | Kiro CLI 2.37.1, macOS universal archive | Existing curated download URL and SHA-256 `c2b2bb628673cea6f05174528735ac1f82478dd936a27f0826f0cd7029699c8e` in `registry/external-agents.json`; separate unmodified proprietary tool |

These inputs match the current curated index. The three dated releases above are younger than the normal dependency age floor. Approval would cover those exact isolated compatibility-test inputs and their locked vendor graphs, subject to license and vulnerability inspection. It would not relax the policy for project dependencies or permit bundling them in Mermaide.

The Apache-2.0 Claude adapter includes Anthropic's separately licensed SDK and native executable. Their original README and license references are recorded by hash in `evals/acp/vendor-licenses.json`. Those components remain separate, unmodified vendor tools. Preparing or probing them does not accept service terms, authenticate an account or authorize model use.

## Execution boundary

- Install under a temporary conformance directory with independent npm lockfiles. Do not change the project lockfile or installed project dependency graph.
- Disable npm lifecycle scripts, record resolved package identities and inspect their licenses and audit results before execution.
- Run each agent with a disposable home, no inherited provider credentials, no access to the real credential stores and no network authority.
- Exercise ACP initialization and session setup. Accept `auth_required` as an observed protocol result. Send no model prompt and no `authenticate` request to a real vendor.
- Do not accept legal terms, sign in, read an existing account credential, or make a paid model call. Raw vendor output does not enter tracked reports.
- Preserve only version, hash, method outcome, capability names and sanitized failure classifications. Stop on an unreviewed license or material audit finding.
- Remove the isolated tools to undo the setup. Mermaide contains none of their executable payloads.

Nightly execution needs a separate workflow-policy decision. This proposal does not authorize automatic Actions, Git publication, a real login or provider spending.
