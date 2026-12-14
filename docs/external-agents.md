# External ACP agents

Mermaide can act as an Agent Client Protocol (ACP) client. An external agent runs as a separate, sandboxed process and uses the existing chat and Changes view. This differs from [ACP agent mode](acp.md), which lets another editor use Mermaide's Core.

## Start a session

1. Run **Mermaide: External ACP Agents** from the command palette.
2. Choose an agent. An uninstalled entry shows its declared distribution before installation. Selecting an installed entry opens a supervised chat session.
3. Send a message in the chat. The model picker identifies the selection as `external/<agent-id>`.
4. Review edits in Changes. Rejecting an edit restores its checkpoint version.

The bundled index lists Claude Agent, Codex, Cursor Agent, Gemini CLI, Kiro CLI, OpenCode and goose. Their presence in the index does not establish vendor conformance or authorize use of a subscription. Before first execution, Core shows a subscription notice for the selected agent source. Acknowledging it does not accept the vendor's legal terms. Authentication, usage reports and spec dispatch use the boundaries below. Mermaide does not make a native provider call to run an external turn or generate its title. External charges remain owned by the vendor account. Mermaide records agent reports without estimating them from its model catalog.

Use **Add ACP Agent by Command…** for an existing executable. Enter its command and a JSON argument array separately, for example `kiro-cli` and `["acp"]`. Mermaide does not parse this field as a shell script. Do not put credentials in the command or arguments. Core provider keys, runtime tokens, proxy credentials and launcher injection variables are not inherited by the process.

## Authentication and subscription notice

Core waits for acknowledgement before launching a source for the first time. Acceptance is bound to its distribution fingerprint and notice version. For a custom command, Core also seals the resolved executable path and contents and an explicit Node, Python or shell entry script. Updating those files or changing PATH resolution requires acknowledgement again. Imported modules and arbitrary configuration files are outside this custom-command identity; managed installations have a separate complete-tree receipt. Core checks that identity again before execution. A changed source cannot inherit acknowledgement from the previous source.

If session creation returns `auth_required`, the agent advertises its own login methods. Core shows a fixed-choice card, with no credential input. Selecting a method sends its advertised ID to ACP `authenticate`. The agent handles its own UI, credentials and account. Authentication results and raw remote errors are not stored in Core history or telemetry. Stopping the turn cancels the pending choice and process.

The client does not advertise terminal authentication or execute a terminal descriptor's arguments or environment. If the agent requires terminal login, use its own client first, then reconnect. Browser, credential-storage and network requirements still obey the sandbox. Mermaide does not widen them automatically for a login flow.

## Reported usage

Chat tool reports and the Usage view label external figures as **reported by the agent**. ACP session cost updates and the pinned SDK's cumulative counters become per-prompt deltas. Continuations do not duplicate previously reported charges. Backwards counters retain their earlier high-water baseline. Reports received before a prompt fails or is cancelled are retained with unavailable fields left unknown. Core stores `source = 'agent-reported'`, session and task attribution, and whitelisted numeric counters and currency. It discards arbitrary protocol metadata.

A missing report stays unknown. Chat shows **cost: not reported by agent** when there is no cost report. Non-USD reports remain labeled with their currency and cumulative scope; Mermaide does not invent a conversion. The Usage panel retains agent USD amounts as provider-reported figures, separate from catalog calculations. External usage has no Mermaide price snapshot. The CSV export retains its source.

## Run a spec task

Choose **Run with External Agent…** from a task's context menu or command palette. Select an installed, healthy agent and a task. Core creates a supervised `spec-task-exec` session with the same approved task context. The native command opens that session so its notice, authentication and review cards are visible.

TaskRunner retains approval hashes, task hooks, verifier commands and retries. Direct edits still require supervised review. Rejected or incomplete review leaves the task unchecked. An agent's completion message cannot replace verification. Saved receipts retain the `external:<id>` executor and the selected external model. Stop cancels the active turn and checks through the existing task-run controls.

## Registry and installation

The authored [bundled index](../registry/external-agents.json) records distribution metadata from the [upstream ACP registry](https://github.com/agentclientprotocol/registry), pinned to commit `3cbe750d9bdb70985c12b165e1f99de4225630fe`. Distribution metadata and agent source code have separate provenance; listing a proprietary agent does not copy its implementation.

The public registry is off by default. Enabling it fetches its index through Core's audited Egress service. A validated cache lasts one day. If refreshing fails, the picker reports the failure and can show the last validated cache. Public entries cannot replace curated or custom IDs. Listing or adding a command starts no agent process.

Managed installations live under `<dataDir>/external-agents/installs/<id>/`. Installation is explicit and bound to the inspected distribution fingerprint:

- npm and Python distributions require exact versions. npm installation requires an existing `npm` and disables lifecycle scripts. Python installation requires an existing `uv` and compatible Python interpreter. It forbids source builds and automatic interpreter downloads. Mermaide does not install these prerequisites.
- Declared binary SHA-256 checksums are verified before extraction. Missing checksums remain visible as unverified; Mermaide does not invent a vendor digest.
- Archive traversal, archive links, devices, duplicate file aliases, encryption and unsupported archive formats are rejected. Tar and gzip tar downloads use private temporary files, with a 512 MiB download and expanded-file limit. Headers are validated before payload files are written. The install tree retains its existing 512 MiB limit. ZIP, raw and bzip2 limits remain unchanged. Entry-count and aggregate-size limits apply before excess ZIP entries are decompressed. Supported formats are raw executables, ZIP, tar, gzip tar and bzip2 tar. Unsupported tar extensions fail closed.
- Activation requires a complete private receipt. A failed install does not activate partial files. Install and settings locks prevent concurrent Core processes from replacing the same installation or losing settings changes. Python environments keep their final path because their launchers contain absolute interpreter paths. Their standard `tools/<name>/bin/python` interpreter links may point outside the install tree. The receipt seals the resolved interpreter path and bytes. Other escaping links are rejected.
- Launch verifies installed file identity. A changed executable or install tree is refused. A refreshed registry cannot silently replace an existing installation. There is no in-place update action in this first client core.

Package installation also uses the OS sandbox and Egress host allowlist. The development checks use fake packages and authored local peers; they do not download or run these vendor agents.

## Network access

Choose **Configure Agent Hosts…** to review an agent's exact API hosts. Applying a change stops active external turns before changing their authority. An empty list means no network access. OpenCode and goose start with no hosts because their endpoints depend on the chosen provider. Public registry metadata cannot grant itself network access.

The bundled Cursor and Kiro service hosts follow their [network configuration](https://prod.cursor.com/docs/enterprise/network-configuration) and [firewall documentation](https://kiro.dev/docs/privacy-and-security/firewalls/). Regional, enterprise and authentication endpoints may require an explicit host selection. Authentication does not grant browser, identity-provider or arbitrary download access automatically. Core's local-only policy still applies to allowed hosts.

OpenCode 2.2.5 starts a private HTTP backend. On macOS, **Allow Local Agent Servers…** supplies a separate, explicit permission for that architecture. It is off by default. The confirmation discloses access to other services on this machine and listeners that may be reachable from the LAN. macOS cannot restrict this capability to loopback alone. Internet hosts and credential restrictions remain separate. Changing this permission stops active leases. Registry metadata cannot enable it. Other platforms refuse the capability until their implementation is verified.

## Permission and review boundaries

Every turn checkpoints the workspace before launching its process. ACP file and terminal callbacks become native Core tool calls, with exclusion checks, permission decisions, hooks, journaling, redaction and sandboxed command execution. Hooks receive the native operation identity and input, such as `write` and its file content. Callback results return only after Core settles the tool journal. Full redacted responses remain separate from shortened chat output and hook feedback. Reads participate in the existing edit proof, so a later write cannot silently overwrite an intervening user edit.

Unknown external permission requests require Core's unknown-action decision. They cannot turn an unclassified operation into an empty, automatically allowed action list. An approval selects the agent's one-time option; it does not silently become a permanent grant. Terminal handles belong to one external turn and are invalid after release.

Direct disk actions are constrained by the process sandbox rather than individual Core permission cards. The process cannot read admitted exclusions or Core's internal snapshots and runtime data. Core protects its data directory against writes. The process stops before the final snapshot comparison, and its direct edits enter Changes with a recorded review baseline. Process failure cancels pending attention and retains captured edits without claiming that the user intentionally stopped the turn.

macOS and Linux require an available OS sandbox and complete exclusion admission. This client fails closed when those conditions are missing. Active admission changes stop the lease, including host changes saved by another Core process.

Each launch has a durable execution receipt. A guardian process stops the external process group when Core exits. On startup, Core waits for the recorded process to close, captures its edits and cancels pending attention. It never replays an interrupted external action. If cleanup or capture cannot be confirmed, Core leaves an explicit manual-review message.

Steering messages and Stop-hook feedback continue within the current turn. A completed prompt can continue in a fresh process with admitted history. The next Core turn also reconstructs admitted conversation content in a fresh ACP session.

The final snapshot compares the shared workspace with its checkpoint. It cannot distinguish simultaneous user edits from direct agent edits. Use separate worktrees when running agents concurrently.

## Current limits

External chat sessions use the build agent; external spec tasks use `spec-task-exec`. Image prompts and effort selection are refused explicitly. Text callbacks use bounded regular files and reject symlink or hardlink aliases. Per-command environment overrides are refused. Core sends no MCP server credentials to an external process. The client maps text and thoughts to chat parts, tool reports to tool parts, and plans to the existing todo list.

Live vendor login and billing, Linux and Windows execution, and manual assistive-technology checks remain unverified. Protocol handshakes use disposable profiles with no login or model prompt. Those checks do not establish vendor model quality, subscription eligibility or release readiness.

## Repeat the credential-free protocol checks

The default test suites use authored local peers. Optional vendor probes use reviewed, pinned inputs and their own package locks. They do not change project dependencies. Review [the conformance inputs](superpowers/plans/2026-11-05-acp-conformance-inputs.md) before downloading them.

```sh
ACP_CHECK_DIR="$(mktemp -d)/tools"
npm run eval:acp:prepare -- --output "$ACP_CHECK_DIR" --vendors kiro
npm run eval:acp -- --config "$ACP_CHECK_DIR/manifest.json" --output "$ACP_CHECK_DIR/result.json"
```

Use `--vendors all --allow-local-servers opencode` to prepare all four reviewed inputs with the explicitly disclosed OpenCode local-server scope. Omit that flag to keep every probe's networking denied; OpenCode 2.2.5 then fails before initialization. Preparation checks source hashes, licenses and npm audits. The probes perform initialization and session setup only. `auth_required` is a valid observed setup result. They never send `authenticate` or a model prompt, execute a callback or inherit provider credentials. Their reports contain capability names and sanitized outcomes.

The approved ACP workflow configures a Kiro-only nightly handshake. Git publication and an observed Actions run are separate from local verification. No remote run has been claimed.

Local handshake evidence on November 5, 2026 covers Claude ACP 0.100.0, Codex ACP 2.5.0, OpenCode 2.2.5 and Kiro CLI 2.37.1. Claude and OpenCode created sessions. Codex and Kiro returned `auth_required`. OpenCode used the approved `local-machine` scope. Other probes used denied networking. These results cover protocol setup, not a paid conversation or live account login.
