# evals

The prompt, spec, and edit suites run inside `npm run check`:

- `prompts/` (R18.3): 40 scripted tasks (fixture workspace, prompt, scripted transcript) on the real engine, policy, and prompt library, with no network. `npm run eval:prompts` writes `prompts/baseline.json`; `-- --diff` compares against it (in `npm run check`). Run the comparison first and investigate regressions. Regenerate the baseline only for an intentional prompt behavior change, then review the diff; do not rebaseline merely to make a failing check pass.
- `spec/`: the spec lint on fixtures and this repo's spec (`npm run eval:spec`; `-- --strict` fails on its findings).

- `edit/` (R33.6, R33.11): 34 fixed edit cases with a reviewed corpus hash and first-pass baseline. `npm run eval:edit -- --gate` rejects failed cases and any rate decrease. Packaging runs the same gate before producing archives. See the [edit gate reference](edit/README.md).

The [compaction comparison](compaction/README.md) and skill fixtures provide focused deterministic evidence outside the aggregate eval commands. The [security scenarios](security/README.md) run through the normal Core suite and `npm run eval:security`; router bake-offs remain planned.
