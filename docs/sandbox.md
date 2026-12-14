# The sandbox

Mermaide runs agent shell commands, hook commands, background processes, and stdio MCP servers that opt in (`"sandbox": true` in `mcp.json`) inside the OS sandbox (R10.4):

- They can read the whole system except credential stores (`~/.aws/credentials`, `~/.ssh/id_*`, keyrings, and the rest of the hard-floor list).
- They can write only the workspace, its Mermaide worktrees, the temp folder, and a few package caches. Mermaide's own `permissions.yaml` and `lock.json` stay read-only.
- They have no network. When a command needs it, it goes through Mermaide's egress proxy, which lets through only the listed hosts and records each request in the egress audit log.

| OS | Mechanism |
|---|---|
| macOS | `/usr/bin/sandbox-exec` with a generated Seatbelt profile (built in) |
| Linux | bubblewrap namespaces, Landlock, and a seccomp filter |
| Windows | Not available yet (planned for v1.0) |

When the sandbox isn't available, the status bar shows **Sandbox: off** with the reason. Commands then run without it, and hard floors and approval prompts still apply.

## Linux layers

On Linux each command gets three layers, applied in this order:

1. **bubblewrap** builds the view of the filesystem: the system read-only, the writable roots bound read-write, a private `/tmp`, credential stores and excluded paths masked, and new user, PID, IPC, UTS, cgroup, and network namespaces.
2. **seccomp** (loaded by bubblewrap) blocks `ptrace`, mounts, new namespaces, `io_uring`, `bpf`, `keyctl`, terminal injection, and sockets other than unix, IPv4, IPv6, and netlink.
3. **Landlock** is enforced by the kernel on the process itself, so it holds even if a mount is wrong. Mermaide's helper (`landlock-helper`) starts inside bubblewrap, restricts itself, then runs the command. The rules: read and execute everywhere; every right on the writable roots, `/tmp`, and the terminal and null devices; no access to the credential stores and excluded paths outside the writable roots. A command can't write anywhere else, create hard links into the workspace from outside, or (from ABI 3) truncate files outside.

The helper asks the kernel which Landlock ABI it has, and uses every filesystem right that ABI knows. Landlock needs ABI 2 (Linux 5.19) or newer, because ABI 1 blocks moving files between folders. When Landlock can't be used, the sandbox still runs on bubblewrap and seccomp, and the Core's log and `GET /mermaide/v1/sandbox` say `landlock: off` with a reason:

| Reason | Meaning |
|---|---|
| `disabled` | `MERMAIDE_LANDLOCK=off` is set |
| `helper_missing` | No `landlock-helper` next to the Core (or at `MERMAIDE_LANDLOCK_HELPER`) |
| `kernel_unsupported` | The kernel has no Landlock, or it isn't enabled at boot (add `landlock` to the `lsm=` list) |
| `abi_too_old` | The kernel's Landlock ABI is 1 |
| `helper_failed` | The helper didn't run, or couldn't restrict itself inside bubblewrap |

The status lists only the layers that are on, for example `bubblewrap, landlock, seccomp, egress-proxy`.

### How the helper is built

`core/packages/sandbox/native/landlock-helper.c` is one C file with no dependencies. `npm run build:core` compiles it on a Linux host (`core/packages/sandbox/native/build.mjs`) as a static, stripped executable for each Linux target:

- `core/dist/native/linux-<host arch>/landlock-helper` with `cc` (or `$CC`). Without a C compiler the build fails.
- The other architecture with Debian's cross compiler, `x86_64-linux-gnu-gcc` (`gcc-x86-64-linux-gnu libc6-dev-amd64-cross`) or `aarch64-linux-gnu-gcc` (`gcc-aarch64-linux-gnu libc6-dev-arm64-cross`). Override with `MERMAIDE_CC_LINUX_X64` or `MERMAIDE_CC_LINUX_ARM64`. It's skipped when there's no cross compiler, unless `MERMAIDE_LANDLOCK_TARGETS=all` is set, which makes that a failure.

Each output is checked to be an ELF executable for its architecture. Nothing runs emulated. On macOS and Windows nothing is built.

Where it's built (the CI workflows below run only when manually dispatched; see [verification](../.kiro/steering/verification.md)):

- `npm run check:linux` builds both inside Docker (`node:24.21.0-bookworm` on the host's own architecture, with the other architecture's cross compiler), with `MERMAIDE_LANDLOCK_TARGETS=all`, then runs the Core suite with `MERMAIDE_LANDLOCK_REQUIRED=1`. `sh core/packages/sandbox/test/linux-docker.sh` does the same for the sandbox tests alone.
- The Linux job of the Build IDE workflow (`.github/workflows/build-ide.yml`, ubuntu x86_64) installs `gcc-aarch64-linux-gnu libc6-dev-arm64-cross`, builds both with `MERMAIDE_LANDLOCK_TARGETS=all`, and ships the x64 one.
- CI's ubuntu `core` job builds it with `npm run build:core` and runs the tests with `MERMAIDE_LANDLOCK_REQUIRED=1`.

`build/scripts/bundle-core.mjs` copies the target's helper next to `mermaide.mjs` in a Linux app (`<app>/core/landlock-helper`, mode 0755), and refuses to stage a Linux Core without it. The Core reads the helper once at start, and gives each sandboxed process its own copy, bound read-only at `/tmp/.mermaide-landlock-helper`, so a command that can write where the helper lives can't replace it for the next one.

## Linux setup

Install bubblewrap:

```sh
sudo apt-get install bubblewrap     # Debian, Ubuntu
sudo dnf install bubblewrap         # Fedora
sudo pacman -S bubblewrap           # Arch
```

bubblewrap needs unprivileged user namespaces. Ubuntu 24.04 restricts them with AppArmor. Either add an AppArmor profile that allows `userns` for `/usr/bin/bwrap`, or turn the restriction off:

```sh
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

Inside a container, bubblewrap needs the container to allow user namespaces (for example Docker's `--security-opt seccomp=unconfined`, or `--privileged`).

Set `MERMAIDE_BWRAP` to use a bubblewrap outside `/usr/bin`, `/usr/local/bin`, and `PATH`. Set `MERMAIDE_SANDBOX=off` to turn the sandbox off, `MERMAIDE_LANDLOCK=off` to turn only Landlock off, and `MERMAIDE_LANDLOCK_HELPER` to use a helper somewhere else.

Landlock needs Linux 5.19 or newer with Landlock enabled (Ubuntu, Fedora, and Arch enable it by default; check with `cat /sys/kernel/security/lsm`). Inside a container, the container's seccomp profile must allow the three `landlock_*` system calls (`--privileged` or `--security-opt seccomp=unconfined` does). If it doesn't, the helper sees no Landlock and the status says `landlock: off (kernel_unsupported)`.

## Known limits

- Linux: Landlock rules can only grant access, so a deny-read path inside a writable root (an excluded file in the workspace) and the read-only `permissions.yaml` and `lock.json` are enforced by bubblewrap's mounts alone. In the folders on the way to a credential store (`~`, `~/.ssh`), a file created after the command started can't be read by it.
- Linux: seccomp can't filter `connect()` by path. The private `/tmp`, the masked runtime folder (`/run/user/<uid>`), and the masked Docker, Podman, containerd, and BuildKit sockets close the common unix-socket ways out; a socket elsewhere on the disk stays reachable.
- Linux: credential stores are masked when the process starts. A store created outside the sandbox while it runs is visible to it.
- The egress proxy connects directly. It doesn't chain to a corporate upstream proxy yet.
