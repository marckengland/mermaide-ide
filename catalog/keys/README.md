Public Ed25519 keys (`*.pub.pem`) the Core trusts for the signed catalog feed. The Core
refuses a feed whose signature doesn't match one of these, and skips the feed entirely while
this folder has none. Create a key pair with `node scripts/catalog-build.mjs --keygen <path>`;
commit only the `.pub.pem`, and store the private key as the `MERMAIDE_CATALOG_SIGNING_KEY`
CI secret.
