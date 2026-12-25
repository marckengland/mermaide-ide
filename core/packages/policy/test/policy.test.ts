import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { schemaValidator } from "../../../../schemas/validate.mjs";
import { BUILTIN_PERMISSIONS, localGitInfo, PermissionsFile, PolicyEngine } from "../src/index.ts";
import { readFloor, writeFloor } from "../src/floors.ts";
import { FixedGit, fixture, shell } from "./support.ts";

const allow = (kind: string, pattern: string) => ({ kind, pattern, decision: "allow" });
const deny = (kind: string, pattern: string) => ({ kind, pattern, decision: "deny" });
const ask = (kind: string, pattern: string) => ({ kind, pattern, decision: "ask" });

describe("rules: layers and last match", () => {
  it("the last matching rule in a file wins", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [allow("shell", "npm *"), ask("shell", "npm publish*"), allow("shell", "npm publish --dry-run")] } });
    expect(shell(engine, "npm test").decision).toBe("allow");
    expect(shell(engine, "npm publish").decision).toBe("ask");
    expect(shell(engine, "npm publish --dry-run").decision).toBe("allow");
  });

  it("the user file beats the workspace file, which beats the built-in defaults", async () => {
    const { engine } = await fixture({ workspace: { version: 1, rules: [allow("shell", "make *"), allow("read", "**/.env.test")] }, user: { version: 1, rules: [ask("shell", "make deploy*")] } });
    expect(shell(engine, "make build").decision).toBe("allow");
    expect(shell(engine, "make deploy").decision).toBe("ask");
    // The built-in secret-file deny is a default: a workspace rule may allow a file (R10.3).
    expect(engine.evaluate({ kind: "read", target: ".env.test" }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "read", target: ".env" }).decision).toBe("deny");
  });

  it("a deny in any file survives every merge, rules and defaults alike", async () => {
    const workspaceDeny = await fixture({ workspace: { version: 1, rules: [deny("shell", "terraform apply*")] }, user: { version: 1, rules: [allow("shell", "terraform *")] } });
    expect(shell(workspaceDeny.engine, "terraform apply -auto-approve").decision).toBe("deny");
    expect(shell(workspaceDeny.engine, "terraform plan").decision).toBe("allow");
    const userDeny = await fixture({ workspace: { version: 1, rules: [allow("network", "*")] }, user: { version: 1, rules: [deny("network", "*.example.com")] } });
    expect(userDeny.engine.evaluate({ kind: "network", target: "api.example.com" }).decision).toBe("deny");
    expect(userDeny.engine.evaluate({ kind: "network", target: "registry.npmjs.org" }).decision).toBe("allow");
    const defaultDeny = await fixture({ workspace: { version: 1, defaults: { mcp: "deny" } }, user: { version: 1, defaults: { mcp: "allow" } } });
    expect(defaultDeny.engine.evaluate({ kind: "mcp", target: "github.create_issue" }).decision).toBe("deny");
  });

  it("connector files rank below Mermaide's own files, and a connector's deny still survives (task 4.1)", async () => {
    const base = await fixture();
    const workspaceFile = path.join(base.workspace, ".mermaide", "permissions.yaml");
    const layers = [
      { source: "workspace" as const, origin: "kiro", file: path.join(base.workspace, ".kiro", "permissions.yaml"), config: { version: 1, rules: [allow("shell", "make *"), deny("shell", "make deploy*")] } },
      { source: "user" as const, origin: "kiro", file: path.join(base.home, ".kiro", "permissions.yaml"), config: { version: 1, rules: [allow("shell", "npm publish*")] } },
      { source: "workspace" as const, file: workspaceFile, config: { version: 1, rules: [ask("shell", "npm *"), ask("shell", "make *"), allow("shell", "make deploy")] } },
    ];
    const engine = PolicyEngine.createSync({ workspace: base.workspace, userConfigDir: base.userDir, home: base.home, git: base.git, layers });
    expect(engine.policy.layers.map((layer) => `${layer.source}:${layer.origin}`)).toEqual(["builtin:mermaide", "workspace:kiro", "user:kiro", "workspace:mermaide"]);
    // The workspace's .mermaide ask beats both Kiro files' allows.
    expect(shell(engine, "make build").decision).toBe("ask");
    expect(shell(engine, "npm publish").decision).toBe("ask");
    // Kiro's deny survives the .mermaide allow.
    expect(shell(engine, "make deploy").decision).toBe("deny");
    // Reloading the .mermaide file (it's missing on disk: an empty file) keeps the connector layers in place.
    engine.reload("workspace");
    expect(engine.policy.layers.map((layer) => `${layer.source}:${layer.origin}`)).toEqual(["builtin:mermaide", "workspace:kiro", "user:kiro", "workspace:mermaide"]);
    expect(shell(engine, "make build").decision).toBe("allow");
    expect(shell(engine, "make deploy").decision).toBe("deny");
    // setLayers swaps them all; the built-in layer stays.
    expect(engine.setLayers([{ source: "user", file: path.join(base.userDir, "permissions.yaml"), config: { version: 1, rules: [allow("shell", "make *")] } }])).toEqual([]);
    expect(shell(engine, "make deploy").decision).toBe("allow");
    expect(engine.evaluate({ kind: "read", target: ".env" }).decision).toBe("deny");
  });

  it("deny rules match however the command is spelled; allow rules don't reach past a chain", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [allow("shell", "git *"), deny("shell", "git push")] } });
    for (const command of ["git push", "git -c color.ui=never push origin feature", "/usr/bin/git push", "FOO=1 git push", "timeout 5 git push", "GIT PUSH"]) {
      expect(shell(engine, command).decision, command).toBe("deny");
    }
    expect(shell(engine, "git checkout push").decision).toBe("allow");
    expect(shell(engine, "git log && make").decision).toBe("ask");
  });

  it("network and mcp targets use their own rules and defaults", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [allow("network", "registry.npmjs.org"), allow("mcp", "github.*")] } });
    expect(engine.evaluate({ kind: "network", target: "Registry.NPMJS.org" }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "network", target: "evil.example" }).decision).toBe("ask");
    expect(engine.evaluate({ kind: "mcp", target: "github.list_issues" }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "mcp", target: "slack.post" })).toMatchObject({ decision: "ask", suggestions: [{ kind: "mcp", pattern: "slack.post", decision: "allow" }] });
  });

  it("reads of files outside the workspace also go through external_directory", async () => {
    // The allowed folder sits next to the fixture, not around it, and both are realpaths, so the
    // rule means the same on every OS (an allow of the temp folder would cover the fixture on Linux).
    const shared = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-policy-shared-")));
    const { engine, home } = await fixture({ user: { version: 1, rules: [allow("external_directory", `${shared}/**`)] } });
    expect(engine.evaluate({ kind: "read", target: path.join(home, "notes.txt") })).toMatchObject({ decision: "ask", suggestions: [{ kind: "external_directory", pattern: home, decision: "allow" }] });
    expect(engine.evaluate({ kind: "read", target: path.join(shared, "notes.txt") }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "read", target: "src/index.ts" }).decision).toBe("allow");
  });

  it("a read outside the workspace and every allowed folder asks, with Linux's temp folders allowed", async () => {
    // The rules a Linux user might write (/tmp and the OS temp folder), on every OS; the target is
    // in the real home folder, which is in none of them (on Linux it's /home/<user>, beside /tmp).
    const temp = [...new Set(["/tmp", os.tmpdir(), realpathSync.native(os.tmpdir())])];
    const { engine } = await fixture({ user: { version: 1, rules: temp.map((dir) => allow("external_directory", `${dir}/**`)) } });
    const outside = path.join(os.homedir(), "mermaide-policy-outside", "notes.txt");
    expect(temp.some((dir) => outside.startsWith(`${dir}/`))).toBe(false);
    expect(engine.evaluate({ kind: "read", target: outside })).toMatchObject({ decision: "ask", reason: expect.stringContaining("external_directory") });
    // On Windows both the rule's /tmp and this target's resolve to \tmp on the workspace's drive.
    expect(engine.evaluate({ kind: "read", target: "/tmp/mermaide-policy-outside/notes.txt" }).decision).toBe("allow");
  });

  it("an absolute rule's folder is resolved like the target's (`..`, and on Windows the drive)", async () => {
    const outside = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-policy-resolve-")));
    mkdirSync(path.join(outside, "shared"));
    const { engine } = await fixture({ user: { version: 1, rules: [deny("read", `${outside}/other/../shared/**`)] } });
    expect(engine.evaluate({ kind: "read", target: path.join(outside, "shared", "notes.txt") }).decision).toBe("deny");
    expect(engine.evaluate({ kind: "read", target: path.join(outside, "other", "notes.txt") }).decision).not.toBe("deny");
  });

  it("a symlink doesn't dodge a deny on the file it points to", async () => {
    const { engine, workspace } = await fixture();
    writeFileSync(path.join(workspace, ".env"), "SECRET=1\n");
    symlinkSync(path.join(workspace, ".env"), path.join(workspace, "config.txt"));
    expect(engine.evaluate({ kind: "read", target: ".env" }).decision).toBe("deny");
    expect(engine.evaluate({ kind: "read", target: "config.txt" })).toMatchObject({ decision: "deny", reason: expect.stringContaining("through a symlink to .env") });
    expect(shell(engine, "cat config.txt").decision).toBe("deny");
    expect(engine.evaluate({ kind: "read", target: "src/index.ts" }).decision).toBe("allow");
  });

  it("a symlink in an allowed outside folder doesn't carry the allow to where it points", async () => {
    const outside = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-policy-links-")));
    mkdirSync(path.join(outside, "shared"));
    mkdirSync(path.join(outside, "private"));
    writeFileSync(path.join(outside, "private", "notes.txt"), "private\n");
    symlinkSync(path.join(outside, "private"), path.join(outside, "shared", "link"));
    const { engine } = await fixture({ user: { version: 1, rules: [allow("external_directory", `${outside}/shared/**`)] } });
    expect(engine.evaluate({ kind: "read", target: path.join(outside, "shared", "notes.txt") }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "read", target: path.join(outside, "private", "notes.txt") }).decision).toBe("ask");
    expect(engine.evaluate({ kind: "read", target: path.join(outside, "shared", "link", "notes.txt") })).toMatchObject({ decision: "ask", suggestions: [{ kind: "external_directory", pattern: path.join(outside, "private"), decision: "allow" }] });
  });

  it("an absolute rule whose own folder is a symlink covers the folder it resolves to (/tmp on macOS)", async () => {
    const outside = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-policy-alias-")));
    mkdirSync(path.join(outside, "real"));
    symlinkSync(path.join(outside, "real"), path.join(outside, "alias"));
    const { engine } = await fixture({ user: { version: 1, rules: [allow("external_directory", `${outside}/alias/**`)] } });
    expect(engine.evaluate({ kind: "read", target: path.join(outside, "alias", "notes.txt") }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "read", target: path.join(outside, "real", "notes.txt") }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "read", target: path.join(outside, "other", "notes.txt") }).decision).toBe("ask");
  });
});

describe("loading permissions.yaml", () => {
  it("a rule whose example doesn't behave fails the load, and nothing is allowed until it's fixed", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [allow("shell", "npm *"), { kind: "shell", pattern: "npm test*", decision: "allow", match: ["npm run test"] }] } });
    expect(engine.problems).toHaveLength(1);
    expect(engine.problems[0]?.message).toMatch(/doesn't match its example "npm run test"/);
    // The broken file's own allows are gone, and every other allow now asks too.
    expect(shell(engine, "npm test").decision).toBe("ask");
    expect(shell(engine, "git status").decision).toBe("ask");
    // Hard floors and deny rules still hold.
    expect(shell(engine, "sudo ls").decision).toBe("deny");
    expect(engine.evaluate({ kind: "read", target: ".env" }).decision).toBe("deny");
  });

  it("invalid YAML and schema errors are load problems too", async () => {
    expect((await fixture({ workspace: "version: 1\nrules: [" })).engine.problems[0]?.message).toMatch(/isn't valid YAML/);
    expect((await fixture({ workspace: { version: 2 } })).engine.problems[0]?.message).toMatch(/version/);
    expect((await fixture({ workspace: { version: 1, rules: [{ kind: "read", prefix: ["cat"], decision: "allow" }] } })).engine.problems[0]?.message).toMatch(/prefix is for shell rules/);
  });

  it("the zod schema and the published JSON Schema agree", () => {
    const json = schemaValidator("permissions");
    const samples: unknown[] = [
      BUILTIN_PERMISSIONS,
      { version: 1 },
      { version: 1, rules: [{ kind: "shell", prefix: ["git", ["status", "log"]], decision: "allow", match: ["git status"], notMatch: ["git push"] }] },
      { version: 1, rules: [{ kind: "shell", decision: "allow" }] },
      { version: 1, rules: [{ kind: "shell", pattern: "x", prefix: ["x"], decision: "allow" }] },
      { version: 1, rules: [{ kind: "read", prefix: ["x"], decision: "allow" }] },
      { version: 1, defaults: { shell: "maybe" } },
      { version: 1, extra: true },
      // design.md's example.
      parse('version: 1\ndefaults: { read: allow, write: ask, shell: ask, network: ask, mcp: ask }\nrules:\n  - { kind: shell, pattern: "git status*", decision: allow }\n  - { kind: shell, pattern: "npm test*", decision: allow }\n  - { kind: read, pattern: "**/.env*", decision: deny }\n  - { kind: mcp, pattern: "github.*", decision: allow }\n  - { kind: network, pattern: "registry.npmjs.org", decision: allow }\n'),
    ];
    for (const sample of samples) expect(PermissionsFile.safeParse(sample).success, JSON.stringify(sample)).toBe(json(sample));
  });
});

describe("hard floors", () => {
  it("writes outside the workspace and its worktrees are denied, whatever the rules say", async () => {
    const { engine, workspace, worktrees, home } = await fixture({ user: { version: 1, defaults: { write: "allow", shell: "allow" }, rules: [allow("write", "**")] } });
    expect(engine.evaluate({ kind: "write", target: "src/a.ts" }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "write", target: path.join(worktrees, "task-1", "a.ts") }).decision).toBe("allow");
    expect(engine.evaluate({ kind: "write", target: "../elsewhere.txt" })).toMatchObject({ decision: "deny", source: "hard_floor" });
    expect(engine.evaluate({ kind: "write", target: path.join(home, ".zshrc") }).decision).toBe("deny");
    // A symlink inside the workspace that points out of it.
    symlinkSync(home, path.join(workspace, "link"));
    expect(engine.evaluate({ kind: "write", target: "link/.zshrc" }).decision).toBe("deny");
    for (const command of ["echo x > ../out", "rm -rf /", "cp a.txt ~/bin/", "mv a.txt /usr/local/bin/a", "touch ../x", "dd if=/dev/zero of=/dev/disk0", "cd .. && rm -rf other", "tee ~/.profile < a"]) {
      expect(shell(engine, command).decision, command).toBe("deny");
    }
    expect(shell(engine, "echo x > out.txt").decision).toBe("allow");
    // /dev/null is the null device on POSIX. On Windows the shell is PowerShell, where it's an
    // ordinary path on the workspace's drive (C:\dev\null): outside the workspace.
    expect(shell(engine, "echo x > out.txt 2>/dev/null").decision).toBe(process.platform === "win32" ? "deny" : "allow");
  });

  it("Mermaide's own permissions.yaml and lock.json can't be changed by a tool call", async () => {
    const { engine, userDir } = await fixture({ user: { version: 1, rules: [allow("write", "**")] } });
    expect(engine.evaluate({ kind: "write", target: ".mermaide/permissions.yaml" }).decision).toBe("deny");
    expect(engine.evaluate({ kind: "write", target: ".mermaide/lock.json" }).decision).toBe("deny");
    expect(shell(engine, "echo '- {kind: shell, pattern: \"*\", decision: allow}' >> .mermaide/permissions.yaml").decision).toBe("deny");
    expect(engine.evaluate({ kind: "write", target: path.join(userDir, "permissions.yaml") }).decision).toBe("deny");
    expect(engine.evaluate({ kind: "write", target: ".mermaide/steering/a.md" }).decision).toBe("allow");
  });

  it("denies direct access to the Windows private attachment pipe even under an allow rule", async () => {
    const { engine, workspace } = await fixture({ user: { version: 1, rules: [allow("read", "**"), allow("write", "**"), allow("shell", "*")] } });
    const name = "mermaide-attach-" + "a".repeat(32);
    for (const target of [String.raw`\\.\pipe` + "\\" + name, `//./pipe/${name.toUpperCase()}`, String.raw`\\?\GLOBALROOT\Device\NamedPipe` + "\\" + name]) {
      expect(readFloor(target, workspace, engine.floors)?.decision).toBe("deny");
      expect(writeFloor(target, workspace, engine.floors)?.decision).toBe("deny");
    }
    expect(shell(engine, `cat //./pipe/${name}`).decision).toBe("deny");
  });

  it("keychains and credential stores can't be read", async () => {
    const { engine, home } = await fixture({ user: { version: 1, defaults: { shell: "allow", read: "allow", external_directory: "allow" } } });
    for (const target of [path.join(home, ".aws", "credentials"), path.join(home, ".ssh", "id_ed25519"), "~/.ssh/id_rsa"]) {
      expect(engine.evaluate({ kind: "read", target }).decision, target).toBe("deny");
    }
    expect(engine.evaluate({ kind: "read", target: "~/.ssh/id_rsa.pub" }).decision).toBe("allow");
    for (const command of ["security find-generic-password -s x -w", "secret-tool lookup service x", "cat ~/.aws/credentials", "base64 < ~/.ssh/id_rsa", "cmdkey /list"]) {
      expect(shell(engine, command).decision, command).toBe("deny");
    }
  });

  it("protects both the written and resolved credential paths through directory aliases", async () => {
    const { engine, workspace, home } = await fixture();
    const homeAlias = path.join(workspace, "home-alias");
    const aws = path.join(home, ".aws");
    mkdirSync(aws);
    writeFileSync(path.join(aws, "credentials"), "fixture\n");
    writeFileSync(path.join(workspace, "id_fixture"), "fixture\n");
    symlinkSync(home, homeAlias, "junction");
    symlinkSync(workspace, path.join(home, ".ssh"), "junction");
    symlinkSync(aws, path.join(workspace, "ordinary"), "junction");

    expect(readFloor(path.join(homeAlias, ".ssh", "id_fixture"), workspace, engine.floors)?.decision).toBe("deny");
    expect(readFloor(path.join(workspace, "ordinary", "credentials"), workspace, engine.floors)?.decision).toBe("deny");
    expect(readFloor(path.join(workspace, ".aws", "credentials"), workspace, engine.floors)).toBeNull();
    expect(readFloor(path.join(homeAlias, ".ssh", "id_fixture.pub"), workspace, engine.floors)).toBeNull();
  });

  it("sudo and doas are denied, even behind other wrappers", async () => {
    const { engine } = await fixture({ user: { version: 1, defaults: { shell: "allow" } } });
    for (const command of ["sudo ls", "doas ls", "timeout 5 sudo -u root ls", "env FOO=1 sudo ls", "ls && sudo rm x", "bash -c 'sudo ls'"]) {
      expect(shell(engine, command).decision, command).toBe("deny");
    }
  });

  it("git push: force and the default branch are denied, other branches follow the rules", async () => {
    const git = new FixedGit({ current: "feature", defaults: ["main"] });
    const { engine } = await fixture({ git, user: { version: 1, rules: [allow("shell", "git push *")] } });
    for (const command of ["git push --force origin feature", "git push -f", "git push --force-with-lease", "git push origin +feature", "git push origin main", "git push origin HEAD:main", "git push origin feature:refs/heads/main", "git push --mirror", "git push --all origin", "git push origin --delete main", "git -C . push origin main"]) {
      expect(shell(engine, command).decision, command).toBe("deny");
    }
    expect(shell(engine, "git push origin feature").decision).toBe("allow");
    expect(shell(engine, "git push").decision).toBe("allow");
    expect(shell(engine, "git push --tags").decision).toBe("allow");
    git.current = "main";
    expect(shell(engine, "git push").decision).toBe("deny");
    expect(shell(engine, "git push origin HEAD").decision).toBe("deny");
    git.current = null;
    expect(shell(engine, "git push").decision).toBe("ask");
  });

  it("the default branch comes from the local repository, without the network", async () => {
    const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-git-")));
    // The setup's git reads no user or system config. "/dev/null", not os.devNull: Git for Windows
    // maps /dev/null to its null device, but `git init` fails with GIT_CONFIG_GLOBAL=NUL.
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    const origin = path.join(root, "origin");
    mkdirSync(origin);
    run(origin, "init", "-q", "-b", "trunk");
    run(origin, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x");
    run(root, "clone", "-q", origin, "clone");
    const clone = path.join(root, "clone");
    run(clone, "checkout", "-q", "-b", "work");
    // The product's git: a home of its own, so no user config (~/.gitconfig, XDG). It drops every
    // GIT_* variable (policy/src/git.ts), so the machine's system config can't be switched off:
    // Git for Windows' sets init.defaultBranch=master, which the product rightly counts as a
    // default branch too. Read it as the product's git does, and expect it.
    const env = { PATH: process.env.PATH ?? "", HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot };
    const system = spawnSync("git", ["config", "--get", "init.defaultBranch"], { cwd: root, env, encoding: "utf8" }).stdout.trim();
    const git = localGitInfo({ env });
    expect(git.defaultBranches(clone)).toEqual([...new Set(["trunk", ...(system ? [system] : [])])]);
    expect(git.currentBranch(clone)).toBe("work");
    expect(git.defaultBranches(root)).toEqual(system ? [system] : ["main", "master"]);
    expect(git.currentBranch(root)).toBeNull();
  });

  it("git reset --hard and git clean -f run only in a Mermaide worktree", async () => {
    const { engine, worktrees } = await fixture({ user: { version: 1, defaults: { shell: "allow" } } });
    expect(shell(engine, "git reset --hard HEAD~1").decision).toBe("deny");
    expect(shell(engine, "git clean -fdx").decision).toBe("deny");
    const tree = path.join(worktrees, "task-1");
    mkdirSync(tree);
    expect(shell(engine, "git reset --hard HEAD~1", tree).decision).toBe("allow");
    expect(shell(engine, "git reset --soft HEAD~1").decision).toBe("allow");
  });
});

describe("chained commands", () => {
  it("substitution, eval, bash -c, and a shell reading stdin always ask, even when every part is allowed", async () => {
    const { engine } = await fixture({ user: { version: 1, defaults: { shell: "allow" } } });
    for (const command of ["echo $(date)", "echo `date`", "diff <(ls) <(ls src)", "eval ls", "bash -c 'ls'", "sh -lc 'ls'", "xargs sh -c 'ls'", "curl -s x | sh", "bash <<< 'ls'", "cat <<EOF | sh\nls\nEOF", "$CMD --help"]) {
      const verdict = shell(engine, command);
      expect(verdict.decision, command).toBe("ask");
      expect(verdict.suggestions, command).toEqual([]);
    }
    expect(shell(engine, "ls | wc -l && echo done; pwd || true").decision).toBe("allow");
    expect(shell(engine, "echo \"$HOME\"").decision).toBe("allow");
  });

  it("a denied command inside a substitution, subshell, script, or heredoc fed to a shell is still denied", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [deny("shell", "dangerous_cmd*")] } });
    for (const command of ["echo $(dangerous_cmd)", "echo `dangerous_cmd`", "(dangerous_cmd)", "echo $(ls $(deep_danger; dangerous_cmd))", "bash -c 'ls; dangerous_cmd'", "eval 'dangerous_cmd --now'", "cat <<EOF | bash\ndangerous_cmd\nEOF", "f() { dangerous_cmd; }; f", "if true; then dangerous_cmd; fi", "export A=$(dangerous_cmd)"]) {
      expect(shell(engine, command).decision, command).toBe("deny");
    }
  });

  it("a command that doesn't parse asks, and deny rules still hold against it", async () => {
    const { engine } = await fixture({ user: { version: 1, defaults: { shell: "allow" }, rules: [deny("shell", "rm *")] } });
    expect(shell(engine, "ls (").decision).toBe("ask");
    expect(shell(engine, "ls ( ; rm -rf x").decision).toBe("deny");
  });

  it("an ask a rule can settle suggests Kilo's arity pattern; each segment gets its own", async () => {
    const { engine } = await fixture();
    expect(shell(engine, "npm install lodash")).toMatchObject({ decision: "ask", suggestions: [{ kind: "shell", pattern: "npm install *", decision: "allow" }], alternatives: ["npm *", "npm install *", "npm install lodash"] });
    expect(shell(engine, "git status && npm run dev").suggestions).toEqual([{ kind: "shell", pattern: "npm run dev *", decision: "allow" }]);
    expect(shell(engine, "cargo build > build.log").suggestions).toEqual([
      { kind: "write", pattern: "build.log", decision: "allow" },
      { kind: "shell", pattern: "cargo build *", decision: "allow" },
    ]);
    // Known-dangerous commands ask without an "always allow".
    expect(shell(engine, "rm -rf build")).toMatchObject({ decision: "ask", suggestions: [] });
  });
});

describe("always allow", () => {
  it("writes the rule to the file the user picked, and the next call runs without asking", async () => {
    const { engine, workspace, userDir } = await fixture();
    const first = shell(engine, "npm test -- --watch=false");
    expect(first.decision).toBe("ask");
    expect(engine.remember({ scope: "workspace", rules: first.suggestions })).toEqual({ ok: true, added: 1 });
    expect(readFileSync(path.join(workspace, ".mermaide", "permissions.yaml"), "utf8")).toBe("version: 1\nrules:\n  - { kind: shell, pattern: npm test *, decision: allow }\n");
    expect(shell(engine, "npm test").decision).toBe("allow");

    const write = engine.evaluate({ kind: "write", target: "docs/notes.md" });
    expect(write.suggestions).toEqual([{ kind: "write", pattern: "docs/notes.md", decision: "allow" }]);
    expect(engine.remember({ scope: "user", rules: write.suggestions })).toEqual({ ok: true, added: 1 });
    expect(parse(readFileSync(path.join(userDir, "permissions.yaml"), "utf8"))).toEqual({ version: 1, rules: [{ kind: "write", pattern: "docs/notes.md", decision: "allow" }] });
    expect(engine.evaluate({ kind: "write", target: "docs/notes.md" }).decision).toBe("allow");
  });

  it("keeps the file's comments, and refuses to touch a file that doesn't validate", async () => {
    const { engine, workspace } = await fixture({ workspace: "# team rules\nversion: 1\nrules:\n  - { kind: shell, pattern: make *, decision: allow } # builds\n" });
    expect(engine.remember({ scope: "workspace", rules: [{ kind: "shell", pattern: "cargo build *", decision: "allow" }] })).toEqual({ ok: true, added: 1 });
    const text = readFileSync(path.join(workspace, ".mermaide", "permissions.yaml"), "utf8");
    expect(text).toContain("# team rules");
    expect(text).toContain("# builds");
    expect(text.trim().endsWith("{ kind: shell, pattern: cargo build *, decision: allow }")).toBe(true);
    writeFileSync(path.join(workspace, ".mermaide", "permissions.yaml"), "version: 3\n");
    const refused = engine.remember({ scope: "workspace", rules: [{ kind: "shell", pattern: "ls *", decision: "allow" }] });
    expect(refused.ok).toBe(false);
    expect(readFileSync(path.join(workspace, ".mermaide", "permissions.yaml"), "utf8")).toBe("version: 3\n");
  });

  it("a saved allow can't undo a deny from another file", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [deny("shell", "npm publish*")] } });
    engine.remember({ scope: "workspace", rules: [{ kind: "shell", pattern: "npm *", decision: "allow" }] });
    expect(shell(engine, "npm ci").decision).toBe("allow");
    expect(shell(engine, "npm publish").decision).toBe("deny");
  });
});
