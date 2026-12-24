# Connect to a remote daemon

Task 19.4 connects the IDE or terminal chat to a workspace daemon on a machine you control. SSH authenticates the host and carries Core's private attachment handshake. Project files, Git, terminals, tools, permissions, budgets and review run on that machine. Closing the connection leaves the daemon and its accepted work running.

## Prepare the host

Install the matching Mermaide remote-server bundle on the host. `npm run build:ide` produces both the desktop and `vscode-reh-<platform>-<arch>` beside it in the build directory. Copy the complete server directory, including `core`, `extensions`, Node, native modules and notices, to an absolute path on the remote machine. Build for that host's OS and architecture; a macOS bundle cannot run on Linux.

Use the bundle's Core to install and start the [workspace daemon](daemon.md):

```sh
/opt/mermaide-server/core/node /opt/mermaide-server/core/mermaide.mjs daemon install --workspace /srv/project
/opt/mermaide-server/core/node /opt/mermaide-server/core/mermaide.mjs daemon start --workspace /srv/project
```

Use `--data-dir` on both commands if you need a separate Core data directory. Configure provider credentials on the host through the existing credential flow. Connecting does not copy local credentials or change the remote daemon's network restrictions.

Set up key-based SSH authentication and verify the host key independently. An SSH agent may supply your local key; agent forwarding is disabled. Mermaide uses noninteractive OpenSSH with strict host-key checking. It refuses unknown or changed host keys instead of accepting them. A reviewed local SSH configuration can supply an alias, port, identity or jump host.

## Open the remote IDE workspace

Run **Mermaide: Connect to Remote Daemon over SSH…** in the desktop command palette. Enter the SSH alias, absolute remote workspace, matching server directory, and optional local SSH configuration and remote Core data paths. Review the displayed host, workspace, installation, SSH configuration and Core data directory before choosing **Connect**. A custom SSH configuration can change host resolution and known-host checks or execute a local `ProxyCommand`; inspect that file before approving it.

The new window uses Code-OSS's remote extension host. Mermaide's workspace extension runs on the host and attaches only to its existing daemon. A missing or incompatible daemon reports a failure; it cannot create a local scratch Core or a replacement remote Core. The editor server must match both the desktop's pinned Code-OSS commit and its Mermaide build ID. The latter hashes the relevant Mermaide production sources and build inputs. Use the server distributed with the same Mermaide build.

Approved target profiles are private machine-local files under the Remote extension's global storage. They contain paths and the SSH alias, never connection tokens. Window authorities contain only an opaque profile ID. Remove an unused profile from that extension's `connections` directory while its windows are closed.

## Use terminal chat over SSH

The local bundled CLI can connect without an editor server:

```sh
mermaide chat --ssh build-host --workspace /srv/project --remote-core /opt/mermaide-server/core
```

Add `--ssh-config /absolute/local/ssh.conf`, `--remote-data-dir /absolute/remote/data`, or `--session <id>` as needed. `--data-dir` remains the local CLI data directory, including explicit session exports. Messages, attention answers, commands and streaming events use the remote Core. Reconnection keeps the session and never replays accepted actions.

**Open in CLI** in a remote IDE window opens a terminal on the remote host, attached to that same daemon. It does not start a second Core.

## Disconnect and recover

Close the remote window or use the terminal's normal disconnect key. Mermaide closes its SSH channels and owned editor server, removes the private temporary server token, and retains daemon state and project files. Reopen the remote workspace to reconnect. Stop or uninstall the daemon only through the explicit commands in the [daemon guide](daemon.md).

Connections use local loopback listeners with kernel-assigned ports, a private SSH control socket and a bounded private handshake. Credentials stay in memory and SSH pipes. The remote editor token file and local control socket are excluded from Core tools. This protects the attachment boundary, not against another process running as the same OS user or an administrator.

A failed startup closes only resources created by that connection. Check the existing daemon, verified SSH configuration, matching server installation, workspace path and private directory permissions before retrying. Mermaide does not install remote software automatically or weaken host authentication to recover.

## Verification limits

The packaged smoke on macOS and native Linux x64 uses a real isolated SSH server, packaged remote extension host and fake/local providers. Linux x64 evidence includes native editor, terminal, Git, review and chat operations, daemon job retention across disconnect, reconnect and owned-lease cleanup. Linux arm64 and Windows remain in the platform backlog; Windows SSH attachment currently refuses startup. Remote server artifacts must be built and verified on their target platform. Interactive password login, automatic server installation, unattended reconnect during a host reboot, live provider login callbacks, manual screen-reader use and sustained WAN workloads are unverified. For browser-based provider login, configure credentials on the host first; a provider's fixed loopback callback can require a matching local port forward and an available local port.
