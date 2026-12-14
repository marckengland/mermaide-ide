// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openai/codex@e72da2b53805894878023d01949a25a082e0a5cb codex-rs/linux-sandbox/src/landlock.rs
//
// Modified by the Mermaide contributors: Codex builds its filter with the seccompiler crate in
// `install_network_seccomp_filter_on_current_thread`; this writes the classic BPF program
// directly in TypeScript, for bubblewrap's `--seccomp <fd>` (bwrap sets no_new_privs and loads it
// right before exec). Taken from landlock.rs: the default-allow filter with EPERM for matches,
// ptrace and process_vm_readv/writev denied, io_uring_setup/enter/register denied (io_uring can
// open sockets without socket()), and `socket`/`socketpair` limited by address family (the
// proxy-routed mode allows AF_INET and AF_INET6 so the process can reach the in-namespace
// bridge). Added for Mermaide: AF_UNIX and AF_NETLINK are allowed too (local IPC; the network
// namespace is empty anyway); the mount family, unshare, setns, and clone with namespace flags
// are denied (a nested user namespace would give the process capabilities back); clone3 answers
// ENOSYS, because its flags live in memory BPF can't read and libc falls back to clone; bpf,
// keyctl, add_key, request_key, perf_event_open, and open_by_handle_at are denied; the TIOCSTI
// and TIOCLINUX ioctls, which push input into the terminal, are denied (so bwrap's
// --new-session isn't needed and interactive shells keep job control); and the architecture is
// checked first, with x32 system calls denied on x86_64.

export type SeccompArch = "x64" | "arm64";

/** System call numbers (asm/unistd_64.h for x86_64, asm-generic/unistd.h for aarch64). */
const SYSCALLS = {
  x64: {
    ptrace: 101, process_vm_readv: 310, process_vm_writev: 311, io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
    mount: 165, umount2: 166, pivot_root: 155, open_tree: 428, move_mount: 429, fsopen: 430, fsconfig: 431, fsmount: 432, fspick: 433, mount_setattr: 442,
    unshare: 272, setns: 308, bpf: 321, keyctl: 250, add_key: 248, request_key: 249, perf_event_open: 298, open_by_handle_at: 304,
    clone: 56, clone3: 435, socket: 41, socketpair: 53, ioctl: 16,
  },
  arm64: {
    ptrace: 117, process_vm_readv: 270, process_vm_writev: 271, io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
    mount: 40, umount2: 39, pivot_root: 41, open_tree: 428, move_mount: 429, fsopen: 430, fsconfig: 431, fsmount: 432, fspick: 433, mount_setattr: 442,
    unshare: 97, setns: 268, bpf: 280, keyctl: 219, add_key: 217, request_key: 218, perf_event_open: 241, open_by_handle_at: 265,
    clone: 220, clone3: 435, socket: 198, socketpair: 199, ioctl: 29,
  },
} as const satisfies Record<SeccompArch, Record<string, number>>;

export type SyscallName = keyof (typeof SYSCALLS)["x64"];

/** Denied outright with EPERM. */
export const DENIED_SYSCALLS = [
  "ptrace", "process_vm_readv", "process_vm_writev", "io_uring_setup", "io_uring_enter", "io_uring_register",
  "mount", "umount2", "pivot_root", "open_tree", "move_mount", "fsopen", "fsconfig", "fsmount", "fspick", "mount_setattr",
  "unshare", "setns", "bpf", "keyctl", "add_key", "request_key", "perf_event_open", "open_by_handle_at",
] as const satisfies readonly SyscallName[];

export const syscallNumber = (arch: SeccompArch, name: SyscallName): number => SYSCALLS[arch][name];

const AUDIT_ARCH = { x64: 0xc000003e, arm64: 0xc00000b7 } as const;
/** CLONE_NEWNS | NEWCGROUP | NEWUTS | NEWIPC | NEWUSER | NEWPID | NEWNET | NEWTIME. */
export const CLONE_NAMESPACE_FLAGS = 0x00020000 | 0x02000000 | 0x04000000 | 0x08000000 | 0x10000000 | 0x20000000 | 0x40000000 | 0x00000080;
/** AF_UNIX, AF_INET, AF_INET6, AF_NETLINK. */
export const ALLOWED_SOCKET_FAMILIES = [1, 2, 10, 16] as const;
/** TIOCSTI, TIOCLINUX. */
export const DENIED_IOCTLS = [0x5412, 0x541c] as const;
const X32_SYSCALL_BIT = 0x40000000;

const BPF = { LD_W_ABS: 0x20, JEQ_K: 0x15, JGE_K: 0x35, JSET_K: 0x45, RET_K: 0x06 } as const;
const RET = { ALLOW: 0x7fff0000, ERRNO: 0x00050000 } as const;
const EPERM = 1;
const ENOSYS = 38;
/** Offsets into struct seccomp_data: nr, arch, then args[6] as u64 (the low half first, little-endian). */
const DATA = { nr: 0, arch: 4, argLow: (index: number) => 16 + index * 8 } as const;

type Label = "allow" | "eperm" | "enosys" | "clone" | "socket" | "ioctl";
type Instruction = { readonly code: number; readonly k: number; readonly jt?: Label | number; readonly jf?: Label | number } | { readonly label: Label };

/** One instruction of the program, for tests: `{ code, jt, jf, k }`. */
export interface SockFilter {
  readonly code: number;
  readonly jt: number;
  readonly jf: number;
  readonly k: number;
}

/** The filter as struct sock_filter entries. */
export function seccompProgram(arch: SeccompArch): SockFilter[] {
  const nr = SYSCALLS[arch];
  const code: Instruction[] = [
    { code: BPF.LD_W_ABS, k: DATA.arch },
    { code: BPF.JEQ_K, k: AUDIT_ARCH[arch], jt: 0, jf: "eperm" },
    { code: BPF.LD_W_ABS, k: DATA.nr },
    ...(arch === "x64" ? [{ code: BPF.JGE_K, k: X32_SYSCALL_BIT, jt: "eperm", jf: 0 } as const] : []),
    ...DENIED_SYSCALLS.map((name) => ({ code: BPF.JEQ_K, k: nr[name], jt: "eperm", jf: 0 }) as const),
    { code: BPF.JEQ_K, k: nr.clone3, jt: "enosys", jf: 0 },
    { code: BPF.JEQ_K, k: nr.clone, jt: "clone", jf: 0 },
    { code: BPF.JEQ_K, k: nr.socket, jt: "socket", jf: 0 },
    { code: BPF.JEQ_K, k: nr.socketpair, jt: "socket", jf: 0 },
    { code: BPF.JEQ_K, k: nr.ioctl, jt: "ioctl", jf: "allow" },
    // clone(flags, …): flags is the first argument on both architectures.
    { label: "clone" },
    { code: BPF.LD_W_ABS, k: DATA.argLow(0) },
    { code: BPF.JSET_K, k: CLONE_NAMESPACE_FLAGS, jt: "eperm", jf: "allow" },
    { label: "socket" },
    { code: BPF.LD_W_ABS, k: DATA.argLow(0) },
    ...ALLOWED_SOCKET_FAMILIES.map((family) => ({ code: BPF.JEQ_K, k: family, jt: "allow", jf: 0 }) as const),
    { code: BPF.RET_K, k: RET.ERRNO | EPERM },
    // The kernel reads the request as an unsigned int, so the low half is the whole of it.
    { label: "ioctl" },
    { code: BPF.LD_W_ABS, k: DATA.argLow(1) },
    ...DENIED_IOCTLS.map((request) => ({ code: BPF.JEQ_K, k: request, jt: "eperm", jf: 0 }) as const),
    { label: "allow" },
    { code: BPF.RET_K, k: RET.ALLOW },
    { label: "eperm" },
    { code: BPF.RET_K, k: RET.ERRNO | EPERM },
    { label: "enosys" },
    { code: BPF.RET_K, k: RET.ERRNO | ENOSYS },
  ];
  const positions = new Map<Label, number>();
  let count = 0;
  for (const entry of code) {
    if ("label" in entry) positions.set(entry.label, count);
    else count += 1;
  }
  const program: SockFilter[] = [];
  for (const entry of code) {
    if ("label" in entry) continue;
    const here = program.length;
    const offset = (target: Label | number | undefined): number => {
      if (target === undefined || typeof target === "number") return target ?? 0;
      const position = positions.get(target);
      if (position === undefined) throw new Error(`seccomp: no label ${target}`);
      const jump = position - here - 1;
      if (jump < 0 || jump > 255) throw new Error(`seccomp: jump to ${target} is out of range`);
      return jump;
    };
    program.push({ code: entry.code, jt: offset(entry.jt), jf: offset(entry.jf), k: entry.k >>> 0 });
  }
  return program;
}

/** The program as bytes for `bwrap --seccomp` (struct sock_filter, little-endian). */
export function seccompBytes(arch: SeccompArch): Buffer {
  const program = seccompProgram(arch);
  const bytes = Buffer.alloc(program.length * 8);
  program.forEach((instruction, index) => {
    bytes.writeUInt16LE(instruction.code, index * 8);
    bytes.writeUInt8(instruction.jt, index * 8 + 2);
    bytes.writeUInt8(instruction.jf, index * 8 + 3);
    bytes.writeUInt32LE(instruction.k, index * 8 + 4);
  });
  return bytes;
}

/** Run a filter over one system call, the way the kernel does: for tests, without Linux. */
export function evaluateSeccomp(program: readonly SockFilter[], call: { readonly arch: number; readonly nr: number; readonly args?: readonly number[] }): number {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(call.nr >>> 0, DATA.nr);
  data.writeUInt32LE(call.arch >>> 0, DATA.arch);
  (call.args ?? []).forEach((value, index) => data.writeUInt32LE(value >>> 0, DATA.argLow(index)));
  let accumulator = 0;
  for (let pc = 0; pc < program.length; ) {
    const instruction = program[pc];
    if (!instruction) break;
    switch (instruction.code) {
      case BPF.LD_W_ABS:
        accumulator = data.readUInt32LE(instruction.k);
        pc += 1;
        break;
      case BPF.JEQ_K:
        pc += 1 + (accumulator === instruction.k ? instruction.jt : instruction.jf);
        break;
      case BPF.JGE_K:
        pc += 1 + (accumulator >= instruction.k ? instruction.jt : instruction.jf);
        break;
      case BPF.JSET_K:
        pc += 1 + ((accumulator & instruction.k) >>> 0 !== 0 ? instruction.jt : instruction.jf);
        break;
      case BPF.RET_K:
        return instruction.k;
      default:
        throw new Error(`seccomp: unknown instruction ${instruction.code}`);
    }
  }
  throw new Error("seccomp: the program fell off its end");
}

export const SECCOMP = { AUDIT_ARCH, RET, EPERM, ENOSYS } as const;
