import { expect, it } from "vitest";
import { parseTerminalSubmission } from "../src/terminal-text.ts";

it("uses the reviewed command catalog for terminal submission and refuses absent custom names", () => {
  expect(parseTerminalSubmission("/explain $& keep spaces", ["explain"])).toEqual({ kind: "command", command: "explain", arguments: "$& keep spaces" });
  expect(() => parseTerminalSubmission("/explain secret", [])).toThrow(/unknown/i);
  expect(() => parseTerminalSubmission("/../explain secret", ["../explain"])).toThrow(/unknown/i);
});
