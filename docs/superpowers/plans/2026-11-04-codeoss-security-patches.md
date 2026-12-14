# Code-OSS security patch proposal

Status: approved and implemented on 2026-11-04. Full macOS verification passed, including actual packaged behavior and original notices. The remaining advisory and platform limits below still apply. The proposal and scratch-resolution evidence below are retained as the approved scope. Scratch lock resolution used `--package-lock-only --ignore-scripts`.

The completed Companion rebuild exposed a separate production dependency problem in the pinned Code-OSS 1.136.2 source. Auditing with development dependencies omitted reports 13 affected desktop package entries and six remote-server entries. Both include the critical [shell-quote command-injection advisory](https://github.com/advisories/GHSA-pqg4-j6r4-53mv). These are dependency entry counts, not distinct advisories or proof of exploitability in Mermaide. The mobile workspace's clean audit does not cover these trees.

## Exact first patch

Use standard npm overrides for the three packages below in Code-OSS's desktop and remote manifests and locks. Change its direct desktop `undici` dependency to the same exact pin, as npm requires direct overrides to match the declared dependency. Preserve Mermaide's root/Core/mobile dependency graphs and the Code-OSS source/Electron pins.

| Package | Desktop lock | Remote lock | Proposed | License |
|---|---|---|---|---|
| shell-quote | 1.10.0 | 1.10.0 | 1.11.0 | MIT |
| ip-address | 10.5.0 | 10.4.0 | 10.7.4 | MIT |
| undici | 7.29.0 | 7.29.0 | 7.30.1 | MIT |

The exact override block is:

```json
{
  "shell-quote": "1.11.0",
  "ip-address": "10.7.4",
  "undici": "7.30.1"
}
```

Published npm metadata checked on 2026-11-04 confirms compatible Node engine ranges. Their release lines began on 2026-09-29, 2026-08-29, and 2026-09-25 respectively; their major versions are older than 60 days. They satisfy the ordinary release-line age gates without a new security-age exception.

## Evidence and tradeoff

Isolated resolution retained every existing package-path version except these three pins in each lock, with no added or removed package paths. Both resolutions used Code-OSS's existing `legacy-peer-deps=true` setting; the initial attempt without it exposed a pre-existing Anthropic development-peer conflict. This proposal does not add a new peer-resolution exception to Mermaide.

The isolated production audit changes the desktop counts to ten affected entries and the remote counts to three, with zero critical entries in both. Existing moderate/high entries still require separate compatibility work. This is a bounded first patch, not a clean desktop security audit.

- The invariant is that known command-injection and patched IP/HTTP-library vulnerabilities must not remain solely because the upstream lock has not advanced.
- The tradeoff is maintaining three exact overrides across Code-OSS rebases. Staying within the installed major versions limits API changes; it does not replace runtime checks.
- Node's built-in Undici is a separate input. Updating the npm package does not patch the bundled Node runtime or close every HTTP-related advisory.

## Work after approval

1. Add the reproducible build patch and exact updated desktop/remote locks. Do not run `npm audit fix` or change unrelated dependency versions.
2. Add regressions for the advisory behavior and verify the existing sandbox/proxy consumers. Generate original notices and compare the final dependency inventory and packaged payload.
3. Run production audits for both trees, `npm run check`, `npm run check:full -- --ide`, strict spec validation, and the packaged smoke suite. Keep the remaining advisories visible under the existing release security work.

## Observed verification

On macOS (local), `npm run check:full -- --ide` passed in 8m 32s: 2,997 Core tests, 144 script tests, all webviews, the IDE rebuild, and packaged smoke checks. The installed desktop/remote copies passed all six advisory regressions. The actual packaged ASAR passed those three behaviors plus its complete original-license check. Host OS keychain loads: zero.

Both installed locks match the approved isolated locks exactly. No unrelated package entries, package paths, Mermaide root lock, or Code-OSS/Electron source pins changed. One independent phase review reported no actionable findings.

Production audits report desktop: ten affected entries (six high, three moderate, one low); remote: three (two high, one low). Both report zero critical entries. Audit commands still exit nonzero because the remaining entries are unresolved. Linux and Windows are unverified; the existing platform and release gates remain open.

No Git publication, paid provider call, account creation, or signing change was performed.
