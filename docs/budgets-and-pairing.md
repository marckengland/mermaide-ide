# Spending limits and architect/editor work

## Set a spending limit

Open **Mermaide: Open Usage**, expand **Budgets**, and choose a scope:

- **Session** covers the selected conversation and its child agents.
- **Spec** covers calls attributed to that spec in this workspace.
- **Day** and **Month** cover Mermaide Cores sharing the same user data directory and telemetry database.

Enter the USD limit and select **Save budget**. Day and month limits use the configured calendar timezone, including daylight-saving boundaries. Leaving the timezone blank uses Core's local timezone. Edit a limit to raise or lower it, or clear **Enable this limit** to disable it. Scope and timezone stay fixed; updates require the revision you reviewed.

These limits cover Mermaide usage. They do not measure an account balance or constrain calls made by other software or a different data directory. Calls sent before a limit was configured can still finish.

The table separates known spend, funds reserved for running calls, and calls whose final charges are unresolved. A parent session's receipt and session-filtered CSV include child agents. The unfiltered Usage table keeps individual session rows separate, so its total does not count those calls twice.

## Understand a pause

Before sending a model request, Core forecasts its cost using estimated input and the role's p90 output over its last 50 recorded calls. Missing output history uses the configured output cap.

Core keeps that forecast separate from its safety reservation. The reservation uses the catalog's input bound, maximum applicable rates and price cliffs, and an output cap sent to the provider. Reservations across applicable limits are atomic in the shared SQLite ledger. A projected total reaching 80% emits one warning per limit revision and period.

For each limit, a tracked call belongs to the period in which Core admitted it. A call that finishes after midnight or a month boundary does not consume the next period's allowance again. Usage receipts retain their completion timestamps.

If the call cannot fit, or its cost cannot be bounded, an attention card offers:

- **Raise the limit:** enter the new USD limit. Core saves it before reconsidering the request.
- **Allow this call:** authorize this attempt against the limits and prices you reviewed. It does not raise the limit or authorize retries.
- **Switch to a cheaper role:** stop this call and queue the configured `cheap` role for the next ordinary turn. Retry the task to use it. The choice is runtime-scoped; a Core restart clears it.
- **Stop:** end the waiting request before sending it.

The card lists every applicable limit, including its target, calendar period, revision, known spend, reserved funds, and unresolved calls. **Allow this call** applies to that reviewed set. **Raise the limit** changes only the limit identified above the list. A changed revision or period requires a fresh decision.

A model pin must be changed explicitly. Spec tasks and subagent runs keep their run locks. Core does not change an active edit's model to satisfy a budget choice. None of these options approves a tool, bypasses permissions, or restarts a stopped goal.

Actual costs come from provider-reported usage and the catalog. Missing usage or prices remain unknown. Cancelling before dispatch releases the reservation; an interrupted or uncertain dispatched call keeps funds held. Reported charges above a reservation remain visible and affect later admission. Provider billing, catalog changes, and unreported usage can exceed a forecast; a reservation is not a guarantee of the provider's final bill.

Core records each reservation's owner. On startup, status reads, and admission, dispatched calls whose owners have exited become unresolved without releasing funds. Another live Core's calls stay active. If a process-liveness check is inconclusive, Core keeps the reservation active and held.

Amounts use integer nano-USD: reservations round up, limits round down, complete charges round to that precision, and incomplete subtotals round down. Limits and individual admission amounts are bounded to USD 1,000,000.

If telemetry.db cannot be read, Core can start but model requests stop because existing limits cannot be checked. Repair the database or recover its automatic migration backup before restarting Core. Task 13.3 adds [billing-export reconciliation](billing-and-metrics.md). An aggregate bill does not establish an individual interrupted call’s charge, so unresolved reservations are not silently released.

## Use an architect and editor

Select **architect** in chat to plan with read-only tools and delegate a concrete edit through the existing `task` tool. Only the named **editor** can receive an editing handoff from the architect. The editor runs in a separate session and returns its final report and changed-file list.

The handoff must include the plan, relevant paths, user restrictions, and verification steps. Workspace steering and policy checks apply to both actors. The architect cannot edit directly, and its editor child cannot start another subagent. An explicit model pin is inherited.

Configure optional `architect` and `editor` role chains in models.yaml; inspect the effective chains in Models and Providers. Without those chains, selection uses the normal default-role rules. These roles do not change the nine required preset roles. Each call, including failed attempts and fallbacks, uses the same budget guard and usage accounting.

Automated checks use fake providers. They do not establish live-provider billing accuracy, model quality, manual screen-reader behavior, or Linux/Windows support.
