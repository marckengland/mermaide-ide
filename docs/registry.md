# Operate the git-index registry

Task 20.4 provides a standalone registry tool and the public [marckengland/mermaide-registry repository](https://github.com/marckengland/mermaide-registry). The live [signed index](https://mermaide.marckengland.com/registry/v1/index.json) and [revocation list](https://mermaide.marckengland.com/registry/v1/revocations.json) are served over enforced HTTPS. On 2026-11-16, the protected workflow and exact Pages build passed, and public downloads verified with the IDE-pinned key at sequence 2. The initial feed has zero packages and zero revocations. See the task's status for verification limits.

## Build the repository kit

Use Node 24 and the existing project dependencies:

```sh
npm run registry:build -- --output /absolute/path/to/new-registry-kit
```

The output must be new. It includes the standalone tool, the schema assets, dependency notices, public marketplace key, workflow templates, reporting form and empty publisher/revocation inputs. Building performs no publication and includes no private key. Keep the root `registry.json` marketplace key equal to the public key in Mermaide's `build/product.json` under `mermaideRegistry`. Public-key fields accept only canonical Ed25519 public SPKI PEMs; private PEMs and trailing material are rejected.

The initial launch uses a dedicated Ed25519 key in the main-restricted `registry-release` environment, with its private backup outside the checkout. This user-approved custody does not establish hardware-backed storage or a two-maintainer key ceremony; task 8.7 retains R50.3 and R50.6 as release obligations. Do not rotate the pinned key as an outage repair.

Before hosting submissions, protect the default branch, require code-owner review, restrict the `registry-release` environment to `main`, and configure its signing secret. Source, trust and workflow changes require CODEOWNER review before reaching `main`, including for administrators. A sole CODEOWNER cannot approve a pull request they authored; maintainer-authored changes need another authorized CODEOWNER, or a different trusted author with the existing owner's review. Do not bypass review or force-push as a workaround. The authorized six-hour refresh must run without a per-run environment review so it can renew the 24-hour feed unattended. If the operator chooses per-run review instead, monitor pending approvals and accept that an unattended feed can expire. Do not expose signing keys to PR jobs. Review the generated tool and workflows as code; package proposals may only add `.mpkg` data, its metadata and a namespace profile. Existing namespace enrollment comes from protected `trust/publishers.json`, independently of the proposal.

The standalone entry is a trusted maintainer/CI process with injected HTTP and DNS ports. Future Core integrations must supply audited Egress ports; do not import the standalone network entry into agent Core. The existing Core network-boundary regression passed.

The registry uses the existing package DSSE/Ed25519 format. Index and revocation envelopes use separate payload types and bind the registry, sequence, publication time and expiration. Consumers require an independently configured marketplace public key, a non-expired snapshot and a persisted minimum accepted sequence. A received signed index supplies registry-approved namespace keys; archive-embedded keys alone never establish trust.

## Scan without a signing key

```sh
node registry-tool.mjs scan --source /absolute/path/to/registry-checkout
```

A complete passing result is required for every newly admitted version. A previously verified immutable version that is being revoked, or is already revoked, can remain in the signed revocation history even when a fresh malware query blocks it. Its current blocked findings remain visible; they are not relabeled as a passing scan. New unsafe versions cannot use this exception. The scanner verifies package signatures and inventory, checks protected namespace keys and inspects text for injection, hidden Unicode, secrets, suspicious shell behavior and undeclared runtime interfaces. It queries OSV for exact npm dependencies and declared registry-based MCP launches. Queries use fixed HTTPS endpoints, deny redirects and have response/time limits. Unavailable checks, non-exact dependency versions, binary/uninspectable data and computed destinations prevent a passing scan.

The scan never executes package code, lifecycle scripts, dependency installation or shell commands. Findings omit secret values and source excerpts. Static recognition is heuristic; obfuscated behavior can escape rule matching. Runtime policy and capability prompts remain required, and maintainers still review submissions. Text limits are inherited from the configuration scanner: 1 MiB per file and 10 MiB total. Repository submission bytes and deployed archives are each bounded at 128 MiB; a snapshot has at most 1,000 versions.

## Create and verify a deployment

Keep the signing key outside the checkout in a private regular file with mode `0600`, or provide its value through the protected CI environment. Pass the file path or environment variable name, never the key itself:

```sh
node registry-tool.mjs release --source /absolute/path/to/checkout --output /absolute/path/to/new-site --key-file /private/path/marketplace.pem
node registry-tool.mjs verify --source /absolute/path/to/checkout --site /absolute/path/to/new-site --minimum-sequence 1
```

For later releases, add `--previous /absolute/path/to/last-valid-site`. The signer independently rescans current submission bytes, preserves each previously published archive and refuses replacing a version. Serialized index/revocation files are each bounded at 4 MiB. Total deployed archive bytes are checked before creating output; all files are read back and verified before the completion marker is written. The output contains `index.json`, `revocations.json`, immutable `packages/<sha256>.mpkg` archives and a completion marker written last. Existing outputs and source files are preserved. The deployment expires after 24 hours, so the proposed registry workflow refreshes it every six hours. A failed refresh must not make an expired feed appear current.

The verifier checks the signed index/revocation pair, expiry and minimum sequence, every archive digest, both package signatures and the approved scan/content binding. Active results omit revoked versions; the complete revocation list is also used by the [Marketplace installed-version lifecycle](marketplace.md).

## Publish through GitHub Pages

The prepared workflow reads the current `gh-pages` commit before signing and records it in a private receipt. Publication creates Git objects for the signed site, preserves unrelated paths, updates only `gh-pages` without a force update and rejects a concurrent branch change. It retains immutable archives and all previous revocations. A failed or interrupted remote write requires reconciliation before another attempt.

Set Pages to the `gh-pages` branch and root directory. Configure `mermaide.marckengland.com`, verify domain ownership through the GitHub account settings and add its DNS CNAME to `marckengland.github.io`. Enforce HTTPS after the certificate is issued. A `CNAME` file alone does not configure the Pages account. Do not change an existing domain binding or DNS record without reviewing its current owner and content.

The workflow explicitly requests the Pages build after publishing. A requested or queued build is not proof of deployment. Confirm the exact build commit and fetch the public HTTPS `index.json`, `revocations.json` and every listed archive before marking launch complete. An empty initial feed has no package archive to fetch. Validate them with the same pinned key and sequence used in the local verification.

The workflow templates are kept outside this project's active `.github/workflows/` directory. This project retains its existing manual/security/ACP trigger policy. Publishing the separate registry workflows enables PR scans, main-branch releases and six-hour refreshes only with explicit launch approval.

## Register publishers and handle reports

Enrolled namespace keys are maintainer-approved entries in `trust/publishers.json`. Public profiles in `publishers/<namespace>.json` retain the package CLI v1 format. Do not merge a new namespace's self-proposed key as proof of ownership. Establish the maintainer's authorization first; key rotation requires another reviewed enrollment change.

For a domain badge, add `domain` to the protected namespace authorization and publish the exact TXT proof shown in the generated repository README. The proof includes the registry repository, namespace and public key ID. Missing, mismatched, oversized or failed DNS responses leave the publisher unverified. Proofs expire after 24 hours and are refreshed during release.

The generated report form collects the package identity and a safe reason. Enable private vulnerability reporting before inviting sensitive security reports. The operator investigates and adds a revocation request with an exact identity and public reason. Revocations are signed, append-only across releases, and cannot be erased by editing the source request file. [Marketplace](marketplace.md) checks installed packages against signed revocations and enforces its admission rules.

## Recover without restoring a revoked version

Use the last valid signed deployment as the next release's `--previous`. Rebuild a new deployment from reviewed source and increment the sequence. Preserve every signed revocation and immutable version. Verify the output, then publish against the current branch-head receipt. Repeating publication against a changed receipt fails, rather than silently replacing newer state.

Do not force-push an old deployment, reuse a sequence, replace the key or remove a signed revocation to repair an outage. A Git revert does not recall public package archives. If a version is harmful, revoke it and publish a new sequence. If the root key is compromised, stop publication and arrange an explicitly reviewed client trust update; automated root-key rotation is not implemented here.

Protocol and CI references: [DSSE](https://github.com/secure-systems-lab/dsse), [GitHub workflow security](https://docs.github.com/en/actions/reference/security/secure-use), [Pages publishing sources](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site), and [the Pages build API](https://docs.github.com/en/rest/pages/pages#request-a-github-pages-build).

## Verification limits

The task 20.4 macOS gate covered the Core, scripts, four-theme webviews, desktop/remote builds and packaged app. The deployed registry additionally ran its real scan/sign/publish workflow on a GitHub Ubuntu runner; that is registry-specific evidence, not a Linux application-suite pass. Linux and Windows application suites, paid-provider smoke and OS-keychain tests were not run because verification targeted macOS, local model fakes and memory credentials. Hostile same-user filesystem races were not probed. This registry work did not remediate upstream Code-OSS advisories; see [current status](status.md) for the recorded audit scope.

At the November 16 launch, the initial feed was empty. Live third-party enrollment, malicious-package PR quality and the first timer-triggered refresh were not observed during that verification. Local regressions cover package authorization, scan failures, revocation preservation, DNS failures, output bounds and rollback rejection. Rule scanning is heuristic and still requires runtime capability enforcement. The verifier accepts a caller's minimum sequence. [Marketplace](marketplace.md) supplies persistent consumer state, installation review and installed-version disabling. Key custody was checked by the implementer, not an independent key ceremony; task 8.7 owns hardware-backed signing and two-maintainer key changes.

## IDE installation and revocation

The [Marketplace view](marketplace.md) combines this signed feed with editor extensions from Open VSX. Core persists the accepted sequence, immutable archive identities and installation approvals. A successful refresh withdraws matching revoked versions before returning; an uncertain state update blocks activation. The webview never receives signing keys or chooses download destinations.
