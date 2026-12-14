# Remote daemons implementation plan

> **For agentic workers:** Use superpowers:executing-plans inline. Steps use checkbox syntax. Preserve the user's existing checkout and uncommitted prerequisites; no Git mutations or dependency changes.

**Goal:** Complete task 19.4, R44.5/R44.12, following the SSH-loopback daemon design.

**Architecture:** System OpenSSH owns authenticated private control sessions and loopback forwards. A bounded nonce-bound Core bootstrap obtains credentials through the existing remote private attachment broker; credentials remain in memory and SSH pipes. The native IDE uses the pinned Code-OSS remote extension host, with Mermaide's workspace extension next to the remote daemon. A small first-party local authority resolver opens that host through SSH. A matching remote-server artifact includes the existing Core and extension. Existing Core HTTP/SSE, file/editor, Git, terminal, policy, review and budget paths remain authoritative on the remote host.

**Tech stack:** Existing TypeScript/Zod, Node24, OpenSSH and pinned Code-OSS build. No new third-party packages or services. Open Remote SSH is prior art for the standard remote-extension-host architecture, not copied code.

**Spec:** `.kiro/specs/mermaide-ide/tasks.md`19.4; requirements44.5/44.12; design Always-on workspace Remote.

## Global constraints

Keep IDs stable. No dependency changes, project commits, publication or real provider credentials. Host authentication uses existing SSH configuration/known hosts, BatchMode and strict checking, without agent forwarding or inherited forwards. Remote daemon must already be running; connection failure must not start a competing local Core. Dispose closes only owned SSH/server processes, never the daemon or jobs. Local and remote credentials stay out of arguments, settings, files returned to webviews and logs. Private disposable server token files stay protected from model access.

## Review focus

- Host/command/path/port injection and SSH configuration forwarding cannot substitute destinations or expose a listener to the LAN.
- Bounded handshake parsing, credentials, protocol/workspace/launch identity and remote ownership survive restart and cancellation without leaking secrets.
- Disconnect and partial startup tear down only owned resources, retaining daemon jobs and preventing stale authenticated requests.
- Native workspace operations execute remotely with no scratch/local Core fallback, including editor writes, review, Git and terminals.
- Server packaging matches the exact desktop commit and includes licenses/Core/native inputs; mismatches fail rather than bypassing server validation.

## Tasks

### 1. Private SSH transport and daemon bootstrap

Files: cli/src/remote/{target,ssh,bootstrap,client}.ts; cli daemon args/main wiring; focused cli/test/remote tests.
Interfaces: RemoteTarget {host,workspace,core,dataDir?,server?}; SshSession starts one private master/bootstrap pipe, forwards exact remote loopback ports to ephemeral local loopback listeners, aborts on transport loss, and closes idempotently. A 32-byte nonce binds a single bounded handshake containing run identity/token and optional editor-host identity. Remote bootstrap calls connectCore(startIfMissing=false), requires owner=daemon, validates Core identity, optionally owns one matching Code-OSS server, then holds until pipe EOF.

- [x] RED validation/injection/privacy/handshake/lifecycle tests, followed by minimal implementation and GREEN tests.
- [x] Real isolated SSH transport tests with disposable keys/known_hosts and a temporary sshd, plus authenticated real Core identity and cancellation/reconnect tests. No host SSH configuration changes.
- [x] CLI attachment through the same client, with zero local Core startup and retained remote session/history after disconnect.

### 2. Native remote workspace and matched server artifact

Files: first-party UI resolver source/manifest under extensions/mermaide/remote; extension/build and IDE build/bundle scripts; Core supervisor daemon-only option; native/browser/script tests.
Interfaces: machine-local explicitly created connection profiles, authority IDs containing no credentials, resolver bootstrap to remote server then ResolvedAuthority(localLoopback,forwardedPort,serverToken). Matching remote-server bundle contains exact product commit, Core and workspace extension. Mermaide workspace extension runs in remote extension host and attaches to existing daemon only. Local workspaces retain current behavior.

- [x] RED profile/resolver/supervisor/packaging contract tests; implement minimal resolver and explicit Connect command with strict SSH prerequisites and visible failures.
- [x] Build current-host remote server using existing pinned Code-OSS inputs and current Core/extension packaging, preserving notices and native provenance.
- [x] Real packaged SSH remote-workspace proof: editor file save, terminal/Git/review/session controls reach the remote fixture; no local scratch Core; disconnect/reconnect retains daemon identity/work; no inspection model calls.

### 3. Review, full checks and completion

- [x] Document setup, trust boundary, matching build requirement, SSH prerequisites, rollback and platform limits; update design without changing IDs.
- [x] One fresh final reviewer on the most capable available model, then root fixes Important/Critical findings with RED→GREEN regressions; no re-review.
- [x] Freeze source/tests. Run npm run check, then MERMAIDE_CHECK_WORKERS=3 npm run check:full -- --ide sequentially, with source/native/package proof and zero OS-keychain loads.
- [x] Update task status only after observed passes. Validate strict specs/links, unchanged IDs/dependencies/HEAD and owned-resource cleanup.

## Tradeoffs and undo

Remote workspaces require a matching server bundle already installed and trusted SSH setup. This makes zero-setup connection and mismatched third-party servers harder. Initial verification targets macOS with a real loopback SSH server; other hosts/platforms remain explicitly unverified until their checks run. Closing the connection removes its owned SSH/server lease without uninstalling the daemon, deleting files or rolling back user tool effects. No database migration or dependency change is planned.

## Verification result

Completed on macOS (local); the final full gate reruns every standard step on the frozen corrected fixture: standard 11m 29s, full `--ide` 21m 49s, one worker, 3,844 Core tests/678 files, 15 existing skips, 163 script tests, browser/native checks and zero OS keychain loads. The native SSH proof uses exactly three fake local calls. Earlier interrupted and timing-failed attempts are documented in task 19.4.

Execution decisions and costs: preserve the existing dirty checkout instead of isolating away prerequisites (less branch isolation); reuse OpenSSH and the pinned remote extension host (a matching preinstalled server is required); use one backpressured SSH channel per active connection, capped at 64 (additional local processes); package through the modern esbuild server pipeline after desktop compilation (build order is required); keep approved targets in private machine-local JSON (one file per profile until removed); retain documented platform/provider/workload gaps (separate evidence remains required); and use one supported test worker (longer verification, unchanged assertions and limits). No project commits, publication, dependency changes or paid providers were used. No review minors were deferred.

After the packaged test setup correction, the final full gate reruns every standard step; a separate duplicate standard run was omitted. This avoids another 11-minute pass while retaining every configured check, assertion and budget.
