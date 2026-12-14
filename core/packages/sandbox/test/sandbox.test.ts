// Task 3.8: the sandbox's profile, Seatbelt policy, bubblewrap arguments, and seccomp program,
// checked without running a sandbox (escape-corpus.test.ts runs them for real).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import type { FloorContext } from "@mermaide/policy";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  bwrapArgs,
  HOST_ARTIFACT_GRACE_MS,
  classifyAbi,
  CLONE_NAMESPACE_FLAGS,
  DENIED_SYSCALLS,
  describeLayers,
  detectLandlock,
  evaluateSeccomp,
  expandStorePattern,
  LANDLOCK_MIN_ABI,
  landlockArgs,
  landlockHelperCandidates,
  profileFromFloors,
  Sandbox,
  SANDBOX_LANDLOCK_HELPER,
  SANDBOX_PROXY_SOCKET,
  type Capability,
  SECCOMP,
  seatbeltArgs,
  seatbeltRegexForGlob,
  seccompBytes,
  seccompProgram,
  syscallNumber,
  type SeccompArch,
} from "../src/index.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mermaide-sandbox-unit-")));
for (const dir of ["ws/.mermaide", "home/.ssh", "home/.gnupg/private-keys-v1.d", "tmp"]) mkdirSync(join(base, dir), { recursive: true });
writeFileSync(join(base, "ws/.mermaide/permissions.yaml"), "");
writeFileSync(join(base, "home/.ssh/id_ed25519"), "");
writeFileSync(join(base, "home/.ssh/id_ed25519.pub"), "");
const floors: FloorContext = {
  workspace: join(base, "ws"),
  worktreeRoots: [join(base, "worktrees")],
  home: join(base, "home"),
  tempDirs: [join(base, "tmp")],
  protectedFiles: [join(base, "ws/.mermaide/permissions.yaml"), join(base, "ws/.mermaide/lock.json"), join(base, "config/permissions.yaml")],
  git: { defaultBranches: () => ["main"], currentBranch: () => null },
};
const profile = profileFromFloors(floors, { toolCaches: false });
afterAll(() => rmSync(base, { recursive: true, force: true }));
// Seatbelt (macOS), bubblewrap and Landlock (Linux) take POSIX paths: their argument builders
// never run on Windows, where the sandbox is off (see "on Windows" below).
const windows = process.platform === "win32";

describe("on Windows", () => {
  it("the sandbox reports itself off, with the reason windows", async () => {
    const sandbox = await Sandbox.detect({ detect: { platform: "win32", env: {} } });
    expect(sandbox.status()).toEqual({ available: false, mechanism: null, reason: "windows", detail: null, layers: [], landlock: null });
  });
});

describe("profileFromFloors", () => {
  it("writes the workspace, worktrees, and temp; keeps protected files inside them read-only; denies credential stores", () => {
    expect(profile.writable).toEqual([
      { path: join(base, "ws"), kind: "workspace" },
      { path: join(base, "worktrees"), kind: "worktree" },
      { path: join(base, "tmp"), kind: "temp" },
    ]);
    // The user's permissions.yaml is outside every writable root, so it's read-only already.
    expect(profile.readOnly).toEqual([join(base, "ws/.mermaide/permissions.yaml"), join(base, "ws/.mermaide/lock.json")]);
    expect(profile.denyRead.patterns).toContain(".ssh/id_*");
    expect(profile.network).toEqual({ kind: "none" });
    expect(profileFromFloors(floors, { network: ["registry.npmjs.org"] }).network).toEqual({ kind: "proxy", allow: ["registry.npmjs.org"] });
    expect(profileFromFloors(floors, { platform: "darwin" }).writable.filter((root) => root.kind === "cache").map((root) => root.path)).toContain(join(base, "home/.npm/_cacache"));
  });
});

describe.skipIf(windows)("seatbeltArgs", () => {
  const args = seatbeltArgs({ profile, proxyPort: null, argv: ["/bin/sh", "-c", "true"] });
  const policy = args[1] ?? "";
  it("passes paths as -D parameters and the command after --", () => {
    expect(args[0]).toBe("-p");
    expect(args).toContain(`-DWRITABLE_ROOT_0=${join(base, "ws")}`);
    expect(args).toContain(`-DWRITABLE_ROOT_0_RO_0=${join(base, "ws/.mermaide/permissions.yaml")}`);
    expect(args.slice(args.indexOf("--"))).toEqual(["--", "/bin/sh", "-c", "true"]);
  });
  it("starts from Codex's closed base policy and keeps its hardening", () => {
    expect(policy.startsWith("(version 1)")).toBe(true);
    expect(policy).toContain("(deny default)");
    expect(policy).toContain('(deny mach-lookup (xpc-service-name-prefix ""))');
    expect(policy).toContain("(deny system-fcntl (fcntl-command 80 110))");
    expect(policy).toContain('(require-not (literal (param "WRITABLE_ROOT_0_RO_0")))');
    expect(policy).toContain('(deny file-write-unlink (require-all (literal (param "WRITABLE_ROOT_0")) (vnode-type DIRECTORY)))');
    expect(policy).toMatch(/\(deny file-write-unlink \(require-all \(vnode-type DIRECTORY\) \(literal \(param "PROTECTED_ANCESTOR_0"\)\)\)\)/);
    expect(args).toContain(`-DPROTECTED_ANCESTOR_0=${join(base, "ws/.mermaide")}`);
  });
  it("denies creating a protected ancestor only while it's missing", () => {
    const missing = profileFromFloors({ ...floors, workspace: join(base, "tmp"), protectedFiles: [join(base, "tmp/.mermaide/lock.json")], tempDirs: [] }, { toolCaches: false });
    expect(seatbeltArgs({ profile: missing, proxyPort: null, argv: [] })[1]).toContain('(deny file-write-create (literal (param "PROTECTED_ANCESTOR_0")))');
    expect(policy).not.toContain("file-write-create");
  });
  it("has no network without a proxy, and only the proxy's port with one (no DNS)", () => {
    expect(policy).not.toContain("network-outbound");
    const withProxy = seatbeltArgs({ profile: { ...profile, network: { kind: "proxy", allow: ["example.com"] } }, proxyPort: 43127, argv: [] })[1] ?? "";
    expect(withProxy.match(/\(allow network-outbound[^\n]*/g)).toEqual(['(allow network-outbound (remote ip "localhost:43127"))']);
    expect(withProxy).not.toContain("*:53");
    expect(withProxy).toContain("com.apple.trustd.agent");
    // A proxy profile without a running proxy fails closed.
    expect(seatbeltArgs({ profile: { ...profile, network: { kind: "proxy", allow: ["example.com"] } }, proxyPort: null, argv: [] })[1]).not.toContain("network-outbound");
  });
  it("turns credential-store globs into anchored regexes", () => {
    expect(seatbeltRegexForGlob("/Users/me", ".ssh/id_*")).toBe("^/Users/me/\\.ssh/id_[^/]*$");
    expect(seatbeltRegexForGlob("/Users/me", "Library/Keychains/**")).toBe("^/Users/me/Library/Keychains(/.*)?$");
    expect(policy).toContain(`(deny file-read* (require-all (regex #"${seatbeltRegexForGlob(join(base, "home"), ".aws/credentials")}") (require-not (regex #"\\.pub$"))))`);
    const regex = new RegExp(seatbeltRegexForGlob("/Users/me", ".ssh/id_*"));
    expect(["/Users/me/.ssh/id_rsa", "/Users/me/.ssh/id_ed25519"].every((file) => regex.test(file))).toBe(true);
    expect(["/Users/me/.ssh/config", "/Users/me/.ssh/id_rsa/x", "/Users/meX/.ssh/id_rsa"].some((file) => regex.test(file))).toBe(false);
  });
});

describe.skipIf(windows)("bwrapArgs", () => {
  const input = { profile, argv: ["/bin/sh", "-c", "true"], cwd: join(base, "ws"), privateTmp: join(base, "private"), emptyFile: join(base, "empty"), deniedFile: join(base, "denied"), proxySocket: null, runtimeDir: null, landlockHelper: null };
  const { args, synthetic } = bwrapArgs(input);
  const joined = args.join(" ");
  it("mounts the system read-only, then the writable roots, then read-only carve-outs", () => {
    expect(args.slice(0, 6)).toEqual(["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev"]);
    expect(joined).toContain(`--bind ${join(base, "private")} /tmp`);
    expect(joined).toContain(`--bind ${join(base, "private")} ${join(base, "tmp")}`);
    expect(joined).toContain(`--bind ${join(base, "ws")} ${join(base, "ws")}`);
    // Missing roots can't be mount sources.
    expect(joined).not.toContain(join(base, "worktrees"));
    const rw = joined.indexOf(`--bind ${join(base, "ws")}`);
    expect(joined).toContain(`--bind ${join(base, "ws/.mermaide")} ${join(base, "ws/.mermaide")}`);
    expect(joined.indexOf(`--ro-bind ${join(base, "ws/.mermaide/permissions.yaml")}`)).toBeGreaterThan(rw);
  });
  it("blocks a missing protected file with an empty read-only file it cleans up later", () => {
    expect(joined).toContain(`--ro-bind ${join(base, "empty")} ${join(base, "ws/.mermaide/lock.json")}`);
    expect(synthetic).toEqual([{ path: join(base, "ws/.mermaide/lock.json"), kind: "file" }]);
    const missingDir = bwrapArgs({ ...input, profile: { ...profile, readOnly: [join(base, "ws/.config-x/a"), join(base, "ws/.config-x/b")] } });
    expect(missingDir.args.join(" ")).toContain(`--perms 555 --tmpfs ${join(base, "ws/.config-x")} --remount-ro ${join(base, "ws/.config-x")}`);
    expect(missingDir.synthetic).toEqual([{ path: join(base, "ws/.config-x"), kind: "directory" }]);
  });
  it("masks existing credential stores but not public keys", () => {
    expect(expandStorePattern(join(base, "home"), ".ssh/id_*")).toEqual([join(base, "home/.ssh/id_ed25519")]);
    expect(joined).toContain(`--ro-bind ${join(base, "empty")} ${join(base, "home/.ssh/id_ed25519")}`);
    expect(joined).toContain(`--tmpfs ${join(base, "home/.gnupg/private-keys-v1.d")}`);
    expect(joined).not.toContain("id_ed25519.pub");
  });
  it("unshares every namespace, loads the seccomp filter from fd 3, and drops capabilities", () => {
    for (const flag of ["--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--unshare-cgroup-try"]) expect(args).toContain(flag);
    expect(joined).toContain("--proc /proc");
    expect(joined).toContain(`--chdir ${join(base, "ws")}`);
    expect(joined).toContain("--seccomp 3 --cap-drop ALL -- /bin/sh -c true");
    expect(args).not.toContain("--share-net");
  });
  it("binds the proxy socket into the private /tmp", () => {
    expect(bwrapArgs({ ...input, proxySocket: "/host/proxy.sock" }).args.join(" ")).toContain(`--ro-bind /host/proxy.sock ${SANDBOX_PROXY_SOCKET}`);
  });
  it("binds this process's copy of the Landlock helper read-only into the private /tmp, after /tmp itself", () => {
    const hostCopy = "/host/proc-dir/landlock-helper";
    const withHelper = bwrapArgs({ ...input, argv: [SANDBOX_LANDLOCK_HELPER, "--rw", "/tmp", "--", "/bin/true"], landlockHelper: hostCopy }).args;
    const joined = withHelper.join(" ");
    expect(joined).toContain(`--ro-bind ${hostCopy} ${SANDBOX_LANDLOCK_HELPER}`);
    // Bound after the private /tmp, so it lands on top of it (a mount point the command can't replace).
    expect(SANDBOX_LANDLOCK_HELPER.startsWith("/tmp/")).toBe(true);
    expect(joined.indexOf(`${hostCopy} ${SANDBOX_LANDLOCK_HELPER}`)).toBeGreaterThan(joined.indexOf(`--bind ${join(base, "private")} /tmp`));
    // The host copy is named once, as the bind's source; the command runs the in-sandbox name.
    expect(withHelper.filter((arg) => arg === hostCopy)).toHaveLength(1);
    expect(withHelper.slice(withHelper.indexOf("--") + 1)[0]).toBe(SANDBOX_LANDLOCK_HELPER);
    // With Landlock off, nothing binds or names the helper.
    expect(args.join(" ")).not.toContain(SANDBOX_LANDLOCK_HELPER);
  });
});

describe("Landlock (the rules; landlock.test.ts runs the helper on Linux)", () => {
  mkdirSync(join(base, "ws/private"), { recursive: true });
  const withExcluded = profileFromFloors(floors, { toolCaches: false, excluded: [join(base, "ws/private")] });
  it.skipIf(windows)("passes /tmp, the temp folders, and the existing writable roots as --rw, and credential stores and excluded paths as --deny", () => {
    const args = landlockArgs(withExcluded);
    const pairs = args.reduce<[string, string][]>((all, value, index) => (index % 2 === 0 ? [...all, [value, args[index + 1] ?? ""]] : all), []);
    const rw = pairs.filter(([flag]) => flag === "--rw").map(([, value]) => value);
    const deny = pairs.filter(([flag]) => flag === "--deny").map(([, value]) => value);
    expect(rw).toEqual(expect.arrayContaining(["/tmp", join(base, "ws"), join(base, "tmp")]));
    // A root that doesn't exist isn't bound by bubblewrap, so it gets no rule.
    expect(rw).not.toContain(join(base, "worktrees"));
    expect(deny).toEqual(expect.arrayContaining([join(base, "home/.ssh/id_ed25519"), join(base, "home/.gnupg/private-keys-v1.d"), join(base, "ws/private")]));
    expect(deny).not.toContain(join(base, "home/.ssh/id_ed25519.pub"));
    expect(pairs.every(([flag]) => flag === "--rw" || flag === "--deny")).toBe(true);
  });
  it("reads the helper's --abi answer: a new enough ABI, none, too old, or garbage", () => {
    expect(classifyAbi("8\n", "")).toEqual({ state: "abi", abi: 8 });
    expect(classifyAbi("0\n", "landlock-helper: this kernel has no Landlock (ENOSYS)\n")).toEqual({ state: "off", reason: "kernel_unsupported", detail: "this kernel has no Landlock (ENOSYS)" });
    expect(classifyAbi("1\n", "")).toMatchObject({ state: "off", reason: "abi_too_old" });
    expect(classifyAbi("", "")).toMatchObject({ state: "off", reason: "helper_failed" });
    expect(LANDLOCK_MIN_ABI).toBe(2);
  });
  it.skipIf(windows)("looks for the helper where MERMAIDE_LANDLOCK_HELPER says (only there), next to the bundle, or in core/dist when run from source", () => {
    expect(landlockHelperCandidates({ MERMAIDE_LANDLOCK_HELPER: "/opt/x" }, "arm64")).toEqual(["/opt/x"]);
    expect(landlockHelperCandidates({}, "x64", "/app/resources/app/core/mermaide.mjs")).toEqual(["/app/resources/app/core/landlock-helper"]);
    expect(landlockHelperCandidates({}, "arm64", "/repo/core/packages/sandbox/src/landlock.ts")).toEqual(["/repo/core/packages/sandbox/src/landlock-helper", "/repo/core/dist/native/linux-arm64/landlock-helper"]);
  });
  const bubblewrap = (landlock: Extract<Capability, { mechanism: "bubblewrap" }>["landlock"]) => new Sandbox({ available: true, mechanism: "bubblewrap", executable: "/usr/bin/bwrap", arch: "arm64", landlock });
  it("the status lists landlock as a layer when it's on, and says why when it's off", () => {
    const on = bubblewrap({ state: "on", abi: 8, helper: "/h", bytes: new Uint8Array() }).status();
    expect(on).toEqual({ available: true, mechanism: "bubblewrap", reason: null, detail: null, layers: ["bubblewrap", "landlock", "seccomp"], landlock: { state: "on", abi: 8 } });
    expect(describeLayers(on)).toBe("bubblewrap: on, landlock: on (ABI 8), seccomp: on");
    const off = bubblewrap({ state: "off", reason: "helper_missing", detail: "not found: /h" }).status();
    expect(off).toMatchObject({ available: true, layers: ["bubblewrap", "seccomp"], landlock: { state: "off", reason: "helper_missing", detail: "not found: /h" } });
    expect(describeLayers(off)).toBe("bubblewrap: on, landlock: off (helper_missing: not found: /h), seccomp: on");
    expect(describeLayers(new Sandbox({ available: true, mechanism: "seatbelt", executable: "/usr/bin/sandbox-exec" }).status())).toBe("seatbelt: on");
    expect(describeLayers(new Sandbox({ available: false, reason: "bwrap_missing", detail: null }).status())).toBe("sandbox: off (bwrap_missing)");
  });
  it("MERMAIDE_LANDLOCK=off turns only Landlock off", async () => {
    expect(await detectLandlock({ env: { MERMAIDE_LANDLOCK: "off" }, arch: "arm64", bwrap: "/usr/bin/bwrap", bwrapProbe: [] })).toEqual({ state: "off", reason: "disabled", detail: "MERMAIDE_LANDLOCK=off" });
    expect(await detectLandlock({ env: { MERMAIDE_LANDLOCK_HELPER: join(base, "no-helper") }, arch: "arm64", bwrap: "/usr/bin/bwrap", bwrapProbe: [] })).toEqual({ state: "off", reason: "helper_missing", detail: `not found: ${join(base, "no-helper")}` });
  });
});

describe("excluded paths (R38)", () => {
  mkdirSync(join(base, "ws/secrets"), { recursive: true });
  writeFileSync(join(base, "ws/secrets/key.txt"), "k");
  writeFileSync(join(base, "ws/site.pem"), "p");
  const excluded = profileFromFloors(floors, { toolCaches: false, excluded: [join(base, "ws/secrets"), join(base, "ws/site.pem"), join(base, "ws/site.pem")] });
  it("the profile lists each excluded path once, and none without exclusions", () => {
    expect(excluded.denyRead.paths).toEqual([join(base, "ws/secrets"), join(base, "ws/site.pem")]);
    expect(profile.denyRead.paths).toEqual([]);
  });
  it.skipIf(windows)("Seatbelt denies reads and writes under each one, passed as parameters", () => {
    const args = seatbeltArgs({ profile: excluded, proxyPort: null, argv: [] });
    const policy = args[1] ?? "";
    expect(args).toContain(`-DEXCLUDED_0=${join(base, "ws/secrets")}`);
    expect(args).toContain(`-DEXCLUDED_1=${join(base, "ws/site.pem")}`);
    for (const index of [0, 1]) {
      expect(policy).toContain(`(deny file-read* (subpath (param "EXCLUDED_${index}")))`);
      expect(policy).toContain(`(deny file-write* (subpath (param "EXCLUDED_${index}")))`);
    }
    // The deny rules come after the allow-all reads, so they win.
    expect(policy.indexOf('(param "EXCLUDED_0")')).toBeGreaterThan(policy.indexOf("(allow file-read*)"));
  });
  it.skipIf(windows)("bubblewrap masks each one", () => {
    const joined = bwrapArgs({ profile: excluded, argv: ["/bin/true"], cwd: join(base, "ws"), privateTmp: join(base, "private"), emptyFile: join(base, "empty"), deniedFile: join(base, "denied"), proxySocket: null, runtimeDir: null, landlockHelper: null }).args.join(" ");
    expect(joined).toContain(`--perms 000 --tmpfs ${join(base, "ws/secrets")} --remount-ro ${join(base, "ws/secrets")}`);
    expect(joined).toContain(`--ro-bind ${join(base, "denied")} ${join(base, "ws/site.pem")}`);
    expect(joined.indexOf(`--tmpfs ${join(base, "ws/secrets")}`)).toBeGreaterThan(joined.indexOf(`--bind ${join(base, "ws")} ${join(base, "ws")}`));
  });
});

describe("seccompProgram", () => {
  const cases: SeccompArch[] = ["x64", "arm64"];
  const ALLOW = SECCOMP.RET.ALLOW;
  const EPERM = SECCOMP.RET.ERRNO | SECCOMP.EPERM;
  describe.each(cases)("%s", (arch) => {
    const program = seccompProgram(arch);
    const auditArch = SECCOMP.AUDIT_ARCH[arch];
    const call = (name: Parameters<typeof syscallNumber>[1], args: number[] = []) => evaluateSeccomp(program, { arch: auditArch, nr: syscallNumber(arch, name), args });
    it("denies ptrace, process_vm_*, io_uring, mounts, namespaces, bpf, and keyctl", () => {
      for (const name of DENIED_SYSCALLS) expect(call(name), name).toBe(EPERM);
    });
    it("denies clone with namespace flags, allows it for threads and forks, and answers clone3 with ENOSYS", () => {
      expect(call("clone", [0x10000000])).toBe(EPERM); // CLONE_NEWUSER
      expect(call("clone", [0x40000000 | 0x11])).toBe(EPERM); // CLONE_NEWNET
      expect(call("clone", [0x003d0f00])).toBe(ALLOW); // glibc pthread_create's flags
      expect(call("clone", [0x01200011])).toBe(ALLOW); // fork
      expect(call("clone3")).toBe(SECCOMP.RET.ERRNO | SECCOMP.ENOSYS);
    });
    it("allows only unix, inet, inet6, and netlink sockets", () => {
      for (const family of [1, 2, 10, 16]) expect(call("socket", [family]), String(family)).toBe(ALLOW);
      for (const family of [17, 40, 38, 3]) expect(call("socket", [family]), String(family)).toBe(EPERM); // packet, vsock, alg, ax25
      expect(call("socketpair", [40])).toBe(EPERM);
    });
    it("denies TIOCSTI and TIOCLINUX, and other ioctls pass", () => {
      expect(call("ioctl", [0, 0x5412])).toBe(EPERM);
      expect(call("ioctl", [0, 0x541c])).toBe(EPERM);
      expect(call("ioctl", [0, 0x5413])).toBe(ALLOW); // TIOCGWINSZ
    });
    it("denies every call from another architecture", () => {
      expect(evaluateSeccomp(program, { arch: 0x40000003, nr: 0 })).toBe(EPERM); // i386
    });
    it("allows every other system call (property)", () => {
      const special = new Set([...DENIED_SYSCALLS, "clone", "clone3", "socket", "socketpair", "ioctl"].map((name) => syscallNumber(arch, name as Parameters<typeof syscallNumber>[1])));
      fc.assert(
        fc.property(fc.integer({ min: 0, max: 1000 }).filter((nr) => !special.has(nr)), fc.array(fc.nat(), { maxLength: 6 }), (nr, args) => evaluateSeccomp(program, { arch: auditArch, nr, args }) === ALLOW),
        { numRuns: 500 },
      );
    });
    it("is 8 bytes per instruction, little-endian", () => {
      const bytes = seccompBytes(arch);
      expect(bytes.length).toBe(program.length * 8);
      expect(bytes.readUInt32LE(12)).toBe(auditArch);
    });
  });
  it("denies x32 system calls on x86_64", () => {
    expect(evaluateSeccomp(seccompProgram("x64"), { arch: SECCOMP.AUDIT_ARCH.x64, nr: 0x40000000 + 39 })).toBe(SECCOMP.RET.ERRNO | SECCOMP.EPERM);
    expect(CLONE_NAMESPACE_FLAGS & 0x100).toBe(0); // CLONE_VM isn't a namespace flag
  });
});

describe("Sandbox without an OS sandbox", () => {
  const off = new Sandbox({ available: false, reason: "bwrap_missing", detail: null });
  it("reports why it's off", () => {
    expect(off.status()).toEqual({ available: false, mechanism: null, reason: "bwrap_missing", detail: null, layers: [], landlock: null });
  });
  it("passes commands through unchanged, marked unsandboxed", async () => {
    const wrapped = await off.wrap({ file: "/bin/sh", args: ["-c", "true"], env: { A: "1" }, cwd: base }, profile, { label: "test" });
    expect(wrapped).toMatchObject({ command: "/bin/sh", args: ["-c", "true"], env: { A: "1" }, cwd: base, sandboxed: false });
    await wrapped.release();
  });
  it("needs Egress for a network profile when the sandbox is on", async () => {
    const on = new Sandbox({ available: true, mechanism: "seatbelt", executable: "/usr/bin/sandbox-exec" });
    await expect(on.wrap({ file: "/bin/true", args: [], env: {}, cwd: base }, { ...profile, network: { kind: "proxy", allow: ["example.com"] } }, { label: "test" })).rejects.toThrow(/Egress/);
  });
});

// Task 3.9: bwrap creates a mount target on the host for a missing protected path when the
// process starts (nothing is started here, so the test puts it there as bwrap does: an empty
// 0444 file), and `release()` removes it. File watchers ask `isHostArtifact` so it isn't
// reported as an edit; tools/test/shell.test.ts runs it for real under bubblewrap.
describe("the sandbox's host artifacts", () => {
  const lock = join(base, "ws/.mermaide/lock.json");
  const bwrap = new Sandbox({ available: true, mechanism: "bubblewrap", executable: "/usr/bin/bwrap", arch: "arm64", landlock: { state: "off", reason: "disabled", detail: null } });
  const wrap = () => bwrap.wrap({ file: "/bin/true", args: [], env: {}, cwd: join(base, "ws") }, profile, { label: "test" });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(lock, { force: true });
  });

  it("counts the mount target for a missing lock.json while it's in use, and its removal just after", async () => {
    expect(Sandbox.isHostArtifact(lock)).toBe(false);
    const first = await wrap();
    const second = await wrap();
    writeFileSync(lock, "", { mode: 0o444 });
    expect(Sandbox.isHostArtifact(lock)).toBe(true);
    expect(bwrap.isHostArtifact(lock)).toBe(true);
    expect(Sandbox.isHostArtifact(join(base, "ws/.mermaide/permissions.yaml"))).toBe(false);
    expect(Sandbox.isHostArtifact(join(base, "ws/made.txt"))).toBe(false);
    // The other process still uses it.
    await first.release();
    expect(existsSync(lock)).toBe(true);
    await second.release();
    expect(existsSync(lock)).toBe(false);
    // Its delete event arrives after the removal, and is still the sandbox's.
    expect(Sandbox.isHostArtifact(lock)).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + HOST_ARTIFACT_GRACE_MS + 1);
    expect(Sandbox.isHostArtifact(lock)).toBe(false);
  });

  it("reports a real lock.json at that path, while it's in use and after", async () => {
    const wrapped = await wrap();
    writeFileSync(lock, "", { mode: 0o444 });
    // Another writer (the Core's lock.json writer, the user) replaces it with real content.
    rmSync(lock);
    writeFileSync(lock, '{"version":1}');
    expect(Sandbox.isHostArtifact(lock)).toBe(false);
    await wrapped.release();
    expect(readFileSync(lock, "utf8")).toBe('{"version":1}');
    expect(Sandbox.isHostArtifact(lock)).toBe(false);
    // Deleting it later is a real change too, even within the grace period.
    rmSync(lock);
    expect(Sandbox.isHostArtifact(lock)).toBe(false);
  });
});
