# Use Mermaide from an ACP client

`mermaide acp` connects an editor to Mermaide's existing Core over authenticated local HTTP and SSE. It uses ACP v1 through the pinned `@agentclientprotocol/sdk` 1.4.0. It attaches to the workspace's Core or starts one when needed. It does not require a terminal.

Build with Node 24 using `npm run build:core`. Use an absolute Node 24 executable and an absolute bundle path in editor settings. Configure your Mermaide model roles and credentials first; the editor's provider settings do not configure Mermaide. Complete first-workspace configuration review in Mermaide. See [model roles](models.md) and [configuration review](skills.md).

## Zed setup

Add this entry to your Zed settings, replacing all three paths:

```json
{
  "agent_servers": {
    "Mermaide": {
      "type": "custom",
      "command": "/absolute/path/to/node24",
      "args": [
        "/absolute/path/to/mermaide/core/dist/mermaide.mjs",
        "acp",
        "--workspace",
        "/absolute/workspace"
      ]
    }
  }
}
```

Open that workspace and select Mermaide when creating an external-agent thread. Zed documents custom entries under `agent_servers` and provides **dev: open acp logs** for diagnosis. See [Zed's external-agent guide](https://zed.dev/docs/ai/external-agents).

## JetBrains setup

In AI Chat, choose **Add Custom Agent**. In the `acp.json` file it opens, add the following configuration with your absolute paths:

```json
{
  "default_mcp_settings": {
    "use_custom_mcp": false,
    "use_idea_mcp": false
  },
  "agent_servers": {
    "Mermaide": {
      "command": "/absolute/path/to/node24",
      "args": [
        "/absolute/path/to/mermaide/core/dist/mermaide.mjs",
        "acp",
        "--workspace",
        "/absolute/workspace"
      ]
    }
  }
}
```

Select Mermaide in AI Chat. Disable forwarding of editor MCP servers for this adapter; configure and review MCP servers in Mermaide instead. The configuration format and custom-agent steps are documented in [JetBrains' ACP guide](https://www.jetbrains.com/help/ai-assistant/acp.html).

## Modes and sessions

The workflow selector offers `vibe`, `plan`, `spec`, and `bugfix`. Clients may use either `session/set_mode` or the `workflow` configuration option. Choose a mode while the session is idle. Vibe submits a normal build-agent turn. Returning to Vibe from a workflow creates a fresh Core session so build replies cannot overwrite the workflow document. Selecting another workflow starts the corresponding Core workflow on the next prompt, with a generated `acp-…` spec name. Further prompts continue its phase session. Approval, reproduction, phase transitions, and verification still use Mermaide's workflow controls.

The ACP session ID remains stable when a workflow creates a new Core phase session. Private binding files under `<data-dir>/acp/<workspace-hash>/` store only session IDs, the workspace path, and mode selection. Core stores the messages and turns. `session/load` replays persisted text and tool-call summaries; `session/resume` restores without replay. `session/list` uses the workspace's durable sessions. A newly selected workflow starts its own Core conversation, as the corresponding terminal command does.

Pass `--data-dir /absolute/private/data` when attaching to a Core with a custom data directory. The precedence is the flag, `MERMAIDE_CORE_DATA_DIR`, then the normal default. The ACP `cwd` must resolve to the launch workspace. Additional roots and client-supplied MCP servers are rejected explicitly. Run a separate adapter for another workspace.

## Output and decisions

The adapter streams reply text, reasoning, tool status, and provider-reported token categories. With a known context window it sends ACP `usage_update` with context usage. The `mermaide/usage` metadata preserves input, output, cache, and reasoning counts, including `null` for unreported categories. Without a known window it sends that metadata in `session_info_update`; it does not invent a context size or an exact cost.

Permission choices reach Core as single-use attention answers. The adapter offers Allow once and Deny, without permission-file writes. Other fixed attention choices remain explicit user decisions. Free-text attention requests currently need an answer in Mermaide; the adapter explains this and continues waiting. Cancel remains available. Configuration trust and exclusions remain enforced by Core.

Prompts support text and resource links. Image, audio, and embedded resource payloads are not advertised. Links are passed as references in the prompt, without fetching their contents in the adapter. Core tools perform file access through the usual policy and sandbox.

`session/cancel` cancels the adapter's active turn. An explicit `session/close` also ends its Core session runtime, stopping processes that were not kept. Closing the ACP connection cancels its active work. A Core started by the adapter stops when it exits; an attached Core keeps running. Stdout contains only ACP messages. Startup failures go to stderr.

## Verification and limits

The automated suite exercises the SDK's real request parsing, a spawned ACP process with a real Core and fake provider, cancellation during submission, ordered output, replay, explicit unknown usage, workflow commands, stable identities, and private binding files. Run the focused tests with:

```sh
npx vitest run core/packages/acp/test core/packages/cli/test/acp.test.ts core/packages/cli/test/acp-sessions.test.ts
```

The [native-client fixture and checklist](../core/packages/acp/test/clients/README.md) provide a fake-provider setup and filtered protocol recorder. Actual Zed 1.26.2 and IntelliJ IDEA 2026.2.4 with AI Assistant 262.11879.100 passed initialization, all four mode selections, replies, a permission-gated write, usage updates, cancellation, restart replay, and continued conversation on macOS. The [native-client evidence](../core/packages/acp/test/clients/evidence/2026-11-03.md) records the tested versions, filtered transcripts, and limits. SDK coverage and native-editor evidence are recorded separately.

Windows attachment fails closed pending named-pipe privacy verification. Linux execution and live-provider behavior remain unverified. This adapter does not implement external-agent installation, daemon ownership transfer, multi-root sessions, client filesystem tools, or terminal forwarding.
