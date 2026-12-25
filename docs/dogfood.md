# Dogfooding the Mermaide build

After M2, the maintainer does their own day-to-day work in the Mermaide build (design.md, "Milestone gates and dogfooding"; task 3.10). The gate passes when these hold for 14 consecutive days of daily use:

| Gate | Target | Source |
|---|---|---|
| Crash-free sessions | ≥ 99.5% over the rolling 14 days | design.md milestone table |
| Core startup (process start to handshake) | p95 < 2 s | R41.3, `perf/budgets.json` |
| Overhead per model call | p95 < 50 ms | R41.4, `perf/budgets.json` |
| Idle CPU | mean ≤ 1% of one core | R41.6, `perf/budgets.json` (our reading of "close to no CPU") |
| Idle memory (RSS) | reported for unrestricted daily use; the separate reference fixture has a 512 MiB p95 target | R41.6, R41.9 |
| Security scenarios so far | 100% pass | the sandbox escape corpus, the policy property tests, the redaction corpus (`scripts/lib/security-suites.mjs`) |
| Issue log | every fixed issue has a regression test; no open blocker | `docs/dogfood/issues.yaml` |

## 1. Switch to the Mermaide build

The public [alpha.4 dogfood preview](https://github.com/marckengland/mermaide-ide/releases/tag/v0.1.0-alpha.4) is the performance-readiness build. The release notes record the verified unsigned desktop archives. Use a real daily-work workspace and leave recording enabled. Synthetic benchmarks and isolated smoke runs use disposable data and cannot supply the 14-day streak. The [packaged performance guide](performance.md) covers the separate reference gate.

The gate attributes a session to the day on which it starts. Open a real work session each day and close workbench windows normally after finishing your work. Keep the existing local record when upgrading so the gate retains its observed history. An existing long-running Core should finish its work before the next build opens the workspace.

1. Build it: `npm ci && npm run build:ide` (Node 24, see `.nvmrc`). The app lands in `~/.cache/mermaide-build/VSCode-<platform>-<arch>/` (or under `$MERMAIDE_BUILD_ROOT`); `npm run package:ide` zips it.
2. Use it as your only editor for real work: open your projects in it, and run agent sessions from its chat.
3. Keep it current: rebuild from `main` when a fix lands, so the record reflects the code you're gating.
4. Don't turn off `mermaide.dogfood.record` (on by default), and don't set `MERMAIDE_DOGFOOD=0` in the environment.

## 2. What's recorded, and where

Everything stays on this machine, in the Agent Core's data folder: `~/.mermaide/data`, or `$MERMAIDE_CORE_DATA_DIR` if it's set. Nothing is sent anywhere. Records older than 90 days are pruned when a Core starts.

- `dogfood.db` (SQLite, written by the Core):
  - `core_run`: one row per Core process, with the window's session id. A clean stop marks it `clean`. An uncaught error marks it `crashed` before the process exits. A Core that was killed or died without shutting down still reads `running`, and the next Core to start (the bridge restarts it with backoff) finds its run lock free and marks it `crashed`.
  - `reliability_event`: turns that failed from an internal error (`Internal error: …`), the engine's `runtime.error` and `runtime.store_failure` events, and, for context only, turns that failed from provider or user errors (`turn_external_error`, not counted). Messages go through the secret redactor and are cut to 500 characters.
  - `perf_sample`: `startup_ms` per Core start, `model_overhead_ms` per model call (the model step's wall time minus the provider's part; hooks never run inside it), and `idle_cpu_pct` and `rss_mb` for each idle minute (no engine event and no running turn). The sampler is the one timer the record adds to an idle Core: once a minute (`MERMAIDE_DOGFOOD_SAMPLE_MS`), one small commit.
- `dogfood/ide.jsonl` (JSON lines, written by the extension host): `window_start` and `window_end`, `core_exit` when the Core exited without being asked to, `core_failed` when the bridge gave up on it, and `extension_error` for uncaught errors from Mermaide's extension code.

A session is one IDE window's life, every Core it started included, or one Core run started without the IDE. It's crash-free only if nothing went wrong inside Mermaide during it: no crash, unclean exit, or unexpected restart, no internal turn failure, no extension error. That's stricter than the usual definition, which ignores handled errors.

A day "held" when it was used and, over the 14 days ending that day, the crash-free rate and each perf budget with samples held. A day without use breaks the streak. Today doesn't count against you until it has sessions.

## 3. Log every issue, with its regression test

Each issue you hit goes into `docs/dogfood/issues.yaml` (schema: `docs/dogfood/issues.schema.json`) the day you find it:

```yaml
issues:
  - id: DF-0001            # next free number, never reused
    date: 2026-10-01
    severity: major        # blocker (lost work, a security hole, or the build unusable) | major | minor
    status: open           # open | fixed | wontfix
    security: false
    title: The chat loses a steer sent during an approval wait
    description: Repro, what you expected, what happened.
    regressionTests: []
```

To close it, write a test that fails without the fix, then set `status: fixed`, `fixed: <date>`, and name the test as `path` or `path::test name`:

```yaml
    regressionTests:       # for example:
      - core/packages/engine/test/session-controls.test.ts::keeps a steer sent while an approval is pending
```

`npm run dogfood:issues` (part of `npm run check`) fails when a fixed issue names no test, a path that doesn't exist or isn't a test file, or a test name the file doesn't contain. A fixed security issue (`security: true`) needs a test in one of the security corpora or under `evals/security/` (R51.4). An open blocker fails the gate.

## 4. Check the gate

From the repository:

```sh
npm run dogfood:gate                   # the full gate: the record, the issue log, and the security corpora
npm run dogfood:gate -- --json         # the same as JSON
npm run dogfood:gate -- --skip-security --data-dir /some/other/data
```

It prints PASS, FAIL, PENDING, or NOT RUN per gate, a table of the window's days, and the sessions that weren't crash-free with why. Exit code 0 means the gate passed, 1 that a gate failed or didn't run, and 2 that nothing failed yet but more data is needed.

Without the repository, `Mermaide: Show Dogfood Report` in the command palette (or `mermaide dogfood` with the bundled Core) shows the same report from the local record. The security corpora and the issue log need the repository, so they show as NOT RUN there.
