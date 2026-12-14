# catalog

Mermaide's model catalog (`models/*.yaml`, one file per provider) and role presets (`presets/*.yaml`). Requirements 12.3 and 43.6, task 2.3.

- `npm run catalog:build` validates every file against `schemas/v1/models.schema.json`, merges them, and writes `dist/catalog.json` and `dist/presets.json`. With `MERMAIDE_CATALOG_SIGNING_KEY` set (an Ed25519 PEM private key), it also writes `dist/catalog.json.sig`.
- `npm run catalog:check` runs the same checks without writing.
- `npm run catalog:import` is the maintainer's import from models.dev. Hand edits win, except for price, context window, and output limit.
- `keys/` holds the public keys the Core trusts for the signed feed (`*.pub.pem`). Private keys are never committed.

The IDE build bundles `dist/` into each release. Publishing the signed feed to a URL waits on a Mermaide domain; until then the Core uses the bundled catalog plus the user's `~/.mermaide/models.yaml`, and a feed only when `MERMAIDE_CATALOG_FEED_URL` is set.
