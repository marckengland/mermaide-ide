# Skill compatibility fixtures

This suite contains public synthetic cases for R32.9–R32.12 and R32.15–R32.16. The cases cover manual invocation, file scope, approval for always-on activation, missing host tools, foreign configuration writes, broad triggers, shell findings, stale copies, and export/import round trips.

Run it with Node 24:

```sh
node evals/skills/run.ts
```

The runner prints JSON and exits with code 1 when a case fails. The normal Vitest suite also runs these cases. Instructions inside fixtures are test data. The runner does not execute them, call a provider, or write outside temporary directories.

These fixtures were authored for Mermaide. They represent the compatibility categories in the public specification. They contain no content from the private 2026-09-26 audit of 61 Claude skills and 17 Kiro skills, and do not establish compatibility with those private collections. Connector property tests cover the supported native export formats in `core/packages/config/test/external-connectors.test.ts`.

On 2026-11-02, a separate read-only assessment checked 52 current Claude skill files and 26 current Kiro skill files. The Claude collection had 27 direct children and 25 nested files. All 26 Kiro files were direct children. All 78 files parsed within the scan limits, with no unreadable or oversized files. The assessment executed no skill instructions and changed no source files.

The current Claude collection had 45 auto, one manual, and six disabled assessments. The Kiro collection had 24 auto and two disabled assessments. Missing tools disabled six Claude skills and two Kiro skills. One Claude skill referenced a missing skill dependency. Claude findings also included two broad-trigger warnings, six body-length warnings, three shell warnings, and two description warnings. Kiro findings included two body-length warnings, one shell warning, and one description warning. These counts describe static compatibility checks, not successful skill executions.

The content-set hashes below are SHA-256 of the JSON-encoded, sorted list of full-file SHA-256 values, including duplicates. They contain no private file names, paths, or contents.

| Current collection | Files | Content-set SHA-256 |
| --- | ---: | --- |
| Claude | 52 | `1fd17eeae2aaf0e17b955047f1bffb0568734efc247c9d85048d18b883587f3c` |
| Kiro | 26 | `864e32de25c0e7364ac5c3b0ce43a0d866c7cc747e507339a64309ef3353c64c` |

The original 61-Claude and 17-Kiro snapshot was unavailable, so the historical audit remains unverified. The current collection has a different split despite the same total count. Public builds and tests depend only on the synthetic fixtures in this repository. Native connector discovery admits direct child skills and reports nested plugin or host-managed sync collections for a separate scoped import.
