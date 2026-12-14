# Build and submit a Mermaide package

Task 20.1 provides the manifest, `.mpkg` format and CLI commands. Packing signs local contents. Publishing proposes those contents in a GitHub registry pull request. Neither step installs a package or establishes marketplace approval. The [registry operator guide](registry.md) describes task 20.4’s scan, countersignature and signed-index gate. The [plugin host](plugins.md) executes approved plugins; [Marketplace](marketplace.md) provides the reviewed installation interface.

## Prepare the source

Put `mermaide-package.json` at the package root. The [published schema](../schemas/v1/package.schema.json) supports pearl, skill, agent, command-pack, hook-pack, steering-pack, prompt-pack, connector, model-provider, plugin and theme. Executable kinds `plugin`, `connector` and `model-provider` require `main`.

```json
{
  "manifestVersion": 1,
  "name": "example-skill",
  "publisher": "example",
  "version": "1.0.0",
  "type": "skill",
  "license": "Apache-2.0",
  "engines": { "mermaide": ">=1.0.0 <2" },
  "capabilities": {},
  "files": ["LICENSE", "skills/**"],
  "contributes": { "skills": ["skills/*"] }
}
```

Keep original license text in `LICENSE` or a `LICENSE.<suffix>` file included by `files`. Declare requested capabilities explicitly, even when empty. Filesystem capabilities use `${workspace}`, `${package}` or `${data}` roots. Network entries are host patterns with optional ports, not URLs. Shell entries declare requests; packing does not run them. Secret entries are uppercase names, never values. Contribution paths are package-relative and must refer to captured contents.

`files` is an explicit file/glob allowlist. V1 supports literal components, `*` and `?` within a component, and `**` for whole path components. Brace alternatives, character classes and extglobs are refused; use separate array entries for alternatives. Hidden components require an explicit leading dot. Matching has a shared ten-million-operation budget per validation/capture, so simplify declarations if a complex package exceeds it. The manifest is included automatically and serialized as canonical JSON. Unselected files are not included. Links, hardlinks, special files, traversal, path collisions, private configuration paths and private-key material are refused. `.env`, credential files, key-file extensions, repository metadata and `node_modules` are unsuitable payloads. Bundle executable dependencies into your entry files before packing. That build is your own step; Mermaide does not run package scripts.

The bounded format supports regular files only: at most 1,000 payload files, 8 MiB per file, 64 MiB decoded archive and 32 MiB compressed archive. USTAR name/prefix fields must fit 100/155 UTF-8 bytes. Paths must be canonical NFC, valid UTF-8 and safe on the supported filesystem conventions. Case-colliding names are refused. Oversized packages, archive extensions, directory entries and unusual path spellings need a future format revision.

## Pack without publishing

Use a private Ed25519 PKCS#8 PEM key outside the package root. On macOS/Linux, its permissions must exclude group/other access; keep it outside source control. This command does not create or register a publisher key:

```sh
mermaide pack ./example-skill \
  --out ./example-skill-1.0.0.mpkg \
  --key-file /private/path/publisher.pem \
  --json
```

Packing refuses an existing output path. Output creation runs relative to the admitted directory inode, so replacing a parent cannot redirect the signed artifact. It does not start Core, install dependencies, run package code or contact a service. Capture retains one admitted root identity across declaration and payload reads, checks directory/file identities, rechecks opened sizes before allocation and rejects changed manifests. No-follow reads cannot follow a substituted source file. Keep the source stable while packing. Repeating capture with the same file bytes, executable bits, manifest and key produces the same archive under the same compression implementation.

The result is **publisher-signed**, with an archive SHA-256. Its embedded public key proves signature integrity; it does not prove who owns that publisher namespace. Marketplace verification requires independent trusted keys and a separate passed-scan statement. This task does not install an archive.

## Review and submit a registry proposal

Preview first. Preview resolves no credential and makes no network request:

```sh
mermaide publish ./example-skill-1.0.0.mpkg \
  --registry owner/registry \
  --dry-run --json
```

Review the registry, archive digest, package identity, requested capabilities and proposed paths. To submit exactly those bytes, use the returned digest:

```sh
mermaide publish ./example-skill-1.0.0.mpkg \
  --registry owner/registry \
  --confirm <archive-sha256> \
  --token-ref env:GH_TOKEN --json
```

Omitting `--confirm` also produces a preview. A wrong digest fails before credential lookup or network access. `--dry-run` and `--confirm` cannot be combined. Commands return 0 on successful packing, preview or PR submission; failures and uncertain publication return 1. Invalid CLI syntax returns the CLI's usage error.

A token reference names an existing keychain entry. `env:GH_TOKEN` falls back to the process environment when that keychain entry is absent; a locked/unavailable keychain is an error. References beginning `registry:` use the keychain only. Never pass the token value as an argument. GitHub permissions must cover repository reads, creating/using your fork, writing the proposal branch and opening a PR. Mermaide neither logs in nor creates a token for you.

The client uses only `https://api.github.com`, through audited Egress, with redirects refused and bounded responses. It pins the registry's base commit before reading publisher registration. A known namespace must contain this signing key. A new namespace/key is proposed for maintainer approval. The client validates fork ownership and refuses to overwrite an existing publication branch. It adds the archive and submission metadata, then opens a PR. It never writes the release index, runs a scan or claims that a submitted version is listed. See the [registry submission contract](../registry/PACKAGES.md).

## Recover uncertain publication

Before its first remote write, publishing synchronizes the private data-directory ancestry and claims a file-synchronized receipt under `data/packages/publications/`. Receipts retain only the registry, digests, ownership ID, outcome and PR URL. They contain no token, private key or package bytes. They are not currently part of portable Storage exports.

A repeated archive/registry pair returns its recorded result without another write. An interrupted `sending` claim is shown as **uncertain**, including after restart. Keep the receipt and inspect GitHub before any manual recovery. Mermaide does not retry an uncertain fork/blob/commit/ref/PR write, force-update a branch or automatically clear that receipt. A branch already present without a matching receipt also requires inspection. This is conservative duplicate prevention, not a distributed exactly-once guarantee.

## Format and trust reference

`.mpkg` is a Zstandard frame containing canonical regular-file USTAR entries:

- `package/mermaide-package.json` and the allowed payload files.
- `.mermaide/publisher.json`, containing a canonical Ed25519 SPKI public key and a DSSE envelope.
- `.mermaide/marketplace.json`, present only after a separate marketplace countersignature.

Headers have uid/gid/mtime zero and mode 0644 or 0755. Header fields, zero padding and the two-block end marker are checked strictly. There are no archive links, directory entries, PAX extensions, duplicate names, file/ancestor conflicts, unknown metadata members or trailing tar data. The decoder requires complete consumption of exactly one Zstandard frame; raw junk, skippable frames and extra frames are rejected.

The publisher payload has `format: 1`, publisher, name, version and the sorted file inventory. Each entry binds path, byte length, SHA-256 and executable bit, including the manifest and license. Its type is `application/vnd.mermaide.package.v1+json`. The marketplace payload type is `application/vnd.mermaide.package-marketplace.v1+json`; it binds the registry, content digest, exact publisher envelope digest and scan subject/status/scanner/version/time. A scan must say `passed` and name the same content digest. The marketplace signer is responsible for actually performing that scan; supplying its private key is a trusted CI operation, not an available end-user command.

Signatures use [DSSE v1.0.2](https://github.com/secure-systems-lab/dsse/blob/v1.0.2/protocol.md) pre-authentication encoding and Node's Ed25519 implementation. JSON objects sort keys by JavaScript string order; arrays retain order, with minimal `JSON.stringify` scalar encoding and no added whitespace. Signed payload bytes are verified before parsing. SHA-256 identities use lowercase hex; public-key IDs hash DER SPKI bytes. A DSSE key ID only selects a candidate trusted key. It cannot establish trust. Verification requires the separately supplied namespace publisher key and registry marketplace key, and rejects reuse of one key for both roles. The archive digest in a registry submission/index binds the compressed representation; signatures bind logical contents.

Local verification uses disposable keys and fake GitHub peers. It establishes no live registry deployment, namespace approval, actual publication, production scanner result, hardware-key support or Windows/Linux execution evidence.

Verification covers real process death and the ordering of directory/file synchronization calls. It does not establish hardware power-cut recovery or guarantees against the owner removing/replacing receipt storage. Keep the receipt directory private and retain it for reconciliation.

The [Core plugin host](plugins.md) executes fully verified packages after an exact capability review. Use the [public SDKs](plugins.md#author-a-core-plugin) for authoring, the [registry guide](registry.md) for scan/sign/publication, and [Marketplace](marketplace.md) for reviewed installation.
