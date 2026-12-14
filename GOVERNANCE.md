# Governance

## Maintainers

| Maintainer | Role |
|---|---|
| Marck England ([@marckengland](https://github.com/marckengland)) | Project lead, release manager, Code of Conduct contact |

## How decisions are made

- The spec in `.kiro/specs/mermaide-ide/` is the source of truth for what Mermaide builds. A change to a requirement is proposed as a pull request against `requirements.md`, with its reasoning in the public `decisions.md` or `design.md`.
- The project lead approves requirement changes, dependency additions, and releases.
- A milestone ships only when its gates pass (design.md, "Milestone gates and dogfooding").

## Recurring duties

| Duty | Owner | Cadence |
|---|---|---|
| Model catalog prices and model lists | Project lead | Weekly review; inspect the catalog manually while scheduled price-watch automation is disabled |
| Code-OSS pin update | Project lead | At least monthly, and within 7 days of an upstream security fix |
| Dependency updates | Project lead | Review bot proposals under the age rule; record manual checks while scheduled scans are disabled |
| Signing-key changes | Two maintainers | On rotation or compromise (see `docs/keys.md` once it exists) |

R50.3 requires two maintainers for signing-key changes. Release signing cannot claim that control until two maintainers and the key-management procedure are in place (task 8.7).

Automatic GitHub Actions triggers are disabled. The recurring duties remain assigned to the project lead; a manual workflow run does not establish that its schedule is active. Task 27.13 tracks restoration, and [the maintainer checklist](docs/maintainer-checklist.md) records the external prerequisites.
