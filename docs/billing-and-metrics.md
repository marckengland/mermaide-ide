# Billing reconciliation, balances and metrics

Open **Mermaide: Open Usage**, then expand **Billing, balances and metrics**. These controls use the owning workspace's Core. Reading reports does not call a model or refresh a provider balance.

## Compare a provider export

1. Export billed cost data from Anthropic, OpenAI or OpenRouter. Activity estimates and OpenRouter BYOK estimates are not invoices; choose **Estimated activity / BYOK** for those files.
2. Choose the export format and configured provider ID. Select either this workspace or all Mermaide workspaces sharing this data store. A provider account bill can include other projects and applications outside that scope.
3. Enter the UTC start date, inclusive, and end date, exclusive. Choose a CSV file of at most 512 KiB, or paste its contents.
4. Enter exact CSV header names for date, model, cost and currency. A blank date column compares the confirmed whole period. A blank model column compares provider totals. A blank currency column explicitly assumes USD. Other currencies are refused; there is no currency conversion.
5. If necessary, supply **Model aliases** as a JSON object, for example `{"Model display label":"openai/model-id"}`. Unqualified model IDs receive the selected provider prefix. Import one aggregation level at a time; provider totals and detailed model rows cannot overlap on the same day.
6. Select **Preview comparison**. Review the scope, known computed subtotal, completeness, difference and contributing call IDs. Select **Confirm reconciliation import** to save that exact comparison.

The comparison flags an absolute difference strictly above 2% of the billed amount. Exactly 2% is within tolerance. A zero bill with nonzero recorded cost is a difference with an undefined percentage. Refunds and credits retain their sign. Missing usage or prices, and exports marked estimated, make the comparison inconclusive.

Only groups represented in the export are compared. There is no claim that an export includes every account charge. CSV headers vary by vendor, selected filters and export version, so mappings remain explicit. Source hashes bind the original input; a changed ledger or provider configuration requires a fresh preview. Repeated confirmation of the same source and ledger returns the same receipt. Receipts survive restart, store numeric/provenance metadata and bounded call references, and do not retain the CSV. The newest 100 receipts are shown; a row lists at most 200 contributing call IDs and discloses any omitted count.

Imports never rewrite recorded usage, prices or original call receipts. An aggregate bill does not prove the charge for an individual interrupted call, so it does not release unresolved budget reservations. See [spending limits](budgets-and-pairing.md).

## Reported balances and rate-limit headroom

Save a provider ID and balance adapter, then select its **Refresh balance** action. Refresh makes one authenticated request through the existing Egress policy, proxy and audit log. Nothing refreshes balances at startup. Supported adapter paths are:

| Adapter | Path on the configured provider origin | Values |
|---|---|---|
| DeepSeek | `/user/balance` | Reported USD and CNY balances, kept separate |
| OpenRouter | `/api/v1/credits` | Credits purchased, credits used and remaining credits |
| Moonshot/Kimi | `/v1/users/me/balance` | Reported available balance, voucher balance and cash balance in USD |

Use the correct account's configured API origin. Redirects are refused. Ordinary provider credentials are used unless a separately stored `billing:name` credential is selected. OpenRouter's credits endpoint requires a management credential; an ordinary key may be refused. No credential value is returned to the panel. Use **Store billing credential…** in Usage, or **Mermaide: Store Billing Credential…** in the command palette. Enter a `billing:name` and then the secret in the native password field. Saving replaces that named keychain entry. The secret stays outside the webview. Never paste a key into a credential-name field, CSV, repository file or shell history.

Balance observations include their time and expire after five minutes. Errors, absent credentials, unsupported endpoints and stale observations remain explicit. A stale value is historical evidence, not a current balance. Balance identity includes provider configuration and credentials; switching accounts does not reuse another account's balance.

OpenAI-style duration resets and Anthropic rate-limit response headers supply headroom during actual model calls, including reported 429 responses. Only documented counters are retained, with a maximum five-minute freshness window and earlier reset expiry. The Usage panel shows fresh remaining/limit counts and observation/reset times. Unknown capacity is not a guarantee of availability.

At existing clean routing boundaries, a model below 10% remaining capacity becomes a last choice. Explicit pins, active edits and pending escalation keep their existing rules. If every usable model is low, routing still has an available choice. Project-token limits apply across models sharing the same provider principal; model limits stay tied to the model configuration. Malformed or expired observations do not establish current capacity.

## Optional OTLP metrics

Metrics export is off by default and scoped to this workspace. Enter an HTTPS HTTP/JSON collector endpoint ending in `/v1/metrics`; loopback HTTP is also supported for a local collector. Embedded credentials, query strings and fragments are refused. An optional `billing:name` credential sends a Bearer authorization header. The Egress policy still applies, including local-only mode and redirect refusal.

Review the destination and select **I approve sending workspace metrics to this collector**, then **Save billing settings**. Saving consent enables periodic exports at the configured interval, between 60 seconds and 24 hours. **Export metrics now** requests an immediate export. Disable consent and save to stop new exports and cancel active work. Changes from another Core are detected by the settings watcher; shutdown and data maintenance stop or refuse export work. Export failure does not fail a primary model turn.

Every export is a cumulative snapshot of recorded calls in this workspace, including earlier calls, not a delta to add on each retry. Collector dashboards should use cumulative counter/histogram semantics. A stable anonymous workspace resource identifier separates workspaces. Provider and model names are included as configured. Prompts, file paths from call records, session/turn/call IDs, CSV data and raw provider usage are excluded.

| Metric | Meaning |
|---|---|
| `gen_ai.client.inference.usage.input_tokens` | Known input tokens including cache reads/writes |
| `gen_ai.client.inference.usage.output_tokens` | Reported output tokens including reasoning |
| `gen_ai.client.inference.usage.cache_read.input_tokens` | Cache-read subset of input |
| `gen_ai.client.inference.usage.cache_write.input_tokens` | Cache-write subset of input |
| `gen_ai.client.inference.usage.reasoning.output_tokens` | Reasoning subset of output |
| `gen_ai.client.inference.operation.input_tokens`, `.output_tokens` | Per-operation distributions, not additional consumption |
| `gen_ai.client.operation.duration` | Reported call duration in seconds |
| `mermaide.cost.known` | Known recorded USD subtotal; may be incomplete |
| `mermaide.usage.calls`, `.incomplete_calls` | Recorded call count and incomplete call count |

Do not add subset counters to their inclusive totals. Unknown token categories are omitted, not exported as invented zeroes; token modality is `unknown` because the ledger does not establish modality. Cost is the stored subtotal, not a forecast or invoice. A missing category or price remains visible through the incomplete-call count. The exporter refuses snapshots above 100,000 calls, 1,000 model series or 2 MiB. There is no unbounded retry queue. HTTP errors and partial collector rejection are failures.

The encoder uses OTLP HTTP/JSON directly through Egress and adds no dependencies. It does not add general-purpose tracing or trajectory capture. GenAI conventions are in development; this implementation pins [the convention source](https://github.com/open-telemetry/semantic-conventions-genai/tree/aa3b7f4394245fec260013898049780975a407a4/docs/gen-ai).

## Storage and verification limits

Telemetry migration 5 adds reconciliation receipts, provider observations and workspace billing settings. Existing migrations remain unchanged. The migration machinery backs up the previous database before upgrading; restoring that backup discards later observations/settings/receipts. Use the [storage controls](storage.md) for managed recovery rather than editing a live database.

Verification uses local fake providers, in-memory credentials, exported fixtures and a local collector. It does not establish real vendor billing agreement, management-key access, collector interoperability beyond the tested HTTP/JSON contract, or live-provider routing quality. No paid model calls or OS keychain access are required for these checks. Platform and full-gate results are recorded in [project status](status.md).
