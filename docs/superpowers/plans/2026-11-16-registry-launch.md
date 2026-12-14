# Registry launch proposal

The user selected `marckengland/mermaide-registry` and `https://mermaide.marckengland.com/registry/v1/`. This proposal prepares the launch without authorizing Git publication, account changes, CI secrets or DNS writes.

## Exact scope

- Create the separate public `marckengland/mermaide-registry` repository from the verified repository kit. Do not commit or push this Mermaide project's unrelated working-tree changes.
- Publish only the generated registry tool, notices/schema assets, public registry settings, workflow templates, report form, maintainer ownership and empty enrollment/revocation inputs.
- Pin the dedicated public key already recorded in `build/product.json` and the kit. The private key remains outside the source tree in the maintainer's private registry directory. Transfer it only to the separate repository's protected `registry-release` environment secret, after configuring main-branch restrictions and required CODEOWNER review for source/trust/workflow changes. Allow already-authorized scheduled refreshes without per-run environment approval so they can renew the expiring feed. Never print it or add it to Git.
- Protect source/trust/tool changes with maintainer review and reject force updates of `gh-pages`. Enable the prepared credential-free PR scanner, main-branch protected releases and six-hour signed-feed refresh. These runs use GitHub Actions minutes but make no paid model calls or dependency downloads.
- Publish a signed empty initial feed, configure GitHub Pages for the `gh-pages` root and the chosen hostname, prove domain ownership, add the reviewed DNS CNAME, and enforce HTTPS.
- Observe the registry workflow and Pages deployment, then verify the public signed metadata, sequence, revocations and downloaded archive integrity. An empty initial registry has no fabricated package releases or scan results.

## Before state

Read-only checks found no A or CNAME record for `mermaide.marckengland.com`. The linked GitHub account listed no organizations, which prompted the user's choice of the personal repository. No DNS, repository, Actions, Pages or external secret settings have been changed by this task. Recheck the exact repository and DNS state before creating or overwriting anything.

## Recovery

Before the first publication, retain the generated kit and signing-key location privately. Every deployed snapshot has immutable archive hashes, a signed sequence and a signed revocation list. Publication uses the exact prior `gh-pages` head receipt and never forces the ref.

For a later bad deployment, rebuild from reviewed source using the last valid deployment as `--previous`, advance the sequence, retain all revocations, verify the new output and publish against a fresh current-head receipt. The local recovery regression exercises repeated release with the retained revocation list and rejects the old sequence. Never repair an outage by removing a revocation, force-pushing old metadata, overwriting archives or exposing the private key. Downloaded public copies cannot be recalled.

A requested Pages build is not completion. Task 20.4 remains open until the public repository, protected CI and HTTPS feed have observed launch evidence. Linux, Windows, real hostile-submission quality and an external DNS provider remain separate evidence from local macOS tests.

## Prepared artifact and verification

The reviewed kit is `build/output/registry-kit-20261116-reviewed/`. It contains 29 files and no private-key files. Its standalone tool SHA-256 is `5e038f21c4b106c961587d0976db4332fc1f3b96d79d0a591d1b6079f93276eb`. The marketplace public-key ID is `e44452c87fe087c7c781b713d8f06f420e7778062c333b7f78cc5e92d630e2d6`. Public key material is already pinned in the verified IDE build.

The final `MERMAIDE_CHECK_WORKERS=1 npm run check:full -- --ide` passed all configured steps on macOS in 24m 09s: 4,140 Core tests across 729 files with 15 existing skips, all 165 script tests, four-theme webviews, desktop/remote builds and complete packaged verification. OS keychain loads were zero. The passing production source fingerprint is `4e51e9ecb9737a93aa4fe10941cabd152aa4f103e8122dac3cbc255df3305ed3`. A separate standalone verifier checked a local signed sequence-one feed with zero packages and zero revocations. The private key was not included in the kit, project files or logs.

The GitHub CLI is authenticated as `marckengland`; the selected repository returned 404. Cloudflare nameservers host `marckengland.com`. The selected hostname had no A, AAAA or CNAME record and the parent had no CAA restriction when inspected. The proposed DNS record is a DNS-only `mermaide` CNAME to `marckengland.github.io`. Recheck existing state before applying it.

Linux, Windows, paid-provider and OS-keychain checks were not run. Existing upstream Code-OSS advisories remain unchanged. Live GitHub workflow enforcement, protected secret access, Pages/HTTPS delivery and DNS changes still require the approved launch and observed execution. Static scanning remains heuristic; Marketplace UI and installed-version lifecycle remain task 20.5.

## Launch authorization and custody

The user approved this exact launch on 2026-11-16. The separate repository is public and contains only the reviewed 29-file kit. Main requires CODEOWNER approval, including for administrators; `gh-pages` rejects force pushes and deletion. The signing secret is stored only in the main-restricted `registry-release` environment. GitHub verified hostname ownership, and Cloudflare has the exact DNS-only CNAME plus the scoped GitHub ownership TXT record. Existing DNS records were preserved.

The approved CI key custody does not establish R50.3 hardware-backed signing storage or R50.6 two-maintainer key changes. These remain task 8.7 release blockers. A compromised CI signer can publish trusted metadata; recovery requires an explicitly reviewed client trust update. Never treat Git history recovery as a key-compromise fix.

The first CI run independently scanned and signed sequence 1, then correctly returned `pages-configuration-required`. The initial signed snapshot was downloaded from GitHub and verified with the pinned IDE key. HTTPS certificate provisioning and the fully configured release rerun subsequently passed; the evidence below closes the launch gate.

## Observed launch

On 2026-11-16, [release run 43789809498](https://github.com/marckengland/mermaide-registry/actions/runs/43789809498) passed both scan and release without a per-run signing approval. Pages built its exact `b794d773b91a2943bb9988481701911ae5d29a49` commit. GitHub verified the hostname, its DNS health passed, and HTTPS enforcement is enabled. The Pages environment permits only `gh-pages`; the signing environment permits only `main`. Read-back confirmed both branch protections and private vulnerability reporting. The repository has no repository-level secrets; its signing key exists only in the protected environment. All 29 main-branch files match the reviewed manifest.

Public HTTPS downloads of `index.json`, `revocations.json` and `.complete` verified against the IDE-pinned key at sequence 2, with zero packages and zero revocations. The index SHA-256 is `ba2fd3bd99a8aa8ee935b5879bf80ff9a6f867386e40377c4686b246619b2dff`; the revocations SHA-256 is `31e9e9a4a8c398a9ae16633000059735063b25a4c38d2840e313b9069f5d25b8`. The snapshot expires at 2026-11-17 10:03:40 Manila time. The six-hour schedule is enabled; its first timer-triggered invocation has not yet been observed. The first failed bootstrap run is retained as evidence of the enforced Pages setup gate, not counted as a passing release.

The initial GitHub DNS check retained a pre-creation lookup failure. A one-time remove/re-save of the exact Pages domain followed GitHub's documented certificate recovery; account ownership verification and DNS records stayed intact. Certificate issuance later completed and the final run passed. No TLS check was bypassed.

No live third-party package submission or malicious-package PR was published. Static-scanner quality remains bounded and heuristic, and client persistence/UI/installed-version disabling remain task 20.5. Task 8.7 retains hardware-backed and two-maintainer key custody. Linux/Windows application suites, paid-provider calls, OS-keychain tests and hostile same-user filesystem races were not exercised. The Mermaide application working-tree backlog was not bulk-published by this registry launch.
