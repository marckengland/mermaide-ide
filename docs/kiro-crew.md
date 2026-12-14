# Connect an existing Kiro Crew Gateway

The optional connection adds Crew sessions and scheduled jobs to the Task Board and lets you dispatch explicitly entered text. It starts off. Mermaide does not install or start Crew, discover its credentials, or require it for native work.

## Connect

1. Start your existing Crew Gateway.
2. Run **Mermaide: Configure Kiro Crew Connection** in the command palette, or choose **Configure Crew** on the Task Board.
3. Enable the connection and enter the Gateway origin. The default is `http://localhost:5476`. Remote origins require HTTPS. Paths, query strings, fragments and embedded credentials are refused.
4. Review the disclosure, then supply your Crew dashboard session cookie as `mc_token_<port>=<value>` in the password input. Obtain it through your own authenticated Crew session. Do not paste it into a URL, chat, configuration file or issue.
5. Open **Mermaide: Open Task Board**. Supported Gateways show sessions and schedules alongside native cards.

The cookie is stored through Mermaide's existing keychain service. Private workspace settings retain only its reference. A blank cookie input keeps that reference only for the same origin. Changing origins requires a new cookie and keychain reference. Disabling stops polling; it does not delete an existing keychain entry or cancel work already accepted by Crew.

Only Crew **0.13.0**, with the reviewed response shapes, is supported. The reference is [KiroCrew commit 911f409](https://github.com/kirodotdev/KiroCrew/tree/911f409daa2cfe733e6663025904617d3a705705). The authenticated version is checked before inventory and again before a new dispatch. An unsupported version, bad credential, invalid response or unavailable Gateway removes cached Crew cards and leaves **Open Crew dashboard** available. Native cards and actions remain usable. Refreshing the board reads cached metadata; Core polls an enabled connection every 15 seconds without delaying native board reads.

## Dispatch and inspect work

Choose **Dispatch to Crew**, enter the text to send, and confirm the exact Gateway origin in the native dialog. No workspace file or selected task is attached automatically. Crew runs the work under **its own permissions, credentials and billing**. Mermaide review gates and budgets do not govern that external execution.

Mermaide creates a distinct Crew slot, requests Crew's `trust_reads` mode, then submits the text. An accepted receipt means Crew acknowledged delivery; it does not mean the task completed or passed verification. Crew controls its actual execution policy. Open the dashboard to inspect or stop its work. Session cards link to the corresponding chat; schedule cards open the dashboard root. Crew cards have no Mermaide Stop, Review or Merge actions. Model, cost and elapsed time remain unknown when the pinned API does not report them.

If delivery is **uncertain**, inspect Crew before sending another request. Mermaide never retries a POST automatically. It writes a private intent before sending and retains a metadata receipt by request ID. Repeating that ID with the same contents and connection returns the recorded result after restart. New text or a changed connection cannot reuse it. A new native dispatch gets a new ID and may create more work.

## Data and recovery limits

Core uses audited Egress requests, port-scoped cookies, a five-second request timeout, a 256 KiB decoded response limit and at most 200 sessions plus 200 jobs. Redirects are refused. Board data contains bounded, redacted labels and status, with no transcripts, scheduled prompts or results. Links are derived locally from the configured origin and current owned IDs. Cookies and dispatch prompts are excluded from persistent Crew metadata.

Workspace settings and receipts live under `data/crew/<workspace-hash>/` with private owner permissions. Receipts retain hashes, the generated slot ID when the response matches it, and delivery state; they are not transcripts. Keep them with the workspace data to preserve replay protection. They are not currently included in portable Storage exports. Removing them removes that protection. A process crash between remote acceptance and saving its receipt remains uncertain. There is no distributed exactly-once guarantee.

Diagnostics and invocation-owned CI Cores do not create the connection. Trust review, maintenance, safety restrictions and shutdown pause it. Configuration changes and Core secret replacement/deletion abort old requests and invalidate cached cards and confirmations. Already accepted remote work remains Crew's responsibility. Malformed or linked private state fails closed; inspect it manually rather than deleting receipts and repeating a dispatch.

## Use Mermaide as Crew's backend

This is a separate direction of integration. Mermaide already serves ACP with [`mermaide acp`](acp.md), but the pinned Crew build has no `mermaide` backend. Its `OPENCODE_BIN` override still enforces OpenCode-specific version and config checks, so pointing it at Mermaide is unsupported.

A [dedicated backend contribution proposal](superpowers/plans/2026-11-09-crew-backend-contribution.md) is prepared locally. It has not been published or accepted. R22.9 and the upstream contribution portion of task 19.7 remain pending; no Mermaide feature depends on their acceptance. Real Crew login, remote TLS/proxy deployments, external model billing, long-running operation and other Crew versions need separate verification.
