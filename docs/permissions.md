# Reviewer auto-approval

Task 14.3 implements optional review of low-risk permission requests. It is disabled by default. The configured `review` role receives the exact action, policy verdicts, and bounded recent context, with secrets redacted. It has no tools and returns an approval or denial with a reason.

## Enable review for ordinary file edits

Configure a `review` chain in your models configuration. See [model roles](models.md) for model IDs and workspace overrides. No other role substitutes for a missing or unavailable review model.

Add this section to workspace `.mermaide/permissions.yaml` or user `~/.mermaide/permissions.yaml`, preserving your existing rules:

```yaml
version: 1
reviewer:
  enabled: true
  kinds: [write]
  maxDenials: 3
```

Complete the exact-content configuration review before using the changed file. User settings override explicit workspace reviewer fields. Imported connector settings cannot enable review. The default enabled-kind list is empty.

## Eligible actions and remaining gates

Automatic review currently covers built-in reads and `write`, `edit`, and `apply_patch` requests for ordinary, bounded workspace files. Every requested permission must be allowed or eligible for review. Files must be regular text files of at most 1 MiB; links, executable files, secret-bearing action arguments, protected configuration, dependency/build controls, external paths, and unknown tool effects require user review or remain denied.

Known-safe shell commands already follow the existing policy. Explicit shell requests, complex commands, network actions, and MCP tools remain with the user. Enabling those kinds does not bypass their risk classification.

Hard floors, exclusions, agent tool and write scopes, deny rules, and untrusted-argument checks run before review. An approval still passes through project hooks, checkpoints, and normal tool execution controls. A hook's request always asks the user. The Core checks approval validity again after asynchronous work and immediately before execution. Changed files, arguments, conversation state, configuration, model authority, or network mode invalidate the automatic approval.

## Denials, failures, and restart

Denials accumulate across turns in the owning session. Approvals do not reset the count. After `maxDenials`, automatic review stays disabled for that session, including after restart or a configuration change. Start a new session for a fresh counter.

A denial, missing model, timeout, cancellation, oversized context, or invalid response falls back to the normal permission card. A human decision remains authoritative within the existing permission rules.

The workspace database stores bounded, redacted decision receipts with the model ID and action/policy hashes. Receipts are audit facts; they cannot restore an automatic approval after restart. Review calls contribute usage to the owning session and turn under the `review` role. Local-only mode and sessions pinned to local models restrict review to local models in the configured chain.

Live-provider decision quality and Linux/Windows behavior require separate verification. Automated tests use fake providers and temporary workspaces.
