# Maintainer checklist

This checklist describes project duties and release prerequisites. It does not record the state of a particular maintainer's machine or account. Use the [task log](../.kiro/specs/mermaide-ide/tasks.md) for implementation evidence and the [publication checklist](publication.md) before making the source public.

## Development verification

- Select Node 24 from `.nvmrc` before installing dependencies with `npm ci`.
- Verify that `git config --get core.hooksPath` prints `.githooks` after installation.
- Run `npm run check` before calling a task complete. Run `npm run check:full` for platform-sensitive implementation changes.
- Keep the [dependency inventory](dependencies.md) current through `npm run deps:inventory` and review dependency and upstream updates under Requirement 46.
- Gather real-use evidence for task 3.10 using the [dogfood guide](dogfood.md). Record issues in `docs/dogfood/issues.yaml`; fixed issues need regression tests. Run `npm run dogfood:gate` for the gate result.
- Run `npm run perf:packaged` on a quiet reference Mac and keep the resulting report with the release evidence. Use the [packaged performance guide](performance.md) for the real-home probe and the remaining task 8.4 checks.
- Record Linux and Windows gaps under the Platform backlog. The [Windows arm64 VM guide](windows-vm.md) does not establish Windows x64 support.

## Source publication and CI

- Complete the [publication checklist](publication.md), including history review, attribution, private vulnerability reporting, and branch protections.
- Restore general automatic checks deliberately. The four maintenance workflows remain manual; the approved credential-free security-scenarios workflow is configured for filtered PRs and nightly runs. Publication and observed remote runs are still required. Updating other triggers also requires reviewing manual-input conditions and the platform matrix.
- Use the [CI guide](ci-and-costs.md) for the runner and cost boundary. Keep provider smoke tests and signing jobs separate from untrusted pull-request code.

## Release prerequisites

- Complete the [release blockers](../.kiro/specs/mermaide-ide/tasks.md#release-blockers-and-priority-conflicts), required platform verification, and the dogfood gate. Public source access does not establish release readiness.
- Provision the publication endpoints for schemas, the catalog, registries, and update feeds required by tasks 1.7 and 8.5.
- Set up catalog verification keys according to [catalog/keys/README.md](../catalog/keys/README.md). Publish public keys only; keep private signing material out of both source and notes repositories.
- Complete task 8.7's HSM or KMS storage, two-maintainer signing-key procedure, and rotation and revocation documentation before claiming those controls.
- Complete task 8.1's platform signing and notarization requirements before distributing signed releases. Required accounts and certificates are release prerequisites, not prerequisites for publishing experimental source.

Personal setup records and session checklists belong in the optional private notes checkout. Accepted procedures and prerequisites remain public here.
