# Packaged performance

Task 8.4 tracks performance and accessibility evidence for the release. Run the reference benchmark on an unlocked macOS desktop with other builds and verification jobs idle. The benchmark uses the packaged IDE, a disposable workspace and profile, an in-memory keychain and a loopback model endpoint. Its data is deleted after use and is separate from real daily-use records.

## Run the reference gate

Build the IDE with the [normal build commands](../build/README.md), then use Node 24 to run:

```sh
npm run perf:packaged -- --app /path/to/Mermaide.app
```

Omit `--app` to use the configured build cache. The command reports the machine, bundled Node version, Core bundle hash, viewport, measured samples, percentiles and gate results. A missing or invalid measurement or an exceeded budget makes the command fail.

Add `--real-home-startup` to repeat the twenty packaged Core starts with the maintainer's real home-directory discovery context. The workspace, configuration root, Core data, model endpoint and keychain stay isolated, and the same strict 2-second p95 gate applies. The real home directory is never seeded with fixture configuration.

For individual Core and chat measurements without the fresh-window sequence, run `node build/scripts/measure-packaged-performance.mjs`. Use `--release-metrics` for the window sequence and reference budget report, or the `npm run perf:packaged` command to enforce them.

| Metric | Measurement | Reference target |
|---|---|---:|
| Window to Core handshake | Twenty fresh native IDE windows, measuring visible window to healthy Core | p95 < 2,000 ms |
| Core startup | Twenty packaged Core launches, from process start to recorded handshake | p95 < 2,000 ms |
| Model-call overhead | Twenty completed loopback model turns, excluding provider latency | p95 < 50 ms |
| Idle Core CPU | Twelve five-second idle windows after the stream completes | Mean ≤ 1% of one core |
| Idle Core memory | The same twelve idle windows | p95 ≤ 512 MiB |
| Chat scrolling | Twenty trusted wheel events during a streamed reply in a 1,002-message history | p95 ≤ 35 ms |
| Chat draft input | Twenty trusted text-insertion events during the same streamed reply | p95 ≤ 25 ms |

The reference targets are declared in [`perf/budgets.json`](../perf/budgets.json). The public build measures its Core process; combined Core and Graph measurements require the Graph service. The real daily-use gate continues to use its established thresholds and reports unrestricted-workload RSS. See [Dogfooding](dogfood.md) for the 14-day daily-use requirements.

## Alpha.3 reference baseline

On 2026-12-25 the verified alpha.3 archive ran the budget gate on a Mac17,9 with an Apple M5 Pro, 24 GiB memory, macOS 27.0.1 and bundled Node 24.21.0. The Core bundle SHA-256 was `faf4b816e3789bd22fdbfd61331b6102b1b55c4de9a42a0925a3174fbc3cd47d`. The gate exited 1 with one missed budget.

| Metric | Alpha.3 | Target | Result |
|---|---:|---:|---|
| Window to handshake p95 | 1,674 ms | < 2,000 ms | Pass |
| Packaged Core startup p95 | 512.79 ms | < 2,000 ms | Pass |
| Real-home Core startup p95 | 605.21 ms | < 2,000 ms | Pass |
| Model-call overhead p95 | 78.44 ms | < 50 ms | Fail |
| Idle Core CPU mean | 0.097% | ≤ 1% | Pass |
| Idle Core RSS p95 | 260.2 MiB | ≤ 512 MiB | Pass |
| Chat scroll p95 | 25.6 ms | ≤ 35 ms | Pass |
| Chat draft input p95 | 16.7 ms | ≤ 25 ms | Pass |

The workload used twenty measurements for each timing metric and twelve idle windows. No competing Mermaide verification was observed during the reference run. It supplies benchmark evidence for the public build; the daily-use gate evaluates its own live record.

## Beta-readiness follow-up (2026-12-25)

The updated public Core reduces repeated live prompt projections, checks always-included steering at its actual approved read, and reuses the file identity already checked before opening the audit projection. It preserves the live prompt and memory checks at provider admission and dispatch, exact approval and canonical read checks, and audit ownership, append ordering and durable flushes. The token estimator returns the same deterministic counts with less per-character work. The focused regression run passed 101 assertions, including reviewed memory withdrawal after awaited provider admission, denied read policy, source-byte changes, and the audit process tests.

The same reference machine and sample counts were used for two complete candidate runs. The Core bundle SHA-256 was `f0fb538f39e23627b212908255316a135d1b63776acc6f3dceec2fc0e9670312`. Both runs exited 0 with all eight budgets passing.

| Metric | First candidate run | Candidate repeat | Target |
|---|---:|---:|---:|
| Window to handshake p95 | 1,618 ms | 1,636 ms | < 2,000 ms |
| Packaged Core startup p95 | 508.20 ms | 502.24 ms | < 2,000 ms |
| Real-home Core startup p95 | 564.96 ms | 569.37 ms | < 2,000 ms |
| Model-call overhead p95 | 46.95 ms | 44.25 ms | < 50 ms |
| Idle Core CPU mean | 0.153% | 0.152% | ≤ 1% |
| Idle Core RSS p95 | 260.5 MiB | 259.3 MiB | ≤ 512 MiB |
| Chat scroll p95 | 17.0 ms | 24.9 ms | ≤ 35 ms |
| Chat draft input p95 | 13.1 ms | 12.7 ms | ≤ 25 ms |

The daily-use issue DF-0001 remains open because the elevated idle CPU is recorded from an earlier long-running build. The controlled public Core idle measurements pass, and genuine daily-use evidence after switching builds is still required.

The initial full Mac gate had one support-picker fixture failure when opening `config.json`. The fixture correction requires the exact titled picker and its active item and checks that the actual selected resource opens read-only. The full retry passed all 20 steps in 18m 19s, with 4,515 Core tests, 196 script tests, four-theme webview checks and 487 packaged smoke assertions (16 existing Core skips). The rebuilt Core hash matched the two performance reports. The separate security scenario evaluation passed all 44 cases, and the dogfood security corpora passed 390 assertions with two host-specific skips.

## Remaining release verification

Run `npm run test:webviews` for automated accessibility coverage and record manual keyboard and screen-reader results for chat, attention cards, review, Specs and Usage. For each view, confirm the user's choices, active control, status changes and streaming announcements are conveyed by the assistive technology. Record the OS, app revision and assistive technology version. Preserve the normal security and per-package smoke checks when measuring release artifacts.

Reference-runner CI evidence, manual assistive technology evidence, combined Graph measurements and signed-artifact verification remain open under task 8.4.
