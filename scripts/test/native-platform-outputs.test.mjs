import assert from "node:assert/strict";
import test from "node:test";

test("PTY output recipes include only outputs produced by the target's pinned build", async () => {
  const { ptyNativeOutputs } = await import("../../build/scripts/build-native.mjs");
  assert.deepEqual(ptyNativeOutputs("linux", "arm64").map(([file]) => file), ["pty.node"]);
  assert.deepEqual(ptyNativeOutputs("darwin", "arm64").map(([file]) => file), ["pty.node", "spawn-helper"]);
  assert.deepEqual(ptyNativeOutputs("win32", "x64").map(([file]) => file), ["pty.node", "conpty.node", "conpty_console_list.node", "winpty-agent.exe", "winpty.dll"]);
  assert.ok(ptyNativeOutputs("win32", "arm64").every(([, destination]) => destination.startsWith("node_modules/node-pty/prebuilds/win32-arm64/")));
});
