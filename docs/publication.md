# Prepare the repository for public access

Publishing the source does not require a completed v1 release. Keep the experimental status and known limits visible in the [development status](status.md). This checklist records preparation work; unchecked items are not verified.

## Source and documentation

- [ ] Review the final diff, including existing uncommitted changes, before committing anything.
- [ ] Keep active specs, accepted decisions, contributor instructions, license files, and verification inputs in this repository.
- [ ] Verify that a fresh checkout builds and runs checks without the optional private notes checkout.
- [ ] Scan all branches and tags intended for publication for secrets and private information. Rotate any credentials found before handling history cleanup.
- [ ] Review old Actions logs, artifacts, issue discussions, and pull requests for private information.
- [ ] Decide whether existing history can be published. Moving notes out of the working tree does not remove their earlier versions. A history rewrite or a separate public repository needs an explicit decision.
- [ ] Verify licensing and attribution for code, patches, assets, fixtures, and shipped dependencies. Keep `LICENSE`, `NOTICE`, `core/PORTED.md`, and upstream license files.

## GitHub configuration

- [ ] Prepare PR and `main` push checks. General workflows remain manual; security scenarios and the Kiro ACP handshake are the approved automatic exceptions. Review manual-input conditions and platform evidence before expanding automation.
- [ ] Keep untrusted pull-request code separate from provider secrets, signing keys, and write-capable tokens. Keep live provider smoke tests on trusted runs.
- [ ] Use standard GitHub-hosted runners for free public-repository compute. Review artifact retention and storage limits separately.
- [ ] Enable private vulnerability reporting and verify that the reporting route in `SECURITY.md` works.
- [ ] Configure branch protection or rulesets to require review and passing checks on `main`.
- [ ] Change visibility only after the user explicitly authorizes publication, then verify the effective protections and workflow behavior.

GitHub documents [free standard runners](https://docs.github.com/en/actions/concepts/billing-and-usage), [billing and storage](https://docs.github.com/en/billing/concepts/product-billing/github-actions), and [visibility changes](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility). Existing Actions history and logs become public with the repository.

## Verification

Use Node 24 from `.nvmrc`. Run `npm ci`, `npm run native:prepare`, `npm run build:native`, `npm run check`, and the checks required by the final changes under [Contributing](../CONTRIBUTING.md). Run the dependency vulnerability checks separately. Record failures and skipped platform evidence explicitly.

Release signing, notarization, the dogfood gate, and platform acceptance remain release work in [tasks.md](../.kiro/specs/mermaide-ide/tasks.md). Publishing experimental source does not waive those gates or claim that they passed.
