# Native ACP client conformance

These checks use actual Zed and JetBrains editor clients. They are optional manual checks, separate from the SDK/Core automated tests. Downloading either app or accepting its terms requires the user's authorization. Keep editor settings, caches, plugins, and home directories isolated from the user's normal profiles.

## Start the fixture

Use Node 24 and build the bundle from the repository root:

```sh
npm run build:core
node core/packages/acp/test/clients/fixture.mjs
```

Leave this process running. It creates a temporary workspace, a private data directory, a fake local provider, and a Core using a memory keychain. It reviews only its own generated configuration through the normal review API. No production keys or provider calls are needed. It prints the workspace and recorder command for an editor configuration.

Use that command and argument array in the [custom-agent configurations](../../../../../docs/acp.md). For JetBrains, change the final recorder argument from `zed` to `jetbrains`. Open the printed workspace. Disable client MCP forwarding. The recorder launches the real `mermaide acp` bundle and writes a filtered `<client>-protocol.jsonl` in the temporary fixture directory.

The fixture uses sandbox-off mode only for this generated workspace. This proves protocol behavior and permission decisions; it does not establish sandbox coverage. Existing full checks cover the sandbox independently.

## Run each client

1. Start a Mermaide thread. Confirm `initialize` negotiates protocol 1 and `session/new` succeeds.
2. Select Plan, Spec, Bug Fix, then Vibe. Confirm each `session/set_mode` or `session/set_config_option` response succeeds. This checks selection; complete workflow execution has separate Core tests.
3. Send `hello acp-smoke`. Confirm the editor displays `ACP fixture reply`, an `end_turn` result arrives, and `usage_update` reports window 10000 and output 4.
4. Send `hold-acp-smoke`. Stop the running prompt using the editor's stop action. Confirm `session/cancel` and a `cancelled` response. No reply should be invented for the held request.
5. Send `permission-acp-smoke` in a fresh thread. Choose Allow once. Confirm the generated `acp-client.txt` contains `ACP client conformance fixture`, a completed tool update arrives, and the reply finishes. The workspace permissions file must remain unchanged.
6. Quit and reopen the client with the same isolated profile. Reopen its saved thread. Confirm `session/load` replays text and tool summaries and succeeds. Send another normal prompt to prove continued use.
7. Close the ACP client. The fixture-owned Core must still be available. Stop the fixture with Ctrl+C after all clients are closed.

Use a separate fresh fixture when testing Deny or repeating a permission-gated write: the fake provider deliberately uses a fixed tool-call ID and filename. Reusing its prior tool result is not a new permission test.

## Record evidence

Record the client and plugin versions, date, OS, each result, and the filtered transcript's checksum in a verification note. A successful SDK test is not evidence for a native client. If a client cannot start, a legal agreement awaits review, or a required step fails, retain that gap and leave task 7.3 open.

The recorder keeps protocol methods, mode IDs, stop reasons, numeric usage, and whether a fixed fixture reply was seen. It omits prompts, tool arguments, approval capabilities, RPC IDs, credentials, and arbitrary error messages. Review any additional screenshots or editor logs before sharing them.
