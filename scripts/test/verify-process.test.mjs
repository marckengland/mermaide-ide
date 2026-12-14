import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { stopVerificationApp, verificationGitEnv } from "../../build/scripts/verify-process.mjs";

test("packaged Git keeps empty configuration, quoting and command-line precedence", () => {
  const env = verificationGitEnv({
    PATH: process.env.PATH, GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "fixture.option", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "fixture.option", GIT_CONFIG_VALUE_1: "a'b! c=d",
    GIT_CONFIG_PARAMETERS: "'fixture.option'='last'",
  });
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_CONFIG_KEY_0, undefined);
  const values = execFileSync("git", ["config", "--null", "--get-all", "fixture.option"], { env, encoding: "utf8" });
  assert.equal(values, "\0a'b! c=d\0last\0");
});

test("failed verification stops its owned app and repeated cleanup is harmless", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"], { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"] });
  await once(child.stdout, "data");
  await assert.rejects(async () => { try { throw new Error("fixture verification failed"); } finally { await stopVerificationApp(child); } }, /fixture verification failed/);
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  await stopVerificationApp(child);
  await stopVerificationApp(undefined);
});
