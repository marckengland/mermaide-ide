# Local checks and GitHub Actions

The four existing workflows remain `workflow_dispatch` only. They run from the Actions tab or with `gh workflow run <file> --ref <branch>`. The approved `security-scenarios.yml` exception configures filtered PR runs and a nightly credential-free attack suite. Remote execution remains unverified until the workflow is published and observed. Automatic triggers for the other workflows have not been restored.

## Local verification

`npm ci` runs `scripts/install-hooks.mjs`, which sets `core.hooksPath` to `.githooks`. The pre-push hook checks DCO sign-offs, then runs `npm run check`, or `npm run check:full` when updating `main`. A failed check stops the push.

The hook never starts the optional Docker Linux checks or Windows VM checks. Use [Contributing](../CONTRIBUTING.md) for the complete command list and [.kiro/steering/verification.md](../.kiro/steering/verification.md) for evidence rules.

Check hook installation with `git config --get core.hooksPath`. Agents may bypass the hook only with explicit user authorization; both `SKIP_CHECKS=1` and `git push --no-verify` also bypass the DCO check.

## Runner configuration

| Workflow | Configured runners | Current trigger |
|---|---|---|
| `ci.yml` | `ubuntu-24.04`, `macos-15`, `windows-2025` | Manual, with a platform input |
| `build-ide.yml` | `ubuntu-24.04`, `macos-15`, `windows-2022` | Manual |
| `nightly-security.yml` | `ubuntu-24.04` | Manual; the name does not mean a schedule is active |
| `upstream-update.yml` | `ubuntu-24.04` | Manual |
| `security-scenarios.yml` | `ubuntu-24.04` | Configured for relevant PRs, nightly at 18:17 UTC, and manual runs |

These are standard GitHub-hosted runner labels. Standard runner compute is free for public repositories; larger runners remain paid. Artifact and cache storage have separate limits. Provider API requests, release certificates, and external services are not covered by free runner compute. See [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), checked 2026-11-02.

## Restore automatic checks

Task 27.13 tracks restoration. Before enabling PR and push triggers, update job conditions that require `github.event_name == 'workflow_dispatch'` and the platform matrix that reads `inputs.platforms`. Adding triggers alone does not make those jobs work for other events.

Keep normal checks usable without provider credentials. Live provider smoke tests belong on trusted manual or scheduled runs. Do not expose secrets or write-capable tokens to untrusted pull-request code.

Use standard runners, review artifact retention, and verify the account's effective spending settings before enabling paid resources. See the [publication checklist](publication.md) and [maintainer checklist](maintainer-checklist.md). Historical private-repository cost estimates are maintained separately and are not current billing guidance.
