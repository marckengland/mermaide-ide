# Use private messaging bots

Task 19.5 implements R44.6 with optional Slack, Discord and Telegram adapters on your workspace daemon. Open **Mermaide: Set Up Messaging Surfaces** for read-only instructions in the IDE. Opening the guide starts no bot and makes no model request.

## Prepare the provider

Bring a bot dedicated to this workspace and use exact human user IDs. One bot does not route commands among multiple workspace daemons. Display names, wildcards, empty allowlists, bots and group conversations are refused. The adapters use outbound connections; they expose no public webhook or Core port.

| Provider | Setup | Credentials |
|---|---|---|
| Slack | Enable Socket Mode, interactivity and the `message.im` bot event. Grant `im:history` and `chat:write`. | Bot token and a separate app-level token with `connections:write` |
| Discord | Install a bot and permit direct messages. The Gateway uses `DIRECT_MESSAGES` and verifies the private channel recipient. A privileged Message Content intent is unnecessary for bot DMs. | Bot token |
| Telegram | Create a bot with BotFather and start a private conversation. Remove an existing webhook yourself before using polling. | Bot token |

Provider references: [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/), [Slack message delivery](https://docs.slack.dev/reference/methods/chat.postMessage/), [Discord Gateway](https://docs.discord.com/developers/events/gateway), [Discord interactions](https://docs.discord.com/developers/interactions/receiving-and-responding), and [Telegram Bot API](https://core.telegram.org/bots/api).

## Store credentials and configure the workspace

Run setup on the machine hosting the daemon, from the intended workspace, or supply `--workspace` and `--data-dir`. The [daemon guide](daemon.md) describes service installation and keychain prerequisites. Bot credentials use the existing OS keychain under names starting with `messaging:`. There is no plaintext fallback if the keychain is unavailable or locked.

For zsh or bash, read the token without terminal echo, then pipe it into the credential command. Do not paste a token into a command argument, JSON file, log or workspace configuration.

```sh
read -r -s BOT_TOKEN
printf '%s' "$BOT_TOKEN" | mermaide surfaces secret messaging:telegram
unset BOT_TOKEN
```

Pipe setup JSON containing references only. Replace the example user ID with your own numeric Telegram ID. Setting `disclose` to `true` explicitly authorizes sending this surface's session content to the selected provider.

```sh
printf '%s' '{"kind":"telegram","users":["123456789"],"tokenRef":"messaging:telegram","disclose":true}' | mermaide surfaces configure
mermaide daemon install
mermaide daemon start
mermaide surfaces status
```

For Discord, change `kind` and use your numeric Discord user ID. For Slack, use Slack user IDs such as `U…`, store the two tokens under separate references, and include `"appTokenRef":"messaging:slack-app"`. Each workspace can configure one bot per provider and up to 20 users per bot. Replacing one provider preserves the others.

`surfaces status` reports configuration, without resolving credentials or contacting a provider. Connection and credential failures appear in the daemon's Core log with a bounded generic warning. They do not prevent normal IDE operation. Surfaces run only on a normal daemon; diagnostics, invocation-owned CI and client-owned fallback Cores do not start them.

## Start work and answer cards

Send these plain-text commands in your private conversation with the bot. Telegram also accepts the leading `/` form. Slack commands are plain messages, not registered slash commands.

| Command | Effect |
|---|---|
| `new <prompt>` | Create a supervised session and submit its first turn. An active or uncertain earlier turn blocks replacement. |
| `say <prompt>` | Submit a follow-up after the previous turn finishes. |
| `status` | Refresh pending cards and report this conversation's session and turn IDs. |
| `stop` | Request Core's End Session action for this conversation's session. |
| `answer <displayed code> <text>` | Answer a card that explicitly allows free text. |

The bot sends supported question, permission, budget and hook cards with buttons when their complete preview fits. Persistent permission rules are excluded. A code is bound to the provider configuration, user, private room, session and exact card contents. It expires after ten minutes; adapter restart also invalidates it. Use `status` for a fresh preview. Core rechecks the pending card before accepting an answer.

Oversized, redacted or unsupported cards require the IDE. This includes change review: messaging never approves a diff from a partial file list. Core's normal permissions, workspace trust, checkpoints, review and shared budgets remain authoritative. Bots cannot select arbitrary session IDs, Core routes, tools or shell commands. Each conversation can access only the session it created; your unrelated IDE sessions remain private.

Completed, failed and interrupted turns produce a bounded assistant result with their persisted Core session ID, turn ID and terminal state. Core's authenticated `GET /v1/turns/{id}/result` returns at most 1,300 characters from that turn's last assistant text, with an explicit truncation flag. It excludes older turns, reasoning and tool output, so cumulative session growth does not enlarge the response. Open that session in the IDE for complete tool output, changes and verification/task receipts. Inspection, polling and status commands make no model calls; submitting work can use your configured paid models and budgets.

## Disable or rotate a bot

```sh
mermaide surfaces disable telegram
```

Disabling immediately prevents newly admitted actions. The daemon closes the owned connection on its next one-second refresh and cancels pending adapter requests. An already accepted Core action or a message already handed to the provider may finish. Disabling retains Core history and work; use `stop` before disabling if you also want that session stopped.

After changing a token, user list or provider setup, configure that provider again. This creates a fresh consent identity. Old bindings cannot transfer to another configuration or to a different token stored under the same reference. Private metadata remains in the selected data directory's `surfaces/` folder; credentials remain in the keychain. Remove obsolete credentials through your OS keychain after disabling every surface using them.

## Delivery and platform limits

Private state stores only configuration, credential fingerprints, event digests, session/turn IDs and delivery progress. It stores no prompts, transcripts or bot tokens. Files require private user ownership and cannot be symlinks. Corrupt or unsafe metadata fails closed. Normal Core backups retain history; messaging consent is machine-local and is not a portable trust grant.

Inbound events are claimed before Core effects. An uncertain turn submission is reconciled by its saved operation key without another model request. If the adapter cannot identify a safe continuation, it requires inspection in the IDE instead of replaying work. Old button codes never resume after restart. A provider can accept a result and lose its HTTP reply, so result delivery may repeat; that does not repeat the Core action. A message lost before durable admission can require resubmission.

Queues and previews are bounded: 20 queued actions per adapter, 200 admitted events per ten minutes across the workspace, five cards per refresh, five buttons per card, 1,400-character complete card context, 1,900-character provider messages and 64 KiB provider/Core replies. New messages older than five minutes are ignored. Telegram polls one update at a time; provider rate limits impose a cooldown. Discord starts a fresh Gateway session after an expired sequence/session and stops automatic reconnection after a fatal close; fix the setup and reconfigure to reconnect. A failing conversation retains retryable state while other conversations continue polling. Unsupported attachments and group channels require the IDE.

HTTP and WebSocket connections use Core's audited Egress dispatcher, proxy and CA settings. Local-only mode blocks disallowed provider hosts and cuts their existing sockets. Audit records contain connection/request metadata, not URLs, query strings, headers or bodies. Sending prompts, previews and results still discloses their selected content to Slack, Discord or Telegram; redaction does not make a messaging provider end-to-end private.

Local macOS verification uses disposable protocol peers, a real Core, memory credentials and a local fake model. Live accounts, provider permissions in real tenants, sustained rate-limit workloads, Linux services, Windows services and manual assistive-technology checks remain unverified. Windows daemon support remains a separate platform prerequisite. The [task status](../.kiro/specs/mermaide-ide/tasks.md) records the observed aggregate checks.
