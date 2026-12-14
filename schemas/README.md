# schemas

JSON Schemas (draft 2020-12) for every `.mermaide/` file format (Requirement 43.4). Each schema's `$id` is `urn:mermaide:schema:v1:<name>`. It will become an https URL once Mermaide has its own domain.

| Schema | Validates |
|---|---|
| `steering` | Front-matter of `steering/*.md` |
| `hooks` | `hooks/*.json` (the same v1 format as Kiro's) |
| `agent` | Front-matter of `agents/*.md` |
| `skill` | Front-matter of `SKILL.md` (the open Agent Skills format) |
| `command` | Front-matter of `commands/*.md` |
| `pearl` | Front-matter of `pearls/*/PEARL.md` |
| `package` | `mermaide-package.json` (all eleven package kinds, explicit capabilities and optional packing allowlist) |
| `research` | `settings/research.yaml` (search provider and optional local rendering) |
| `mcp` | `settings/mcp.json` and a pearl's `mcp.json` |
| `permissions` | `permissions.yaml` |
| `models` | `models.yaml` and `catalog/models/*.yaml` |
| `connectors` | `connectors.yaml` |
| `spec` | `specs/*/spec.json` |
| `project` | `project.json` |
| `lock` | `lock.json` |
| `defs` | Shared types |
| `prompt-manifest` | `prompts/manifest.yaml` in this repository (the prompt library, Requirement 18), not a `.mermaide/` file |

## Versions

`versions.mjs` says where each format keeps its schema version and what a file without one is (Requirement 52.1):

- Mermaide's own formats (`permissions`, `models`, `connectors`, `spec`, `project`, `lock`) have `version: 1`; hooks have `"v1"`, as Kiro writes it. A file without one is a legacy (v0) file.
- The new `research` format requires `version: 1` and has no legacy format to migrate; a missing version is invalid.
- Formats shared with other tools read a missing version as 1, so their files stay theirs: Markdown front-matter (`steering`, `agent`, `command`, `pearl`), `mcp.json` (Kiro's schema), and `mermaide-package.json` (`manifestVersion`). `SKILL.md` follows the open Agent Skills format, which has no schema version, and is always read as 1.

The config compiler migrates an older file when it loads it, writing `<file>.bak-v<N>` first and logging the changes; the migrators are in `core/packages/config/src/migrations/` (`v0-to-v1.ts`), with fixtures in `core/packages/config/test/fixtures/migrations/`. A file from a newer Mermaide loads read-only, as far as this build's schema understands it, with a config problem, and nothing rewrites it.

## Use

```sh
npm run validate:config -- path/to/.mermaide   # validate a config folder
npm run schemas:build                          # build the publishable bundle into build/output/schemas/v1/
```

`validate.mjs` is the module that the config compiler uses.

Task 20.1 packing requires an explicit `files` allowlist, included license text and captured contribution/entry files. The manifest schema still treats a missing `manifestVersion` as 1. See [package commands and signed format](../docs/packages.md). Signature verification does not replace schema validation, namespace authorization or marketplace scanning.
