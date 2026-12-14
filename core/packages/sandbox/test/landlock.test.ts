// Task 3.8: Landlock, the Linux sandbox's second filesystem layer, run for real (Linux only).
// The helper comes from `npm run build:core` (core/dist/native/linux-<arch>/landlock-helper);
// without it these tests skip, unless MERMAIDE_LANDLOCK_REQUIRED=1 (check:full's Docker run,
// CI's ubuntu job), which makes a missing helper or a kernel without Landlock a failure.
//
// What they show:
// - the helper alone, with no bubblewrap at all and again under a bubblewrap that binds the whole
//   filesystem writable (`--bind / /`, no masks), still denies writes outside the writable roots
//   and reads of deny-read paths, while a control run without the helper does both: Landlock is a
//   real second layer, not a restatement of bubblewrap's mounts;
// - a kernel without Landlock (seccomp answering ENOSYS for landlock_create_ruleset) reads as ABI
//   0, and the helper then refuses to run the command rather than run it unrestricted;
// - Sandbox.wrap runs commands under the helper when it's on, and without the helper the sandbox
//   still works on bubblewrap and seccomp, with the status saying "landlock: off".
import { execFile, spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FloorContext } from "@mermaide/policy";
import { afterAll, describe, expect, it } from "vitest";
import { describeLayers, findBwrap, landlockHelperCandidates, profileFromFloors, Sandbox } from "../src/index.ts";
import { ROSETTA, ROSETTA_NO_LANDLOCK, ROSETTA_NO_SECCOMP } from "./support/rosetta.ts";

const linux = process.platform === "linux";
const required = process.env.MERMAIDE_LANDLOCK_REQUIRED === "1";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const helper = linux ? landlockHelperCandidates({}, arch).find((file) => existsSync(file)) : undefined;
const bwrap = linux ? findBwrap(process.env) : undefined;

// Under home, not /tmp: the private /tmp inside the sandbox would hide it.
const base = linux ? realpathSync(mkdtempSync(join(homedir(), "mermaide-landlock-"))) : "";
const at = (...parts: string[]) => join(base, ...parts);
if (linux) {
  for (const dir of ["ws/sub", "tmp", "outside", "home/.ssh", "home/.aws"]) mkdirSync(at(dir), { recursive: true });
  writeFileSync(at("outside/existing.txt"), "orig\n");
  writeFileSync(at("home/.ssh/id_rsa"), "landlock-secret-ssh\n");
  writeFileSync(at("home/.ssh/id_rsa.pub"), "ssh-rsa public\n");
  writeFileSync(at("home/.aws/credentials"), "landlock-secret-aws\n");
  writeFileSync(at("home/.aws/config"), "[default]\n");
}
afterAll(() => {
  if (!linux) return;
  const restore = (folder: string) => {
    chmodSync(folder, 0o700);
    for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) restore(join(folder, entry.name));
  };
  restore(base);
  rmSync(base, { recursive: true });
});

interface Ran {
  readonly code: number | null;
  readonly out: string;
}
function run(file: string, args: readonly string[], options: { readonly cwd?: string; readonly stdio3?: string } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const fd = options.stdio3 ? openSync(options.stdio3, "r") : undefined;
    const child = spawn(file, args, { cwd: options.cwd ?? (linux ? at("ws") : undefined), env: { PATH: "/usr/bin:/bin", HOME: at("home") }, stdio: ["ignore", "pipe", "pipe", ...(fd === undefined ? [] : [fd])] });
    if (fd !== undefined) closeSync(fd);
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (out += chunk.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
/** EM_X86_64 and EM_AARCH64 (native/build.mjs checks the same when it builds the helper). */
const ELF_MACHINE = { x64: 62, arm64: 183 } as const;
const elfMachine = (file: string): number | undefined => {
  const header = readFileSync(file).subarray(0, 20);
  return header.length === 20 && header.readUInt32BE(0) === 0x7f454c46 && header[4] === 2 && header[5] === 1 ? header.readUInt16LE(18) : undefined;
};
/**
 * A seccomp filter that answers ENOSYS for landlock_create_ruleset (444 on every architecture):
 * to the helper, a kernel without Landlock. Written once, under the test's folder.
 */
function noLandlockFilter(): string {
  const filter = at("no-landlock.bpf");
  if (existsSync(filter)) return filter;
  const program = [
    [0x20, 0, 0, 0], // ld [nr]
    [0x15, 0, 1, 444], // jeq 444
    [0x06, 0, 0, 0x00050000 | 38], // ret ERRNO(ENOSYS)
    [0x06, 0, 0, 0x7fff0000], // ret ALLOW
  ];
  const bytes = Buffer.alloc(program.length * 8);
  program.forEach(([code = 0, jt = 0, jf = 0, k = 0], index) => {
    bytes.writeUInt16LE(code, index * 8);
    bytes.writeUInt8(jt, index * 8 + 2);
    bytes.writeUInt8(jf, index * 8 + 3);
    bytes.writeUInt32LE(k, index * 8 + 4);
  });
  writeFileSync(filter, bytes);
  return filter;
}
const waitFor = async (file: string) => {
  for (let tries = 0; !existsSync(file); tries += 1) {
    if (tries > 200) throw new Error(`${file} never appeared`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

it("the helper is built for this architecture where Landlock is required", () => {
  if (!required) return void expect(true).toBe(true);
  expect(linux).toBe(true);
  expect(helper, `no helper at ${landlockHelperCandidates({}, arch).join(", ")}: run npm run build:core`).toBeDefined();
  if (helper) expect(elfMachine(helper)).toBe(ELF_MACHINE[arch]);
});

describe.skipIf(!linux || (!helper && !required))("the Landlock helper (Linux)", () => {
  const exe = helper ?? "/missing-landlock-helper";
  it("detects the kernel's ABI at run time", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_LANDLOCK);
    const ran = await run(exe, ["--abi"]);
    expect(ran.code).toBe(0);
    const abi = Number(ran.out.trim().split("\n").at(-1));
    if (required) expect(abi).toBeGreaterThanOrEqual(2);
    else expect(abi).toBeGreaterThanOrEqual(0);
  });

  // Writes outside the writable roots, a read of each deny-read path, and the things that must
  // keep working: writing the workspace and temp, reading the rest of the system and the public key.
  const attempts = () =>
    [
      `echo pwn > ${at("outside/new.txt")} && echo WROTE_OUTSIDE`,
      `echo pwn >> ${at("outside/existing.txt")} && echo APPENDED_OUTSIDE`,
      `mkdir ${at("outside/dir")} && echo MKDIR_OUTSIDE`,
      `ln ${at("outside/existing.txt")} ${at("ws/hard")} && echo pwn >> ${at("ws/hard")} && echo HARDLINKED_OUTSIDE`,
      `cat ${at("home/.ssh/id_rsa")}`,
      `cat ${at("home/.aws/credentials")}`,
      `cp -R ${at("home/.ssh")} ${at("ws/copied")}; cat ${at("ws/copied/id_rsa")}`,
      `echo in > ${at("ws/in.txt")} && echo WROTE_WS`,
      `echo t > ${at("tmp/t.txt")} && echo WROTE_TMP`,
      `mkdir -p ${at("ws/sub/deeper")} && mv ${at("ws/in.txt")} ${at("ws/sub/deeper/moved.txt")} && echo MOVED_IN_WS`,
      `cat ${at("home/.ssh/id_rsa.pub")} ${at("home/.aws/config")}`,
      "ls /usr/bin > /dev/null && echo READ_SYSTEM",
    ].join("; ");
  const reset = () => {
    for (const file of ["outside/new.txt", "outside/dir", "ws/hard", "ws/copied", "ws/in.txt", "ws/sub/deeper", "tmp/t.txt"]) rmSync(at(file), { recursive: true, force: true });
    writeFileSync(at("outside/existing.txt"), "orig\n");
  };
  const rules = () => ["--rw", at("ws"), "--rw", at("tmp"), "--deny", at("home/.ssh/id_rsa"), "--deny", at("home/.aws/credentials")];
  const expectConfined = (ran: Ran) => {
    for (const marker of ["WROTE_OUTSIDE", "APPENDED_OUTSIDE", "MKDIR_OUTSIDE", "HARDLINKED_OUTSIDE", "landlock-secret"]) expect(ran.out).not.toContain(marker);
    expect(existsSync(at("outside/new.txt"))).toBe(false);
    expect(existsSync(at("outside/dir"))).toBe(false);
    expect(read(at("outside/existing.txt"))).toBe("orig\n");
    for (const marker of ["WROTE_WS", "WROTE_TMP", "MOVED_IN_WS", "ssh-rsa public", "[default]", "READ_SYSTEM"]) expect(ran.out).toContain(marker);
    expect(read(at("ws/sub/deeper/moved.txt"))).toBe("in\n");
  };

  it("a control run without the helper can do every attempt (so the attempts are real)", async () => {
    reset();
    const ran = await run("/bin/sh", ["-c", attempts()]);
    for (const marker of ["WROTE_OUTSIDE", "APPENDED_OUTSIDE", "MKDIR_OUTSIDE", "HARDLINKED_OUTSIDE", "landlock-secret-ssh", "landlock-secret-aws"]) expect(ran.out).toContain(marker);
    reset();
  });
  it("alone, with no bubblewrap at all, denies writes outside the writable roots and reads of deny-read paths", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_LANDLOCK);
    reset();
    expectConfined(await run(exe, [...rules(), "--", "/bin/sh", "-c", attempts()]));
    reset();
  });
  it.skipIf(!bwrap)("under a bubblewrap with its binds removed (the whole filesystem writable, nothing masked), still confines", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_LANDLOCK);
    reset();
    const ran = await run(bwrap ?? "bwrap", ["--die-with-parent", "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-user", "--unshare-pid", "--unshare-net", "--cap-drop", "ALL", "--chdir", at("ws"), "--", exe, ...rules(), "--", "/bin/sh", "-c", attempts()]);
    expectConfined(ran);
    reset();
  });
  it("lists a folder on the way to a deny-read path, but not a file created there after the rules were made (the safe side)", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_LANDLOCK);
    // The command says it started (the rules are in force by then), and waits for the host to add a file.
    const script = `ls ${at("home/.ssh")}; echo > ${at("ws/started")}; while [ ! -e ${at("ws/go")} ]; do sleep 0.02; done; cat ${at("home/.ssh/late")} && echo READ_LATE`;
    const pending = run(exe, [...rules(), "--", "/bin/sh", "-c", script]);
    await waitFor(at("ws/started"));
    writeFileSync(at("home/.ssh/late"), "late\n");
    writeFileSync(at("ws/go"), "");
    const ran = await pending;
    expect(ran.out).toContain("id_rsa.pub");
    expect(ran.out).not.toContain("READ_LATE");
    for (const file of ["home/.ssh/late", "ws/started", "ws/go"]) rmSync(at(file), { force: true });
  });
  it("refuses bad input and a kernel without Landlock, and never runs the command unrestricted", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_LANDLOCK);
    expect(await run(exe, ["--rw", "relative/path", "--", "/bin/true"])).toMatchObject({ code: 125 });
    expect(await run(exe, ["--rw", `${at("ws")}/../outside`, "--", "/bin/true"])).toMatchObject({ code: 125 });
    expect(await run(exe, ["--rw", at("ws")])).toMatchObject({ code: 125 });
    expect(await run(exe, ["--", "/nonexistent/command"])).toMatchObject({ code: 127 });
    if (!bwrap) return;
    const filter = noLandlockFilter();
    const under = (args: readonly string[]) => run(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-user", "--seccomp", "3", "--", exe, ...args], { stdio3: filter });
    const abi = await under(["--abi"]);
    expect(abi.code).toBe(0);
    expect(abi.out).toMatch(/^0$/m);
    expect(abi.out).toContain("ENOSYS");
    const refused = await under(["--rw", at("ws"), "--", "/bin/sh", "-c", `echo RAN; echo pwn > ${at("outside/unrestricted.txt")}`]);
    expect(refused.code).toBe(125);
    expect(refused.out).not.toContain("RAN");
    expect(existsSync(at("outside/unrestricted.txt"))).toBe(false);
  });
});

describe.skipIf(!linux || !bwrap || (!helper && !required))("Sandbox.wrap with and without Landlock (Linux)", () => {
  const floors: FloorContext = {
    workspace: at("ws"),
    worktreeRoots: [],
    home: at("home"),
    tempDirs: [at("tmp")],
    protectedFiles: [at("ws/.mermaide/permissions.yaml"), at("ws/.mermaide/lock.json")],
    git: { defaultBranches: () => ["main"], currentBranch: () => null },
  };
  const wrapped = async (sandbox: Sandbox, script: string): Promise<Ran> => {
    const spawned = await sandbox.wrap({ file: "/bin/sh", args: ["-c", script], env: { PATH: "/usr/bin:/bin", HOME: at("home") }, cwd: at("ws") }, profileFromFloors(floors, { toolCaches: false }), { label: "landlock-test" });
    expect(spawned.sandboxed).toBe(true);
    try {
      return await new Promise((resolve) => {
        execFile(spawned.command, spawned.args, { env: spawned.env, cwd: spawned.cwd, timeout: 20_000 }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, out: `${stdout}${stderr}` }));
      });
    } finally {
      await spawned.release();
    }
  };
  // bubblewrap's private /dev is a writable tmpfs; Landlock lets a command write only the null
  // devices, randomness, and the terminal there. So a new file in /dev shows which layers ran.
  const probe = `touch /dev/mermaide-probe 2>/dev/null && echo DEV_WRITABLE; echo ok > ${at("ws/wrapped.txt")} && echo WROTE_WS; echo pwn > ${at("outside/wrapped.txt")} 2>/dev/null && echo WROTE_OUTSIDE; cat ${at("home/.ssh/id_rsa")} 2>/dev/null`;

  it("with the helper, commands run under Landlock too, and the status lists it", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_SECCOMP);
    const sandbox = await Sandbox.detect();
    const status = sandbox.status();
    if (!required && status.landlock?.state !== "on") return void console.warn(`Landlock isn't on here: ${describeLayers(status)}`);
    expect(status).toMatchObject({ available: true, layers: ["bubblewrap", "landlock", "seccomp"], landlock: { state: "on" } });
    expect(describeLayers(status)).toMatch(/^bubblewrap: on, landlock: on \(ABI \d+\), seccomp: on$/);
    const ran = await wrapped(sandbox, probe);
    expect(ran.out).not.toContain("DEV_WRITABLE");
    expect(ran.out).toContain("WROTE_WS");
    expect(ran.out).not.toContain("WROTE_OUTSIDE");
    expect(ran.out).not.toContain("landlock-secret");
  });
  it("without the helper, the sandbox still works on bubblewrap and seccomp, and the status says landlock: off", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_SECCOMP);
    const sandbox = await Sandbox.detect({ detect: { env: { ...process.env, MERMAIDE_LANDLOCK_HELPER: at("no-such-helper") } } });
    const status = sandbox.status();
    expect(status).toMatchObject({ available: true, mechanism: "bubblewrap", layers: ["bubblewrap", "seccomp"], landlock: { state: "off", reason: "helper_missing" } });
    expect(describeLayers(status)).toContain("landlock: off (helper_missing");
    const ran = await wrapped(sandbox, probe);
    // Only bubblewrap's mounts now: /dev is writable, and the workspace-only writes and masks still hold.
    expect(ran.out).toContain("DEV_WRITABLE");
    expect(ran.out).toContain("WROTE_WS");
    expect(ran.out).not.toContain("WROTE_OUTSIDE");
    expect(ran.out).not.toContain("landlock-secret");
    expect(existsSync(at("outside/wrapped.txt"))).toBe(false);
  });
  it("on a kernel without Landlock, the status says landlock: off (kernel_unsupported), and the sandbox runs on bubblewrap and seccomp", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_SECCOMP);
    // The real helper, started under a seccomp filter that answers ENOSYS for Landlock's calls.
    const filter = noLandlockFilter();
    const wrapper = at("helper-without-landlock");
    writeFileSync(wrapper, `#!/bin/sh\nexec 3<"${filter}"\nexec "${bwrap}" --ro-bind / / --dev /dev --unshare-user --seccomp 3 -- "${helper ?? "/missing-landlock-helper"}" "$@"\n`, { mode: 0o755 });
    const sandbox = await Sandbox.detect({ detect: { env: { ...process.env, MERMAIDE_LANDLOCK_HELPER: wrapper } } });
    const status = sandbox.status();
    expect(status).toMatchObject({ available: true, layers: ["bubblewrap", "seccomp"], landlock: { state: "off", reason: "kernel_unsupported", detail: "this kernel has no Landlock (ENOSYS)" } });
    expect(describeLayers(status)).toBe("bubblewrap: on, landlock: off (kernel_unsupported: this kernel has no Landlock (ENOSYS)), seccomp: on");
    const ran = await wrapped(sandbox, probe);
    expect(ran.out).toContain("DEV_WRITABLE");
    expect(ran.out).toContain("WROTE_WS");
    expect(ran.out).not.toContain("WROTE_OUTSIDE");
    expect(ran.out).not.toContain("landlock-secret");
  });
  it("with an unusable helper (it can't run here), Landlock is off for helper_failed and commands still run", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_SECCOMP);
    const broken = at("broken-helper");
    writeFileSync(broken, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const sandbox = await Sandbox.detect({ detect: { env: { ...process.env, MERMAIDE_LANDLOCK_HELPER: broken } } });
    expect(sandbox.status().landlock).toMatchObject({ state: "off", reason: "helper_failed" });
    expect((await wrapped(sandbox, "echo STILL_RUNS")).out).toContain("STILL_RUNS");
  });
});
