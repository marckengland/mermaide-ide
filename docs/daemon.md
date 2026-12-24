# Run Core without an open IDE window

The opt-in daemon runs the same workspace Core under the operating system's user service manager. Closing the IDE or disconnecting the CLI leaves accepted work running. Each canonical workspace and data directory has its own service, database ownership lock, and private attachment endpoint.

## Install and manage a workspace service

Use the bundled `mermaide` CLI from the installation you want the service to run; see [terminal CLI setup](cli.md). In the workspace, run:

```sh
mermaide daemon install
mermaide daemon start
mermaide daemon status
```

Each command accepts `--workspace <directory>`, `--data-dir <directory>`, and `--json`. Successful JSON reports include `installed`, `running`, and `pid`; failed inspection reports `problem` with a nonzero exit instead of inventing process state. Installation writes the service description; start confirms an authenticated Core is ready. The IDE and ordinary CLI clients then attach through the existing private run file. When no daemon is installed, the existing client-owned workspace Core remains the fallback.

A running client-owned Core blocks daemon start. Close its clients first; installation does not transfer or kill it. An installed but unavailable, changed, or incompatible daemon reports an error instead of starting a competing Core.

Use `mermaide daemon stop` to stop it. Explicit Stop is retained, so automatic reconnection does not undo it. Run `mermaide daemon start` to resume. A client restart reconnects to the daemon; service stop/start controls the daemon's lifetime.

## Remove the service and retain your data

Run `mermaide daemon uninstall` in the same workspace and data directory. It stops only the owned service and removes only unchanged generated registration files. Repeating uninstall is harmless. Session history, checkpoints, project files, and user configuration remain.

If registration files have changed, removal refuses them. An interrupted uninstall can safely finish when its descriptor is already missing. An interrupted install that never recorded its ownership manifest fails closed and needs manual inspection; it does not infer ownership from a matching filename. Inspect the user service and its private installation record before repairing it. Do not delete the whole data directory or kill an unrelated process to bypass ownership checks. Stop/uninstall cannot undo tool effects already authorized and executed.

Stop the daemon before offline Storage maintenance or CI runs that need exclusive ownership. Closing an attached IDE does not release the daemon's lock.

## Configuration and privacy

The service generates a fresh bearer token in memory on each start. Tokens are absent from service files and process arguments. Private run files contain a credential hash; same-user clients obtain credentials through the existing private attachment broker. Workspace trust, tool policy, sandboxing, Egress, usage accounting, and task verification remain enforced by Core.

Service configuration captures explicitly supported, noncredential network and configuration settings at installation. Provider keys are not copied from the installing shell into registration files. Use the existing credential store for real providers. Proxy URLs with embedded credentials are refused. Before activation or attachment, explicit client proxy, CA, and local-only restrictions must match the installed startup configuration or be stricter on the daemon. A mismatch fails visibly; reinstall with matching startup settings. A daemon's acknowledged local-only mode and allowlist persist privately across restart. Loop guards, edit limits, shell timeouts, shell selection, and explicit reply-language/default-model overrides also require compatible installed values; a new window cannot silently override another client's runtime settings. Supported startup settings can be supplied as the existing `MERMAIDE_*` variables when installing. Shell argument persistence is limited to noncredential login/profile flags.

The configured executable and CLI paths must remain available. After moving or replacing an installation with different paths, uninstall and install the service again. No updater or executable download is added by this task.

## Platform and scope limits

macOS uses a launchd user agent. Linux uses a systemd user unit and requires a working user service manager. Native Linux x64 packaged verification covers concurrent activation, authenticated ownership, IDE attachment, explicit Stop, uninstall, and durable recovery after a process kill. Services follow the user's login session. Logout/reboot persistence depends on that platform's user-session policy; this task does not enable systemd lingering or register a system-wide service.

If you installed a Linux daemon with v0.1.0-alpha.1, use `mermaide daemon uninstall` and then `mermaide daemon install` for the same workspace and data directory to refresh the service registration.

Windows service hosting and private pipe/ACL attachment remain unavailable pending the platform backlog. Registering Node directly with `sc.exe` would not implement the Windows service protocol, so Mermaide refuses that shortcut.

The service uses the [durable jobs queue](jobs.md) for normal turns, subagents and accepted spec runs. [Monitors](monitors.md) provide recurring checks and conditional actions. Use [remote daemons](remote-daemons.md) to connect through SSH or [messaging surfaces](messaging-surfaces.md) for optional private Slack, Discord and Telegram bots. Calendar schedules remain separate work; the [action audit log](audit-log.md) records admitted effects and integrity evidence. The daemon does not promise exactly-once external tool effects after a crash.

Verification uses isolated temporary services, fake providers, and memory credentials. Live provider/keychain operations, Linux arm64, Windows, logout/reboot, manual accessibility, and long-running production workloads need separate evidence.
