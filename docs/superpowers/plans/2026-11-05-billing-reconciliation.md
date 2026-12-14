# Billing reconciliation, provider headroom and OTLP metrics

Implement task 13.3 inline against the existing checkout. Keep IDs and prior work intact. Use test-first implementation, one final fresh Astra review, then the configured full gate and a standard check after completion documentation. No Git publication, dependencies, real credentials, admin API calls or paid model calls are authorized.

## Goal and accepted scope

Cover R15.8, R15.9, R15.10, R15.17 and R15.18: preview and import Anthropic/OpenAI/OpenRouter billing exports, compare matching computed totals and flag differences above 2%; show supported balances and reported rate-limit windows next to spend; prefer models with headroom at existing routing boundaries; offer default-off OTLP metrics export.

Prerequisites 2.5/2.7 telemetry, 7.1/7.2 routing, 13.1 auto routing and 13.2 budget admission are complete locally. Release signing and cloud accounts are not prerequisites. The public requirements/design control behavior. Existing CSV export and telemetry records remain authoritative; an import does not rewrite provider usage or release uncertain reservations from aggregate evidence.

This approach makes unattended import less convenient: ambiguous export columns or account scope require explicit mapping and a preview. That protects the distinction between an account bill (possibly including other projects) and Mermaide's recorded calls.

## Implementation choices

- Use CSV cost exports without new admin credentials. Exports vary; bounded RFC 4180 parsing plus explicit column mapping avoids guessing costs from token counts. Provide provider-specific suggested headers, but require explicit confirmation. Accept UTF-8/BOM and quoted CRLF. Reject malformed CSV, invalid dates/numbers, unsupported currencies and ambiguous duplicate headers.
- UTC day/period and provider scope are explicit. Model/day exports compare by model/day; date-less summaries compare their confirmed whole period and disclose reduced granularity. Aggregate provider rows and detailed model rows cannot overlap within an import. Missing computed usage/prices produce an inconclusive comparison, never a fabricated exact total. Zero billed cost is handled without division by zero. Above 2% means absolute difference divided by billed amount, strictly greater than 2%.
- Preview binds normalized input, source hash, selected scope and matching current ledger rows. Confirmation refuses stale previews. Import receipts are durable and idempotent, retain numeric/provenance metadata only, and list contributing call IDs with explicit limits. They cannot attribute another application's charges to one model call.
- Balance refresh is explicit, uses only fixed adapter paths on the configured provider origin, and goes through Egress. Supported adapters: OpenRouter credits, DeepSeek balances and Moonshot/Kimi balances. Unknown/unsupported/malformed/stale balances remain explicit; currencies stay separate. Ordinary provider credentials and an optional separately named keychain credential are never returned to the UI. No startup balance calls.
- Capture allowlisted rate-limit response headers, including failed 429 responses when available. Store observation/reset time and provider/model configuration identity, not raw headers. Less than 10% remaining is last choice until reset/expiry; expired or malformed observations are unknown. Preserve explicit pins, active task locks, clean checkpoints and escalation priority. When every candidate is low, retain an available choice rather than inventing capacity.
- OTLP metrics use the official HTTP/JSON wire format through existing Egress. This avoids an exporter transport bypassing proxy/audit/local-only controls and adds no dependencies. Trace SDK packages in the design remain reserved for tracing/trajectories. Export reported tokens using inclusive GenAI counters plus subset counters and per-operation histograms; export latency plus explicit Mermaide cost/incompleteness metrics. No prompts, files, session IDs, raw usage, secrets or arbitrary source attributes leave the Core.
- OTLP is default-off and workspace-scoped, with a reviewed endpoint, optional named keychain authorization, revision-bound settings and explicit export-now. Persistent enablement may schedule bounded exports. Configuration changes, maintenance and shutdown cancel stale work. Export errors never fail a primary turn; partial collector rejection is not success. Cumulative database snapshots avoid unbounded queues or double-counted retry deltas.

## 1. Reconciliation parser, comparison and durable receipts

Files: new protocol billing schemas; telemetry CSV/reconciliation modules; additive telemetry migration 5; new focused tests.

Interface: explicit format/provider/scope/period/column mapping plus CSV input -> normalized billing rows -> comparison groups and source/ledger approval hash -> atomic import receipt. Metadata-only store retains group values and bounded call references. Server owns workspace scope; clients cannot supply arbitrary database paths.

- Write tests for quoted CSV, all three formats, duplicate/ambiguous headers, date/currency/number validation, overlapping totals, missing usage/cost, zero and exact 2% boundaries. Observe RED, implement and run GREEN.
- Test duplicate imports, stale previews, concurrent confirmation, reopening and migration backup without changing existing assertions. Ask before correcting wrong existing fixtures.
- Expected: exact fixtures compare correctly; unknown stays inconclusive; invalid/stale input leaves stores and original usage unchanged.

## 2. Provider balances and rate-limit routing

Files: new telemetry headroom/balance modules; provider response-header callback; CLI runtime adapter; Engine Router optional preference port; new focused tests.

Interface: allowlisted headers + actual model/config identity + observed timestamp -> bounded fresh headroom; explicit balance adapter + same-origin credentialed Egress request -> typed account observation. Runtime consults fresh observations after availability checks.

- Test OpenAI duration resets, Anthropic RFC3339 resets, multiple windows, 10% boundary, malformed/expired/conflicting samples, provider identity changes and secret/header omission.
- Test actual provider responses and 429s, local-only denial, redirects, malformed/oversized balance bodies, management-key refusal and currencies with a loopback fake provider.
- Test role-first/auto selection and fallback under low headroom, all-low behavior, pins, active edits and pending escalation. Observe RED then GREEN with existing routing regressions.
- Expected: current reported capacity influences permitted choices; no balance request on startup/read; no policy or budget bypass.

## 3. Default-off OTLP export

Files: new telemetry OTLP encoder/store helpers; CLI exporter runtime; protocol settings/export schemas; new collector tests.

Interface: bounded workspace-scoped telemetry snapshot -> OTLP JSON cumulative histograms/cost/completeness metrics -> Egress POST to inspected endpoint, with revision-bound optional credential reference. A timer/export-now shares one serialized bounded operation and cancellation owner.

- Test unknown-token omission, no cache/reasoning double counting, histogram units/timestamps/temporality, repeated snapshot stability, bounded results and sensitive-data exclusion.
- Test default-off, explicit enable, stale settings, local-only/redirect denial, collector errors/partial success, cancellation, restart and shutdown against a local collector.
- Expected: no unsolicited requests or new dependencies; no fabricated usage; actual transport follows Egress and opt-out changes stop new exports.

## 4. Authenticated API and usable IDE controls

Files: billing routes/port, CLI serve wiring, native file selection and credential/settings controls, Usage provider-account/reconciliation presentation, extension grants/localization, route/native/browser tests and packaged smoke.

Interface: authenticated Core supplies read-only reports and explicit mutation/refresh/import/export operations. The webview receives only the user-selected native file picker contents, with byte limits; native password entry stores named credentials outside webview state. Host privileges stay narrow. Import preview is read-only and hash-bound; no remote source fetch.

- Test auth, provider/workspace ownership, stale revisions/previews, cancellation and zero-provider-call read paths.
- Test mapping/import/difference display, balance/headroom timestamps and unknown states, OTLP consent/disable, keyboard behavior and stale-response handling.
- Run a real Core/fake provider/local collector workflow and packaged native UI checks. New exact OpenAPI path expectations need approval if the old test fails.
- Expected: users can perform the full requested workflow without editing implementation files; all displayed claims match their actual source and scope.

## 5. Review and completion

- Self-check all interfaces and boundary cases before the final reviewer. Assemble the phase-owned diff against the preserved snapshot, not HEAD.
- One fresh Astra review covers currency/date/account scope, incomplete costs, preview races/idempotency, source-bound credentials/headroom, routing locks, metric privacy/semantics, network/opt-out and migration/backup behavior. Root fixes material findings with observed RED-to-GREEN tests; no second reviewer.
- Run `npm run check:full -- --ide`, `npm run eval:spec -- --strict` and `git diff --check`. Read results; failed/timed-out runs are not passing evidence. Use only previously verified pinned debugger cache inputs if local DNS requires it.
- Update accepted design, usage/budget guides, status and task 13.3 only after passing evidence. Record platforms, skipped live/provider/OS-keychain checks and source state. Run `npm run check` after final documentation edits.

## Primary references checked 2026-11-05

- [Anthropic cost exports](https://support.claude.com/en/articles/9534590-cost-and-usage-reporting-in-the-claude-console), [OpenAI billing exports](https://help.openai.com/en/articles/20001072), [OpenRouter activity](https://openrouter.ai/blog/announcements/activity-dashboard/).
- [OpenAI rate-limit headers](https://developers.openai.com/api/docs/guides/rate-limits), [Anthropic rate-limit headers](https://platform.claude.com/docs/en/api/rate-limits).
- [DeepSeek balance](https://api-docs.deepseek.com/api/get-user-balance/), [OpenRouter credits](https://openrouter.ai/docs/api/api-reference/credits/get-credits), [Kimi balance](https://platform.kimi.ai/docs/api/balance).
- [OTLP HTTP/JSON](https://opentelemetry.io/docs/specs/otlp/), [metric data model](https://opentelemetry.io/docs/specs/otel/metrics/data-model/), [GenAI metrics](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-metrics/). Implemented convention source: [commit aa3b7f4394245fec260013898049780975a407a4](https://github.com/open-telemetry/semantic-conventions-genai/tree/aa3b7f4394245fec260013898049780975a407a4/docs/gen-ai). The old GenAI page redirects readers to that dedicated repository.
