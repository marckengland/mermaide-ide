// check.mjs picks .nvmrc's Node by itself (decideNode, resolveNode, switchedEnv). The fake Nodes
// here are shell scripts that answer `-p process.versions.node` and `-p process.execPath` like
// Node does, so they run on macOS and Linux only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decideNode, majorOf, nodeCandidates, resolveNode, SWITCHED_FROM_ENV, switchedEnv } from "../check.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const unix = process.platform !== "win32";
const SYSTEM_PATH = "/usr/bin:/bin";

/** A temp folder, removed after `body`. */
function withDir(body) {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-check-node-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A fake `node` at `file` reporting `version`; any other call prints its arguments and exits `code`. */
function fakeNode(file, version, code = 0) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `#!/bin/sh\nif [ "$1" = "-p" ] && [ "$2" = "process.versions.node" ]; then echo ${version}; exit 0; fi\nif [ "$1" = "-p" ] && [ "$2" = "process.execPath" ]; then echo "$0"; exit 0; fi\necho "RERUN version=${version} args=$* first_path=\${PATH%%:*} switched=\${${SWITCHED_FROM_ENV}:-} npm_node=\${npm_node_execpath:-}"\nexit ${code}\n`,
  );
  chmodSync(file, 0o755);
  return file;
}

test("the Node major comes from a version with or without its v", () => {
  assert.equal(majorOf("24.21.0"), "24");
  assert.equal(majorOf("v26.9.0"), "26");
  assert.equal(majorOf("24"), "24");
});

test("candidates are checked in order: MERMAIDE_NODE, Homebrew (Apple silicon, Intel), nvm's exact version, fnm, volta", () => {
  const candidates = nodeCandidates({ wanted: "24.21.0", env: { MERMAIDE_NODE: "/opt/node24/bin/node" }, home: "/Users/dev" });
  assert.deepEqual(candidates, [
    { source: "MERMAIDE_NODE", file: "/opt/node24/bin/node" },
    { source: "Homebrew", file: "/opt/homebrew/opt/node@24/bin/node" },
    { source: "Homebrew", file: "/usr/local/opt/node@24/bin/node" },
    { source: "nvm", file: join("/Users/dev", ".nvm", "versions", "node", "v24.21.0", "bin", "node") },
    { source: "fnm", command: "fnm", args: ["exec", "--using=24.21.0", "node", "-p", "process.execPath"] },
    { source: "volta", command: "volta", args: ["run", "--node", "24.21.0", "node", "-p", "process.execPath"] },
  ]);
  assert.equal(nodeCandidates({ wanted: "24.21.0", env: {}, home: "/h" })[0]?.source, "Homebrew");
});

test("resolveNode runs each candidate and takes the first of the wanted major, saying why it passed over the others", { skip: !unix }, () =>
  withDir((dir) => {
    const wrong = fakeNode(join(dir, "node26", "bin", "node"), "26.9.0");
    const right = fakeNode(join(dir, "node24", "bin", "node"), "24.21.0");
    const later = fakeNode(join(dir, "other24", "bin", "node"), "24.1.0");
    const candidates = [
      { source: "MERMAIDE_NODE", file: wrong },
      { source: "Homebrew", file: join(dir, "missing", "node") },
      { source: "nvm", file: right },
      { source: "fnm", file: later },
    ];
    assert.deepEqual(resolveNode({ wanted: "24.21.0", candidates, env: { PATH: SYSTEM_PATH } }), { found: { node: right, version: "24.21.0", source: "nvm" } });
    const none = resolveNode({ wanted: "24.21.0", candidates: candidates.slice(0, 2), env: { PATH: SYSTEM_PATH } });
    assert.equal(none.found, undefined);
    assert.deepEqual(none.tried, [`MERMAIDE_NODE: ${wrong} is Node 26.9.0`, `Homebrew: ${join(dir, "missing", "node")} doesn't exist`]);
  }));

test("fnm and volta are asked for their Node's path, which is then checked like the others", { skip: !unix }, () =>
  withDir((dir) => {
    const node = fakeNode(join(dir, "fnm-node", "bin", "node"), "24.21.0");
    const fnm = join(dir, "bin", "fnm");
    mkdirSync(dirname(fnm), { recursive: true });
    // Like `fnm exec --using=<v> node -p process.execPath`: the managed Node's path.
    writeFileSync(fnm, `#!/bin/sh\n[ "$1 $2" = "exec --using=24.21.0" ] || exit 1\necho ${node}\n`);
    chmodSync(fnm, 0o755);
    const env = { PATH: `${join(dir, "bin")}${delimiter}${SYSTEM_PATH}` };
    const candidates = nodeCandidates({ wanted: "24.21.0", env: {}, home: dir }).filter((candidate) => candidate.source === "fnm" || candidate.source === "volta");
    assert.deepEqual(resolveNode({ wanted: "24.21.0", candidates, env }), { found: { node, version: "24.21.0", source: "fnm" } });
    const without = resolveNode({ wanted: "24.21.0", candidates, env: { PATH: SYSTEM_PATH } });
    assert.equal(without.found, undefined);
    assert.match(without.tried.join("\n"), /fnm: `fnm exec --using=24\.21\.0 node -p process\.execPath` didn't give a Node\nvolta: `volta run --node 24\.21\.0 node -p process\.execPath` didn't give a Node/);
  }));

test("the re-run gets the chosen Node's folder first on PATH, that Node for npm (and its npm when it has one), and the switch marker", { skip: !unix }, () =>
  withDir((dir) => {
    const node = fakeNode(join(dir, "prefix", "bin", "node"), "24.21.0");
    const env = { PATH: `/opt/homebrew/bin${delimiter}${SYSTEM_PATH}`, npm_execpath: "/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js", KEEP: "1" };
    const plain = switchedEnv({ env, node, from: "26.9.0" });
    assert.equal(plain.PATH, `${join(dir, "prefix", "bin")}${delimiter}/opt/homebrew/bin${delimiter}${SYSTEM_PATH}`);
    assert.equal(plain[SWITCHED_FROM_ENV], "26.9.0");
    assert.equal(plain.npm_node_execpath, node);
    assert.equal(plain.KEEP, "1");
    // No npm next to this Node: npm's own CLI stays, run by the new Node.
    assert.equal(plain.npm_execpath, env.npm_execpath);
    const npmCli = join(dir, "prefix", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(dirname(npmCli), { recursive: true });
    writeFileSync(npmCli, "");
    assert.equal(switchedEnv({ env, node, from: "26.9.0" }).npm_execpath, npmCli);
  }));

test("decideNode: go on under the wanted major, switch when another is found, fail when none is or after a switch", { skip: !unix }, () =>
  withDir((dir) => {
    const node = fakeNode(join(dir, "n", "bin", "node"), "99.1.0");
    const env = { PATH: SYSTEM_PATH, MERMAIDE_NODE: node };
    assert.deepEqual(decideNode({ wanted: "99.1.0", active: "99.0.4", env, home: dir }), { kind: "ok" });
    assert.deepEqual(decideNode({ wanted: "99.1.0", active: "26.9.0", env, home: dir }), { kind: "switch", node, version: "99.1.0", source: "MERMAIDE_NODE" });
    const none = decideNode({ wanted: "99.1.0", active: "26.9.0", env: { PATH: SYSTEM_PATH }, home: dir });
    assert.equal(none.kind, "fail");
    assert.match(none.kind === "fail" ? none.message : "", /no Node 99 was found[\s\S]*results under Node 26 don't count[\s\S]*Homebrew: \/opt\/homebrew\/opt\/node@99\/bin\/node doesn't exist[\s\S]*set MERMAIDE_NODE/);
    const looped = decideNode({ wanted: "99.1.0", active: "26.9.0", env: { ...env, [SWITCHED_FROM_ENV]: "26.9.0" }, home: dir });
    assert.equal(looped.kind, "fail");
  }));

/** check.mjs copied into a repo whose .nvmrc wants Node 99, so the running Node never matches. */
function repoWanting99(dir) {
  mkdirSync(join(dir, "repo", "scripts"), { recursive: true });
  copyFileSync(join(root, "scripts", "check.mjs"), join(dir, "repo", "scripts", "check.mjs"));
  writeFileSync(join(dir, "repo", ".nvmrc"), "99.1.0\n");
  return join(dir, "repo", "scripts", "check.mjs");
}

test("end to end: under the wrong major, check re-runs itself under the Node it finds, with its arguments, and exits with its status", { skip: !unix }, () =>
  withDir((dir) => {
    const script = repoWanting99(dir);
    const node = fakeNode(join(dir, "node99", "bin", "node"), "99.1.0", 7);
    const ran = spawnSync(process.execPath, [script, "--full", "--no-ide"], { encoding: "utf8", env: { PATH: SYSTEM_PATH, HOME: dir, MERMAIDE_NODE: node } });
    assert.equal(ran.status, 7, ran.stderr);
    assert.match(ran.stdout, new RegExp(`Node ${process.versions.node} is active, but \\.nvmrc wants 99\\.1\\.0: running check under Node 99\\.1\\.0 \\(${node.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, from MERMAIDE_NODE\\)`));
    assert.match(ran.stdout, new RegExp(`RERUN version=99\\.1\\.0 args=${realpathSync(script).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} --full --no-ide first_path=${join(dir, "node99", "bin").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} switched=${process.versions.node} npm_node=${node.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  }));

test("end to end: with no Node of the wanted major, check fails before running any step", { skip: !unix }, () =>
  withDir((dir) => {
    const script = repoWanting99(dir);
    const ran = spawnSync(process.execPath, [script], { encoding: "utf8", env: { PATH: SYSTEM_PATH, HOME: dir } });
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /no Node 99 was found/);
    assert.doesNotMatch(ran.stdout, /> typecheck/);
  }));
