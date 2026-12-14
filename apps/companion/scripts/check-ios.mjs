// Apple SDK UI verification against isolated Core, relay, and scripted provider fixtures.
// SPDX-License-Identifier: Apache-2.0
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdtempSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { startNativeFixture } from "../test/native/fixture.mjs";

const app = fileURLToPath(new URL("..", import.meta.url));
const evidence = mkdtempSync(join(tmpdir(), "mermaide-companion-ios-check-"));
const env = { ...process.env, EXPO_NO_TELEMETRY: "1", EXPO_NO_DOTENV: "1", COCOAPODS_DISABLE_STATS: "1" };
let fixture, device, active;
function capture(command, args) {
  const result = spawnSync(command, args, { env, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed: ${result.stderr?.trim() || "Verify the installed Apple SDK and CocoaPods prerequisites."}`);
  return result.stdout.trim();
}
async function run(command, args, name, options = {}) {
  const output = createWriteStream(join(evidence, name), { mode: 0o600 });
  const child = spawn(command, args, { env, cwd: app, stdio: ["ignore", "pipe", "pipe"], ...options }); active = child;
  child.stdout.pipe(output, { end: false }); child.stderr.pipe(output, { end: false });
  try {
    await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", code => code === 0 ? resolve() : reject(new Error(`${command} failed; see ${join(evidence, name)}`))); });
  } finally { active = undefined; await new Promise(resolve => output.end(resolve)); }
}
const stop = () => { active?.kill("SIGTERM"); };
process.once("SIGINT", stop); process.once("SIGTERM", stop);
try {
  if (process.platform !== "darwin" || Number(process.versions.node.split(".")[0]) !== 24) throw new Error("Use Node 24 on macOS with Xcode and CocoaPods installed.");
  if (!existsSync(join(app, "ios/Pods/Manifest.lock"))) throw new Error("First run the documented offline Expo prebuild and CocoaPods install.");
  const available = JSON.parse(capture("xcrun", ["simctl", "list", "runtimes", "--json"])).runtimes;
  const runtime = available.filter(value => value.isAvailable && value.identifier.includes(".iOS-")).at(-1);
  const devices = JSON.parse(capture("xcrun", ["simctl", "list", "devicetypes", "--json"])).devicetypes;
  const version = runtime?.version.split(".").reduce((value, part, index) => value + Number(part) * 2 ** (16 - index * 8), 0);
  const type = devices.filter(value => value.productFamily === "iPhone" && value.minRuntimeVersion <= version && value.maxRuntimeVersion >= version).at(-1);
  if (!runtime || !type) throw new Error("Install an iOS Simulator runtime and compatible iPhone device type in Xcode.");
  device = capture("xcrun", ["simctl", "create", "Mermaide Companion QA " + Date.now(), type.identifier, runtime.identifier]);
  await run("xcrun", ["simctl", "boot", device], "boot.log");
  await run("xcrun", ["simctl", "bootstatus", device, "-b"], "boot-ready.log");
  fixture = await startNativeFixture();
  await run("xcrun", ["simctl", "keychain", device, "add-root-cert", fixture.cert], "fixture-ca.log");
  const pod = realpathSync(capture("/usr/bin/which", ["pod"]));
  await run("ruby", [join(app, "test/native/project.rb"), join(app, "ios/MermaideCompanion.xcodeproj"), join(app, "test/native/CompanionUITests.swift"), fixture.manifest], "test-project.log", { env: { ...env, GEM_HOME: join(dirname(dirname(pod)), "libexec") } });
  await run("xcodebuild", ["-workspace", join(app, "ios/MermaideCompanion.xcworkspace"), "-scheme", "CompanionQA", "-configuration", "Release", "-sdk", "iphonesimulator", "-destination", "id=" + device, "-derivedDataPath", join(evidence, "DerivedData"), "-resultBundlePath", join(evidence, "Native.xcresult"), "CODE_SIGNING_ALLOWED=YES", "CODE_SIGN_IDENTITY=-", "CODE_SIGN_STYLE=Manual", "DEVELOPMENT_TEAM=", "test"], "xcodebuild.log");
  console.log("PASS: isolated iOS native pairing, reply, question, saved-key restart, handoff, revocation, and forget. Evidence: " + evidence);
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally {
  if (device) {
    for (const action of ["shutdown", "delete"]) {
      try { capture("xcrun", ["simctl", action, device]); }
      catch (error) { console.error(error.message); process.exitCode = 1; }
    }
  }
  await fixture?.close(); process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop);
}
