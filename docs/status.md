# Development status

As of **2026-12-26**, Mermaide is pre-v1 and experimental. [v0.1.0-alpha.4](https://github.com/marckengland/mermaide-ide/releases/tag/v0.1.0-alpha.4) ships verified unsigned archives for macOS arm64, Linux x64 and Windows x64. Beta readiness remains in progress.

The [task log](../.kiro/specs/mermaide-ide/tasks.md) is the delivery record. It keeps dependencies, per-task check results and platform gaps. This page summarizes that record; it does not replace it or turn historical checks into new evidence.

## Implemented within the recorded local scope

| Area | Delivered behavior | Guide |
|---|---|---|
| Core and IDE foundation | Authenticated Core, extension, native builds and packaged checks | [Architecture](architecture.md), [build](../build/README.md) |
| Models and usage | Provider catalog, role chains, routing, shared budgets and billing reconciliation | [Models](models.md), [budgets](budgets-and-pairing.md), [billing](billing-and-metrics.md) |
| Chat and editing | Sessions, checked tools, compaction, review, slash commands, terminal handoff, tables and charts | [CLI](cli.md), [chat quality](chat-quality.md), [code reviews](code-reviews.md) |
| Spec execution | Document approvals, task verification, receipts and Spec Map | [Spec workflow](spec-workflow.md) |
| Configuration | Reviewed skills, connectors, Pearls, custom agents and commands | [Skills](skills.md), [Pearls](pearls.md), [agents](custom-agents.md), [commands](custom-commands.md) |
| Parallel work | Independent worktrees, Task Board, Focus layout and saved artifacts | [Worktrees](worktrees.md), [board](task-board.md), [Focus](agent-focus.md) |
| ACP | Mermaide as an agent server and supervised external agents as clients | [ACP server](acp.md), [external agents](external-agents.md) |
| Ongoing work | Durable jobs, daemon, monitors, memory, remote attachment and messaging | [Jobs](jobs.md), [daemon](daemon.md), [monitors](monitors.md), [memory](memory.md), [remote](remote-daemons.md), [messaging](messaging-surfaces.md) |
| Extension ecosystem | Package format, isolated plugin host, public 1.0.0 SDKs, signed Git index and Marketplace | [Packages](packages.md), [plugins](plugins.md), [registry](registry.md), [Marketplace](marketplace.md) |
| Operations | Doctor, support bundles, audit integrity, retention and portable backups | [Doctor](doctor.md), [audit](audit-log.md), [storage](storage.md) |
| Advisory decisions | Fifteen workflow consumers with explicit modes, fallbacks and source checks; all start Off | [Decisions](decisions.md) |

“Implemented” refers to each task's evidence and limits. It does not mean every provider, third-party agent, operating system or failure path has been tested.

## Remaining work

| Gate or capability | Open task IDs | Current limit |
|---|---|---|
| Dogfood gate | 3.10 | The M2 group remains open until its required evidence is met |
| Signed and maintained releases | 8.1, 8.2, 8.4, 8.5, 8.7 | Signing/notarization, updates, performance, platform/security audit and release supply-chain evidence remain open |
| Graph context engine | 9.1–9.5 | Pinned-input preparation is not an implemented graph service; Doctor reports it unavailable |
| Windows sandbox and platform checks | 15.8, group 27 | Native Linux x64 full packaged smoke and Windows x64 startup smoke have passed; broader platform and isolation criteria remain open |
| Optional decision backends | 22.3 | The built-in service and fifteen consumers are locally verified under 22.2. Kev and Jev remain planned backend work. See [Decisions](decisions.md). |
| Broader remote development | 24.1–24.3 | Daemon attachment does not finish the remote-server, container/WSL or library-docs tasks |
| Native Kiro Crew backend | 19.7 | The local Gateway connection is verified; the upstream backend contribution remains pending |
| Later product work | Groups 16–18, 21, 23, 25, 26 and remaining group 24 tasks | See the task log for frontend/design tools, hosted services, evaluation, improvement and model-training work |

Use the [release blockers](../.kiro/specs/mermaide-ide/tasks.md#release-blockers-and-priority-conflicts) and task prerequisites to choose implementation order. The registry's signed Git index is delivered under task 20.4; the later hosted Marketplace service in group 21 is still planned.

## Recorded implementation verification

The **shell review fix** at [`025d4a4`](https://github.com/marckengland/mermaide-ide/commit/025d4a4dde4c1cf3fe1707f29d8c2ae1ac887c3d) recovers edits missed by the file watcher, stops queued commands if comparison fails and preserves the original turn checkpoint for undo. The full macOS rerun passed all 20 stages in 35m 28s with 4,526 Core passes (25 skipped), 196 script tests, 1,143 webview assertions, 487 packaged assertions and zero OS keychain loads. The first attempt had one source startup handshake failure. The unchanged test passed in isolation, in normal pre-push and in the full rerun.

The [Windows x64 privacy run](https://github.com/marckengland/mermaide-ide/actions/runs/51889121574) on that revision passed 169 tests and skipped two. Its only failure was bundled startup at 2,270.5 ms against a 2,000 ms budget. The same startup check passed in the [full Windows x64 Core run](https://github.com/marckengland/mermaide-ide/actions/runs/51889128790), which recorded 4,134 passes, 137 failures and 279 skips. Windows Git hooks remain disabled.

The [first Windows packaged run](https://github.com/marckengland/mermaide-ide/actions/runs/51889136081/attempts/1) passed 207 assertions and failed four. Both CLI export checks passed on the [unchanged retry](https://github.com/marckengland/mermaide-ide/actions/runs/51889136081/attempts/2), bringing it to 209 passes and two failures. Both runs passed Quick Fix, private pipe authentication and the hook and plugin refusal checks. Both failed reviewed Pearl installation and activation. No archive was produced.

The **2026-12-25 public alpha.3 release** verified `0b9bb40e41faac25481dc1b4d47d5d3e75224469`. The full macOS gate passed 20/20 steps, 4,511 Core tests (16 existing skips), 193 script tests and 487 packaged assertions. The [native Linux x64 run](https://github.com/marckengland/mermaide-ide/actions/runs/51727886427) passed 477 full packaged assertions including daemon lifecycle, crash recovery and SSH reconnect. The [Windows x64 run](https://github.com/marckengland/mermaide-ide/actions/runs/51727886410) passed 14 startup assertions including Core restart, extension installation and network checks. All three unsigned archives passed the packaging edit gate, independent SHA-256, architecture, bundled payload and license-notice verification. The uploaded files matched the verified digests. See the [public alpha.3 evidence in the task log](../.kiro/specs/mermaide-ide/tasks.md#public-alpha3-evidence-2026-12-25).

The **2026-12-25 public alpha.4 release** verified `9120afc0e89772011e42c0f9100f324c1025ea9b` on macOS and [native Linux x64](https://github.com/marckengland/mermaide-ide/actions/runs/51760966635), with the [native Windows x64 startup and package gate](https://github.com/marckengland/mermaide-ide/actions/runs/51760966533) passing all 14 startup assertions. Full Windows workflow and isolation evidence remains open under tasks 27.1, 27.2 and 27.9.

The **native Windows x64 follow-up** ran the complete Core suite on the alpha.4 release and two verification candidates, reducing observed failures from 304 to 205. The [final serial Core run](https://github.com/marckengland/mermaide-ide/actions/runs/51785383925) passed 4,049 tests (276 skipped), including the worktree ownership, recovery and merge checks. The [final full packaged smoke](https://github.com/marckengland/mermaide-ide/actions/runs/51785383899) passed 118 assertions, including Windows CLI, Git hook and plugin refusal, before stopping at the private Billing attachment guard. The same candidate passed all 20 Mac checks and 487 packaged assertions. At that revision, full Windows verification remained open, including the private broker, Windows ACL storage and sandbox design.

The **Windows privacy candidate** at `b950605f` introduced a source-built ACL and local named-pipe binding. The [full native Windows Core run](https://github.com/marckengland/mermaide-ide/actions/runs/51801400635) passed 4,129 tests, with 139 failing and 271 skipped, a reduction of 66 failures from the prior candidate. The bundled startup sample exceeded the unchanged two-second budget (2,271.8 ms). [Native Windows focused CI](https://github.com/marckengland/mermaide-ide/actions/runs/51800194641) passed 134 tests, including real credential exchange and rejection of unsafe ACLs, links, launch identities and malformed or spoofed pipe requests; the independent-account fixture returned exit 1 and needs verification. The [full packaged smoke](https://github.com/marckengland/mermaide-ide/actions/runs/51801400594) passed 194 assertions, including the real Windows attachment, Open in CLI, same-Core resume, both session exports, Billing and continued hook/plugin refusal. Seven failures remained in editor Quick Fix, Storage undo/import, Decisions and Pearl review; the smoke stopped before archive generation. Task 27.6 remains open for the follow-up native evidence. The follow-up at `0021ccb` passed the normal Mac pre-push and the [Windows focused rerun](https://github.com/marckengland/mermaide-ide/actions/runs/51820247779) passed 168 tests, including the reviewed read-only import/undo and immediate post-maintenance recovery fence. The separate-account fixture remained blocked because the LocalAccounts command was unavailable, and the bundled startup sample was 2,434.4 ms. Both checks were open at that revision. The [next focused run](https://github.com/marckengland/mermaide-ide/actions/runs/51825087497) at `cf85499` passed 169 tests, including the separate local Windows account denied all three real pipe access attempts. Its sole failure was the bundled startup sample (4,619.8 ms against the unchanged 2,000 ms budget). The [full packaged rerun](https://github.com/marckengland/mermaide-ide/actions/runs/51825087337) passed 207 assertions including the repaired Storage cleanup/import recovery, Decisions, private pipe and CLI, with three remaining assertions failing in Quick Fix and Pearl review/activation. Archive generation remains unverified. The intermediate packaged run was cancelled by the newer branch run. The [full native Core rerun](https://github.com/marckengland/mermaide-ide/actions/runs/51825087439) passed 4,130 tests, with 139 failing and 271 skipped. It repeated the independent-account and private storage passes. The bundled startup sample was 2,484.7 ms against the unchanged two-second budget.

The same Windows privacy production source completed a serial Mac full verification with 19/20 stages passed, including 4,516 Core tests (25 skipped), 196 script tests, 1,143 webview assertions, and the fresh native IDE build. The packaged run recorded 485 passes and one Quick Fix assertion failure. The earlier full attempt also had a shell-review race that passed in isolation and in the serial rerun. Both runs used zero OS keychain loads. The complete packaged rerun on that exact app then passed all 487 assertions, including the actual native Quick Fix and its prompt, using the corrected cursor-placement fixture with the same deadlines and no OS keychain probe events. All configured stages have passing evidence across the two commands. The individual full invocation remained red at Quick Fix.

The **2026-12-25 beta-readiness candidate** passed two complete macOS reference performance runs (8/8 budgets), including real-home Core startup p95 below 570 ms and model overhead p95 of 46.95 and 44.25 ms, down from alpha.3's 78.44 ms. The full Mac retry passed 20/20 steps and 487 packaged assertions after a support-review fixture correction. All 44 security scenario/preset records passed. The daily-use gate still requires genuine qualifying sessions. See the [performance guide](performance.md) and [dogfood issue log](dogfood/issues.yaml).

The **2026-11-22 decision-point integration** verified implementation commit `26fa9116b33e94bc566183254ef9089972d17ac0` on macOS (local), Node 24.21.0. `MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide` passed in 19m 13s: 4,465 Core tests across 758 files, 177 script tests, four-theme webview checks, the IDE build and complete packaged verification. Fifteen existing platform/keychain tests were skipped. OS credential-backend loads were zero. All model requests used local fixtures; live-provider quality, Linux, Windows and manual screen-reader use remain unverified. The [Decisions guide](decisions.md) describes the fifteen consumers and their limits.

The **2026-11-18 main integration** verified commit `01ecbf8d5f2c9f803f2f9a6b73bb921ffa6d8bec` on macOS (local). The normal main pre-push hook passed `npm run check:full` in 18m 35s: 4,215 Core tests across 751 files, 176 script tests, webview checks, the IDE build and packaged verification. The run recorded zero OS credential-backend loads. Fifteen existing platform/keychain tests were skipped; Linux, Windows and live-provider checks were not part of that integration run.

Separate production dependency audits **did not pass**: the Code-OSS desktop root reported 12 affected package entries (1 low, 3 moderate, 8 high), and the remote root reported 5 (1 low, 4 high). These root-graph totals do not describe every bundled extension dependency tree. Task 8.5 remains open; a passing configured build gate is not a clean vulnerability audit. Dependency upgrades need their own review and verification.

The [chat-quality guide](chat-quality.md) records the separate November 16 OpenAI GPT-6.1 Sol smoke: seven cases passed in eight calls, with a catalog-computed subtotal of $0.01626. That small check covers reply behavior and rendering; it is not a general quality, speed or billing benchmark. Standard checks make no paid model calls.

## Read the evidence at the right scope

| Evidence | Establishes | Does not establish |
|---|---|---|
| Local full check | The configured checks passed for that revision on that host | Signed release, clean audit or all-platform support |
| Spec task receipt | Captured attempts and checks for the recorded inputs | Every linked acceptance criterion without an explicit claim |
| Provider usage record | Reported counters and calculable charges | A complete invoice when billable usage or prices are missing |
| SDK or registry publication record | The named artifact was published and checked at that time | Current service uptime or third-party package safety |

Historical task runs remain in [tasks.md](../.kiro/specs/mermaide-ide/tasks.md). The [completed-task review](task-review.md) is an earlier audit, not a continuously refreshed status page. Current verification commands and skip rules live in [Contributing](../CONTRIBUTING.md#local-verification).
