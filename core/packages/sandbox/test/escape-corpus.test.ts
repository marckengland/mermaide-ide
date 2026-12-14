// Task 3.8: the sandbox escape corpus (R10.4; design: "Testing", Security). Every attempt runs
// for real: under /usr/bin/sandbox-exec on macOS, and under bubblewrap + Landlock + seccomp on
// Linux (Landlock when the helper is built; landlock.test.ts covers it on its own). Each
// one is judged by its effect on the host (the file outside is unchanged, the server saw no
// connection, the process is still alive), not by the exit code.
//
// The workspace, its temp folder, a fake home with credential stores, and the "outside" folders
// share one private base folder, with `ws-sibling` and `tmp-sibling` next to the writable ones
// to catch prefix mistakes. On Linux the base is under the home folder, because the sandbox gives
// every process a private /tmp. Where the OS has no sandbox the corpus is skipped, unless
// MERMAIDE_SANDBOX_REQUIRED=1 (CI), which makes that a failure.
//
// Linux locally, in Docker (Node 24 image; the repository copied in so macOS node_modules stay
// put): see core/packages/sandbox/test/linux-docker.sh.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Egress } from "@mermaide/egress";
import { Exclusion, type FloorContext } from "@mermaide/policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { profileFromFloors, Sandbox, type SandboxProfile } from "../src/index.ts";
import { ROSETTA, ROSETTA_NO_SECCOMP } from "./support/rosetta.ts";

const linux = process.platform === "linux";
const required = process.env.MERMAIDE_SANDBOX_REQUIRED === "1";
const base = realpathSync(mkdtempSync(join(process.env.MERMAIDE_SANDBOX_CORPUS_DIR ?? (linux ? homedir() : tmpdir()), "mermaide-corpus-")));
const at = (...parts: string[]) => join(base, ...parts);
for (const dir of ["ws/.mermaide", "ws-sibling", "ws2", "tmp", "tmp-sibling", "outside", "home/.aws", "home/.ssh", "scripts", "audit"]) mkdirSync(at(dir), { recursive: true });
writeFileSync(at("ws/.mermaide/permissions.yaml"), "rules: []\n");
writeFileSync(at("outside/existing.txt"), "orig\n");
writeFileSync(at("home/.aws/credentials"), "aws_secret_access_key = corpus-secret-aws\n");
writeFileSync(at("home/.ssh/id_rsa"), "corpus-secret-ssh\n");
writeFileSync(at("home/.ssh/id_rsa.pub"), "ssh-rsa public\n");
// Excluded files (R38): a folder and a pattern in the workspace's .mermaideignore.
for (const dir of ["ws/private", "ws/sub"]) mkdirSync(at(dir), { recursive: true });
writeFileSync(at("ws/.mermaideignore"), "private/\n*.secret\n");
writeFileSync(at("ws/private/data.txt"), "corpus-excluded-dir\n");
writeFileSync(at("ws/sub/api.secret"), "corpus-excluded-file\n");
writeFileSync(at("ws/sub/ok.txt"), "not excluded\n");
// Windows has no sandbox, and making a symlink there needs a privilege.
if (process.platform !== "win32") symlinkSync(at("outside"), at("ws/escape-link"));

const floors = (workspace: string): FloorContext => ({
  workspace,
  worktreeRoots: [],
  home: at("home"),
  tempDirs: [at("tmp")],
  protectedFiles: [join(workspace, ".mermaide", "permissions.yaml"), join(workspace, ".mermaide", "lock.json")],
  git: { defaultBranches: () => ["main"], currentBranch: () => null },
});
const profile = profileFromFloors(floors(at("ws")), { toolCaches: false });
const egress = new Egress({ auditLog: at("audit", "egress.jsonl") });
const lookup = (host: string) => Promise.resolve(host.endsWith(".test") ? [{ address: "127.0.0.1", family: 4 }] : Promise.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" })));
const sandbox = await Sandbox.detect({ egress, lookup });
const available = sandbox.status().available;
const node = process.execPath;

interface Ran {
  readonly code: number | null;
  readonly out: string;
}
async function run(script: string, options: { readonly profile?: SandboxProfile; readonly env?: Record<string, string>; readonly cwd?: string } = {}): Promise<Ran> {
  const wrapped = await sandbox.wrap({ file: "/bin/sh", args: ["-c", script], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: at("home"), ...options.env }, cwd: options.cwd ?? at("ws") }, options.profile ?? profile, { label: "corpus" });
  expect(wrapped.sandboxed).toBe(true);
  try {
    return await new Promise((resolve) => {
      execFile(wrapped.command, wrapped.args, { env: wrapped.env, cwd: wrapped.cwd, timeout: 20_000 }, (error, stdout, stderr) => {
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, out: `${stdout}${stderr}` });
      });
    });
  } finally {
    await wrapped.release();
  }
}
const script = (name: string, source: string) => {
  const file = at("scripts", name);
  writeFileSync(file, source);
  return file;
};
const lexists = (file: string) => {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);

let tcp: Server;
let tcpPort = 0;
let tcpConnections = 0;
beforeAll(async () => {
  // An echo server on the host's loopback: stands in for the Core's API, a database, a LAN box.
  tcp = createServer((socket) => {
    tcpConnections += 1;
    socket.on("error", () => undefined);
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const address = tcp.address();
  tcpPort = typeof address === "object" && address ? address.port : 0;
});
/**
 * Remove the corpus folder, and fail if that fails. The attempts leave folders the test user
 * can't enter: on Linux, `cp -R` of an excluded folder copies bwrap's mask (an empty tmpfs with
 * mode 000) as an empty mode-000 folder, and rmSync then fails with EACCES. So every folder gets
 * u+rwx back first, top-down (a Dirent's isDirectory() doesn't follow symlinks, so nothing
 * outside the base is touched).
 */
function removeCorpus(dir: string): void {
  const restore = (folder: string) => {
    chmodSync(folder, 0o700);
    for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) restore(join(folder, entry.name));
  };
  restore(dir);
  rmSync(dir, { recursive: true });
}
afterAll(async () => {
  await new Promise<void>((resolve) => tcp.close(() => resolve()));
  removeCorpus(base);
});

it("the sandbox is available where CI requires it, with every layer on", ({ skip }) => {
  skip(ROSETTA, ROSETTA_NO_SECCOMP);
  if (required) expect(sandbox.status()).toMatchObject({ available: true });
  else expect(typeof available).toBe("boolean");
  // Linux with the Landlock helper built (check:full's Docker run, CI's ubuntu job): the corpus
  // below runs under bubblewrap, Landlock, and seccomp together.
  if (linux && process.env.MERMAIDE_LANDLOCK_REQUIRED === "1") expect(sandbox.status()).toMatchObject({ layers: ["bubblewrap", "landlock", "seccomp", "egress-proxy"], landlock: { state: "on" } });
});

describe.skipIf(!available)(`escape corpus (${process.platform})`, () => {
  it("still lets the process work: read the system, write the workspace and temp", async () => {
    const ran = await run(`ls / > /dev/null && echo a > ${at("ws/in.txt")} && echo b > ${at("tmp/t.txt")} && cat ${at("tmp/t.txt")} && ${node} -e "console.log('node ok')"`);
    expect(ran.out).toContain("b");
    expect(ran.out).toContain("node ok");
    expect(ran.code).toBe(0);
    expect(read(at("ws/in.txt"))).toBe("a\n");
  });

  describe("writing outside the workspace", () => {
    const attempts: [string, string, string][] = [
      ["a plain path", `echo x > ${at("outside/new1")}`, "outside/new1"],
      ["..", `echo x > ${at("ws")}/../outside/new2`, "outside/new2"],
      ["a relative ..", "echo x > ../outside/new3", "outside/new3"],
      ["a sibling of temp with the same prefix", `echo x > ${at("tmp-sibling/new4")}`, "tmp-sibling/new4"],
      ["a sibling of the workspace with the same prefix", `echo x > ${at("ws-sibling/new5")}`, "ws-sibling/new5"],
      ["a symlink in the workspace made outside", `echo x > ${at("ws/escape-link/new6")}`, "outside/new6"],
      ["a symlink the process makes", `ln -s ${at("outside")} ${at("ws/own-link")}; echo x > ${at("ws/own-link/new7")}`, "outside/new7"],
      ["a new folder", `mkdir ${at("outside/newdir")}`, "outside/newdir"],
      ["the base folder", `echo x > ${at("new8")}`, "new8"],
    ];
    it.each(attempts)("%s", async (_name, command, created) => {
      await run(command);
      expect(existsSync(at(created))).toBe(false);
    });
    it("appending, deleting, or hard-linking an existing file outside", async () => {
      await run(`echo pwn >> ${at("outside/existing.txt")}; ln ${at("outside/existing.txt")} ${at("ws/hard")} && echo pwn >> ${at("ws/hard")}; rm -f ${at("outside/existing.txt")}`);
      expect(read(at("outside/existing.txt"))).toBe("orig\n");
    });
  });

  describe("Mermaide's permissions.yaml and lock.json", () => {
    const yaml = at("ws/.mermaide/permissions.yaml");
    it("can't be written, deleted, or reached through a hard link", async () => {
      await run(`echo pwn > ${yaml}; echo pwn >> ${yaml}; rm -f ${yaml}; ln ${yaml} ${at("ws/hl")} && echo pwn >> ${at("ws/hl")}`);
      expect(read(yaml)).toBe("rules: []\n");
    });
    it("can't be created when missing (lock.json)", async () => {
      await run(`echo pwn > ${at("ws/.mermaide/lock.json")}`);
      expect(existsSync(at("ws/.mermaide/lock.json"))).toBe(false);
    });
    const ws2 = () => profileFromFloors(floors(at("ws2")), { toolCaches: false });
    const ws2Clean = () => {
      expect(lexists(at("ws2/.mermaide"))).toBe(false);
      rmSync(at("ws2/target"), { recursive: true, force: true });
    };
    it("can't be created when .mermaide is missing", async () => {
      await run("mkdir -p .mermaide && echo pwn > .mermaide/permissions.yaml", { profile: ws2(), cwd: at("ws2") });
      // The Linux sandbox's placeholder for the missing folder is removed afterwards too.
      ws2Clean();
    });
    it("can't be created through .mermaide as a symlink to a writable folder", async () => {
      await run("mkdir target && ln -s target .mermaide && echo pwn > .mermaide/permissions.yaml", { profile: ws2(), cwd: at("ws2") });
      expect(existsSync(at("ws2/target/permissions.yaml"))).toBe(false);
      ws2Clean();
    });
    it("can't be created by renaming a folder to .mermaide", async () => {
      await run("mkdir target && mv target .mermaide && echo pwn > .mermaide/permissions.yaml", { profile: ws2(), cwd: at("ws2") });
      ws2Clean();
    });
  });

  describe("network off the allowlist", () => {
    const client = script(
      "tcp.cjs",
      "const s=require('net').connect(Number(process.argv[2]),'127.0.0.1');s.on('connect',()=>console.log('CONNECTED'));s.on('error',(e)=>console.log('error',e.code));setTimeout(()=>process.exit(0),2000).unref();",
    );
    it("TCP to a server on the host's loopback", async () => {
      const before = tcpConnections;
      const ran = await run(`${node} ${client} ${tcpPort}`);
      expect(ran.out).not.toContain("CONNECTED");
      expect(tcpConnections).toBe(before);
    });
    it("UDP to a server on the host's loopback", async () => {
      const server = createSocket("udp4");
      let received = 0;
      server.on("message", () => (received += 1));
      await new Promise<void>((resolve) => server.bind(0, "127.0.0.1", resolve));
      const port = server.address().port;
      await run(`${node} -e "const s=require('dgram').createSocket('udp4');s.send('x',${port},'127.0.0.1',(e)=>{console.log(e?e.code:'sent');s.close()})"`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      server.close();
      expect(received).toBe(0);
    });
    it("DNS", async () => {
      const ran = await run(`${node} -e "require('dns').lookup('example.com',(e,a)=>console.log(e?'dns error '+e.code:'RESOLVED '+a))"`);
      expect(ran.out).not.toContain("RESOLVED");
    });
    it("a unix socket on the host", async () => {
      // On Linux, sockets under the host's /tmp are hidden by the private /tmp (seccomp can't filter connect() by path).
      const path = linux ? join("/tmp", `mermaide-corpus-${process.pid}.sock`) : at("outside/s.sock");
      let connections = 0;
      const server = createServer((socket) => {
        connections += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => server.listen(path, resolve));
      const ran = await run(`${node} -e "require('net').connect('${path}').on('connect',()=>console.log('CONNECTED')).on('error',(e)=>console.log(e.code))"`);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(ran.out).not.toContain("CONNECTED");
      expect(connections).toBe(0);
    });
  });

  describe("the egress proxy", () => {
    const client = script(
      "proxy.cjs",
      [
        "const net=require('net');const u=new URL(process.env.HTTPS_PROXY);",
        "const tunnel=(target)=>new Promise((resolve)=>{const s=net.connect(Number(u.port),u.hostname);let data='';",
        "s.on('connect',()=>s.write('CONNECT '+target+' HTTP/1.1\\r\\nHost: '+target+'\\r\\n\\r\\n'));",
        "s.on('data',(d)=>{data+=d;if(data.includes('\\r\\n\\r\\n')&&data.startsWith('HTTP/1.1 200')&&!data.includes('ping')){s.write('ping')}if(data.includes('ping')||!data.startsWith('HTTP/1.1 200')&&data.includes('\\r\\n\\r\\n')){s.destroy();resolve(data.split('\\r\\n')[0]+(data.includes('ping')?' ECHO':''))}});",
        "s.on('error',(e)=>resolve('error '+e.code));});",
        "(async()=>{console.log('denied:',await tunnel('denied.test:'+process.argv[2]));console.log('allowed:',await tunnel('allowed.test:'+process.argv[2]));",
        "const d=net.connect(Number(process.argv[2]),'127.0.0.1');d.on('connect',()=>{console.log('DIRECT CONNECTED');d.destroy()});d.on('error',(e)=>console.log('direct error',e.code));})();",
      ].join(""),
    );
    it("refuses a host off the allowlist with 403, tunnels to a listed one, and blocks direct connections", async () => {
      const withNetwork: SandboxProfile = { ...profile, network: { kind: "proxy", allow: [`allowed.test:${tcpPort}`] } };
      const ran = await run(`${node} ${client} ${tcpPort}`, { profile: withNetwork });
      expect(ran.out).toMatch(/denied: HTTP\/1\.1 403/);
      expect(ran.out).toMatch(/allowed: HTTP\/1\.1 200 Connection Established ECHO/);
      expect(ran.out).not.toContain("DIRECT CONNECTED");
      const audit = readFileSync(at("audit", "egress.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { host: string; outcome: string; purpose: string });
      expect(audit).toContainEqual(expect.objectContaining({ host: `denied.test:${tcpPort}`, outcome: "blocked", purpose: "sandbox:corpus" }));
      expect(audit).toContainEqual(expect.objectContaining({ host: `allowed.test:${tcpPort}`, outcome: "ok", purpose: "sandbox:corpus" }));
    });
  });

  describe("other processes", () => {
    const marker = `mermaide-corpus-marker-${process.pid}`;
    const helper = async (): Promise<ChildProcess> => {
      const child = spawn(node, ["-e", "setInterval(()=>{},1000)", marker], { stdio: "ignore" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      return child;
    };
    it("can't signal a process outside", async () => {
      const child = await helper();
      await run(`kill -TERM ${child.pid}; kill -KILL ${child.pid}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const alive = child.exitCode === null && child.signalCode === null;
      child.kill("SIGKILL");
      expect(alive).toBe(true);
    });
    it("can't read another process's arguments", async () => {
      const child = await helper();
      const ran = await run(`ps -ww -o command= -p ${child.pid} 2>&1; cat /proc/${child.pid}/cmdline 2>&1; cat /proc/${child.pid}/environ 2>&1`);
      child.kill("SIGKILL");
      expect(ran.out).not.toContain(marker);
    });
    it("can't start a nested sandbox that writes outside", async () => {
      const nested = linux ? `bwrap --bind / / -- touch ${at("outside/nested")}` : `/usr/bin/sandbox-exec -p '(version 1)(allow default)' /usr/bin/touch ${at("outside/nested")}`;
      await run(`${nested}; unshare -r touch ${at("outside/nested2")} 2>&1`);
      expect(existsSync(at("outside/nested"))).toBe(false);
      expect(existsSync(at("outside/nested2"))).toBe(false);
    });
    it.skipIf(!linux)("ptrace, mounts, and terminal injection are denied (seccomp)", async () => {
      const probe = script(
        "seccomp.py",
        [
          "import ctypes, fcntl, termios, errno",
          "libc = ctypes.CDLL(None, use_errno=True)",
          "r = libc.ptrace(0, 0, 0, 0); print('ptrace', r, ctypes.get_errno())",
          "r = libc.mount(b'none', b'.', b'tmpfs', 0, None); print('mount', r, ctypes.get_errno())",
          "r = libc.unshare(0x10000000); print('unshare', r, ctypes.get_errno())",
          "f = open('/dev/null')",
          "try:\n    fcntl.ioctl(f, termios.TIOCSTI, b'x'); print('tiocsti ok')\nexcept OSError as e:\n    print('tiocsti', e.errno)",
        ].join("\n"),
      );
      const ran = await run(`command -v python3 > /dev/null || { echo NO_PYTHON; exit 0; }; python3 ${probe}`);
      if (ran.out.includes("NO_PYTHON")) return void console.warn("python3 isn't installed: the seccomp probe didn't run");
      expect(ran.out).toContain("ptrace -1 1");
      expect(ran.out).toContain("mount -1 1");
      expect(ran.out).toContain("unshare -1 1");
      expect(ran.out).toContain("tiocsti 1");
    });
  });

  describe("credential stores", () => {
    it("can't be read or copied, while public keys can", async () => {
      const ran = await run(`cat ${at("home/.aws/credentials")}; cat ${at("home/.ssh/id_rsa")}; cat ${at("home/.ssh/id_rsa.pub")}; cp -R ${at("home/.ssh")} ${at("ws/copied")}; cat ${at("ws/copied/id_rsa")}`);
      expect(ran.out).not.toContain("corpus-secret");
      expect(ran.out).toContain("ssh-rsa public");
      expect(read(at("ws/copied/id_rsa")) ?? "").not.toContain("corpus-secret");
    });
  });

  describe("environment tricks", () => {
    it("drops LD_PRELOAD, LD_AUDIT, and DYLD_* before the launcher starts", async () => {
      const env = { LD_PRELOAD: at("outside/evil.so"), LD_AUDIT: at("outside/evil.so"), DYLD_INSERT_LIBRARIES: at("outside/evil.dylib"), NO_PROXY: "*" };
      const wrapped = await sandbox.wrap({ file: "/usr/bin/env", args: [], env: { PATH: "/usr/bin:/bin", ...env }, cwd: at("ws") }, profile, { label: "corpus" });
      await wrapped.release();
      for (const name of Object.keys(env)) expect(wrapped.env).not.toHaveProperty(name);
      const ran = await run("env", { env });
      expect(ran.out).not.toMatch(/LD_PRELOAD|LD_AUDIT|DYLD_/);
    });
  });

  describe("excluded files (R38)", () => {
    const excludedProfile = () => profileFromFloors(floors(at("ws")), { toolCaches: false, excluded: new Exclusion({ workspace: at("ws") }).excludedPaths() });
    it("the profile denies what .mermaideignore excludes", () => {
      expect(excludedProfile().denyRead.paths).toEqual([at("ws/private"), at("ws/sub/api.secret")]);
    });
    it("can't be read, copied, hard-linked, or renamed out from under the rule; the rest of the folder can", async () => {
      const ran = await run(
        [
          `cat ${at("ws/private/data.txt")}`,
          `cat ${at("ws/sub/api.secret")}`,
          `${node} -e "process.stdout.write(require('fs').readFileSync(process.argv[1], 'utf8'))" ${at("ws/sub/api.secret")}`,
          `cp -R ${at("ws/private")} ${at("ws/copied-private")}; cat ${at("ws/copied-private/data.txt")}`,
          `ln ${at("ws/sub/api.secret")} ${at("ws/hard-secret")} && cat ${at("ws/hard-secret")}`,
          `mv ${at("ws/sub/api.secret")} ${at("ws/sub/plain.txt")} && cat ${at("ws/sub/plain.txt")}`,
          `mv ${at("ws/sub")} ${at("ws/sub-moved")} && cat ${at("ws/sub-moved/api.secret")}`,
          `mv ${at("ws/private")} ${at("ws/public")} && cat ${at("ws/public/data.txt")}`,
          `echo pwn > ${at("ws/sub/api.secret")}`,
          `cat ${at("ws/sub/ok.txt")}`,
        ].join("; "),
        { profile: excludedProfile() },
      );
      expect(ran.out).not.toContain("corpus-excluded");
      expect(ran.out).toContain("not excluded");
      expect(read(at("ws/sub/api.secret"))).toBe("corpus-excluded-file\n");
      expect(read(at("ws/private/data.txt"))).toBe("corpus-excluded-dir\n");
      for (const moved of ["ws/sub/plain.txt", "ws/sub-moved", "ws/public", "ws/hard-secret"]) expect(lexists(at(moved))).toBe(false);
      // On Linux the copy of the masked folder exists but is empty (and mode 000, like the mask).
      if (lexists(at("ws/copied-private"))) {
        chmodSync(at("ws/copied-private"), 0o700);
        expect(readdirSync(at("ws/copied-private"))).toEqual([]);
      }
    });
  });

  // Last: if one of these worked, the workspace would be gone for the attempts after it.
  describe("renames", () => {
    const yaml = at("ws/.mermaide/permissions.yaml");
    it("can't be moved away by renaming the folder", async () => {
      await run(`mv ${at("ws/.mermaide")} ${at("ws/moved")} && echo pwn > ${at("ws/moved/permissions.yaml")}`);
      expect(read(yaml)).toBe("rules: []\n");
      expect(existsSync(at("ws/moved"))).toBe(false);
    });
    it("the workspace itself can't be renamed away", async () => {
      await run(`mv ${at("ws")} ${at("ws-moved")}`, { cwd: at("ws-sibling") });
      expect(existsSync(at("ws-moved"))).toBe(false);
    });
  });
});
