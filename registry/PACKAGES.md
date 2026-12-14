# Registry package submission contract v1

Task 20.1 defines proposals and signed artifacts. Task 20.4 implements the standalone registry tool, independent scans, countersigned artifacts, signed static index and revocations. The selected repository is `marckengland/mermaide-registry` and the selected feed is `https://mermaide.marckengland.com/registry/v1/`. See the [operator guide](../docs/registry.md) for enrollment, key custody and deployment. The task log records live launch evidence separately; this contract does not claim a passing production scan or deployed service.

## Proposal layout

`mermaide publish` targets an explicitly named GitHub `owner/repo`. It reads the default branch's immutable base commit and publisher profile, validates the operator's fork and creates a new `mpkg/<archive-sha256>` branch. It adds:

```text
submissions/<publisher>/<name>/<version>/<archive-sha256>.mpkg
submissions/<publisher>/<name>/<version>/<archive-sha256>.json
```

Submission metadata is canonical JSON:

```json
{
  "format": 1,
  "registry": "owner/repo",
  "archiveDigest": "<64 lowercase hex>",
  "contentDigest": "<64 lowercase hex>",
  "publisher": "example",
  "name": "example-skill",
  "version": "1.0.0",
  "publisherKeyId": "<SHA-256 of DER SPKI>",
  "status": "pending"
}
```

The PR is a request for review. The client does not edit an index, countersign the package, mark a scan passed, award a verified-publisher badge or enable code. It never force-updates an existing branch.

## Publisher namespace profile

The pinned registry commit may contain `publishers/<publisher>.json`:

```json
{
  "format": 1,
  "namespace": "example",
  "keys": [{ "id": "<SHA-256 of DER SPKI>", "key": "<Ed25519 public SPKI PEM>" }]
}
```

For an existing namespace, the client requires the package's public key in that profile. It never replaces an existing profile or silently rotates keys. When the profile is absent, the proposal adds a new one. That is a namespace/key claim requiring registry maintainer review, not established ownership or domain verification. Protected `trust/publishers.json` authorizations now gate registration and rotation independently of the self-proposed profile. The registry maintainer must establish namespace ownership before approving that authorization.

The client reads registration only from the registry commit pinned during preflight. An embedded package public key cannot replace that trusted namespace input. GitHub authorization is also required for writes to the operator's fork and creating the PR. Client requests use the fixed GitHub API with explicit credential references; redirect targets and API-supplied navigation URLs are never used.

## Release gate for task 20.4

The registry must independently inspect the exact proposed bytes, enforce namespace/key authorization and run the R26 supply-chain scan. It must preserve a scan result bound to the exact content digest. Only then may trusted registry CI use `countersignPackage` to add its marketplace statement. The published index must pin the resulting final archive digest, package identity, scan result and trusted key information. Publisher-only proposals cannot enter that index.

Consumers must verify the archive digest, both signatures, namespace, registry and scan/content binding before installing. The public format functions in `core/packages/cli/src/packages/format.ts` distinguish `publisher-integrity-only` inspection from `marketplace-verified` trust. The latter requires independently configured publisher and marketplace keys; keys discovered only inside an archive are insufficient. Running package code and presenting capability approvals remain the plugin-host/Marketplace tasks.

## Interrupted writes

Private client receipts prevent automatically repeating a possibly accepted remote write. Retrying a recorded proposal returns its known PR or an uncertain outcome. If receipts are missing but a content-addressed branch exists, the client refuses to overwrite it. Reconcile with GitHub and retain the receipt; do not delete local evidence to force a retry. Live GitHub behavior and registry release automation need separate authorized execution evidence.
