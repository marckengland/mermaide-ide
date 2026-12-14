import { expect, it } from "vitest";
import { descendantPids, parseLsofPorts } from "../src/process-ports.ts";

it("selects only a PTY's process tree and deduplicates OS-reported listening ports", () => {
  const selected = descendantPids([100], [{ pid: 200, parent: 100 }, { pid: 300, parent: 200 }, { pid: 400, parent: 1 }]);
  expect([...selected]).toEqual([100, 200, 300]);
  const sockets = "p200\nn127.0.0.1:3000\nn[::1]:3000\np300\nn*:4000\np400\nn*:5000\np100\nn*:99999\n";
  expect(parseLsofPorts(sockets, selected)).toEqual([3000, 4000]);
});
