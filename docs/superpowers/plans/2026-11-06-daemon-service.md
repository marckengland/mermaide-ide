# Mermaide daemon service implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans inline, with one independent final review. Preserve unrelated changes; no commits or publication.

**Goal:** Run the existing workspace Core as an explicitly installed user service; IDE/CLI attachment does not end accepted work when clients disconnect.

**Architecture:** Use native launchd/systemd supervision, one service instance per canonical workspace and data directory. The same CLI starts Core without stdin ownership, generates fresh in-memory credentials, and publishes the existing private run file/attachment broker. Keep the workspace lock as the sole ownership authority. No second scheduler, queue, database, or cross-repository Core.

**Tech stack:** Existing TypeScript/Node24/Zod, native user service managers; no dependencies or migrations.

**Spec:** `.kiro/specs/mermaide-ide/requirements.md` R44.1/44.8/44.9; `design.md` Always-on workspace; task15.7.

## Global constraints

- Stable requirement/task IDs; use current lock, protocol, credentials and Egress.
- No secrets in service files, process arguments, manifests or logs. No implicit permission/trust approval.
- Reuse the Core runtime; durable queue, schedules, monitors, remote support and audit extensions remain their existing tasks.
- macOS local evidence required; Linux/Windows limits recorded in platform backlog. Windows private attachment already fails closed and service support must not pretend otherwise.
- Service commands are argument vectors with bounded subprocess output/time; only explicitly installed, exact-content owned files may be started/stopped/uninstalled.
- Ordinary fallback unchanged when uninstalled. Installed-but-broken service fails visibly without starting a competing Core. Explicit CI/exclusive and standalone diagnostics preserve their ownership boundaries.
- Keep recovery snapshot; no Git publication, dependencies or real credentials. Run standard and full gates sequentially.

## Tradeoffs and prior art

Native service supervision follows [Apple launchd](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) and [systemd user services](https://www.freedesktop.org/software/systemd/man/259/systemd.service.html). One service per workspace preserves repository isolation but makes a single global status view harder later. Per-user Windows services need verified SCM hosting and private pipe ACLs; ordinary Node executables are not service programs ([Microsoft](https://learn.microsoft.com/en-us/windows/win32/services/service-programs)). Fail closed on Windows pending that implementation and platform evidence; never install a broken sc.exe wrapper.

Installation is opt-in. Stop/uninstall are the tested rollback: stop only the owned label, remove only unchanged generated files, retain workspace history/configuration. A running client-owned Core blocks daemon start rather than being killed or silently transferred. Rollback cannot undo tool effects already authorized/executed by a daemon.

## Review focus

1. Changed or symlinked service/manifest/run files, hostile paths and ambient secrets cannot redirect execution, disclose credentials or remove another user's files.
2. Clients disconnecting/restarting never kill daemon-owned work; daemon crash/restart rotates credentials and clients reconnect to the same workspace safely.
3. Existing owner races and installed-but-unavailable services cannot create two Cores, bypass maintenance/exclusive CLI ownership, or silently broaden Doctor startup.
4. Stop/uninstall act only on exact owned service resources; repeated rollback is harmless and preserves history/unrelated files.
5. No-window execution uses actual Core policy/config review and provider accounting; it does not claim unimplemented schedules, durable job semantics, Windows support or unrun platform evidence.

## Task 1: private discovery and service descriptors

Files: CLI `discovery.ts`, `daemon/{files,service}.ts`, tests under `cli/test/daemon/`.
Interfaces: shared canonical workspace identity/private run read; service manifest binds workspace/data/executable/entry/unit digest; render native launchd/systemd files without shell parsing or secret values.

- [x] Write and observe RED tests for quoting, bounded/private/no-follow metadata, install idempotence, unchanged-file removal, hostile metadata and Windows refusal.
- [x] Extract discovery without native storage imports for extension reuse, preserving all existing read/identity checks.
- [x] Implement opt-in descriptors, ownership and rollback. GREEN focused tests and existing attachment/discovery tests.

## Task 2: daemon CLI and owned Core mode

Files: CLI `daemon/command.ts`, args/main/serve, protocol owner metadata; real source CLI tests.
Interfaces: `daemon install|start|stop|status|uninstall` with workspace/data/json options; internal `daemon run`. Fresh token in memory, daemon owner marker in run identity, current workspace lock, no parent EOF stop.

- [x] RED parsing/lifecycle tests; implement native user-service commands with deadlines and private ownership checks.
- [x] RED real temporary launchd install/start/status/stop/uninstall round trip; implement persistent Core mode and explicit ownership checks.
- [x] Verify repeated rollback, no credentials in descriptors, retained session/history and no project/config writes from management.

## Task 3: IDE/CLI attachment and restart

Files: CLI connect/discovery, extension bridge supervisor and tests.
Interfaces: installed service discovery/ensure; authenticated Core attach and health identity; monitor/reconnect; disconnect-only stop for attached cores.

- [x] RED daemon attachment tests for IDE/CLI same PID/session, client disposal, service restart, stopped/broken/foreign owner and fallback.
- [x] Wire clients without pulling native storage into the extension. Preserve ordinary fallback supervision/logging.
- [x] Verify exclusive CI and Doctor do not activate daemon services or inherit daemon policy.
- [x] GREEN narrow suites, typecheck and extension build.

## Task 4: packaged proof, review and full checks

Files: packaged daemon smoke integration, public daemon guide/design/task/status/backlog updates.

- [x] Prove packaged IDE attaches to a real temporary launchd Core, client disconnect leaves work running, restart/reconnect works and explicit cleanup preserves data. Fake provider only.
- [x] One fresh independent whole-phase review; fix material findings with RED→GREEN tests, then complete suites.
- [x] Run `npm run check` and `MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide` sequentially. Inspect every result and keychain guard.
- [x] Record exact platform evidence and deferred features, task IDs unchanged; strict spec/local links/phase whitespace validation. Mark task15.7 only after passing required gates.
