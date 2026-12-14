# Edit regression gate

Run `npm run eval:edit -- --gate` to replay the fixed corpus against the production edit engine. Add `--json` for a machine-readable report. The command runs inside `npm run check`, the manual CI workflow, and the packaging command before it removes or writes release archives.

The initial pre-v1 baseline contains 34 deterministic cases: 25 upstream Codex patch scenarios, one Mermaide atomic-failure scenario, and eight search/replace cases. All 34 pass. This measures edit application on fixed inputs; it does not measure live-model edit quality.

`baseline.json` records the corpus hash, case count, and first-pass rate. The gate rejects failed cases, any rate decrease, malformed baselines, and an unreviewed corpus change. There is no automatic baseline refresh. Review fixture and baseline changes together. The current baseline is an initial corpus reference, not evidence of a published release.

## Fixture provenance

The files in `fixtures/codex/scenarios/` come from `codex-rs/apply-patch/tests/fixtures/scenarios/` in [openai/codex at e72da2b53805894878023d01949a25a082e0a5cb](https://github.com/openai/codex/tree/e72da2b53805894878023d01949a25a082e0a5cb/codex-rs/apply-patch/tests/fixtures/scenarios). Their 82 file blobs retain the upstream bytes. The upstream Apache-2.0 license and notice are stored beside them.

Codex scenario 015 records partial writes after a later failure. Its upstream expected files remain intact in the corpus, but Mermaide requires refusal with unchanged inputs under R33.8, R33.13, and R33.14. The additional `atomic-second-hunk.json` case checks another later-hunk failure. The patch parser is authored TypeScript; this fixture import does not copy the Rust parser.

`fixtures/search-replace.json` covers exact, trimmed, whitespace, and indentation matches, ambiguity, explicit replacement of all matches, missing text, and Unicode. Broader filesystem, stale-read, diagnostics, rollback, and policy checks live in `core/packages/tools/test/` and the real-Core integration tests.

The pure corpus runner cannot prove process-crash recovery or atomic visibility to external filesystem readers. Runtime write-failure rollback and preservation of concurrent foreign edits have separate integration coverage. Linux and Windows remain unverified.
