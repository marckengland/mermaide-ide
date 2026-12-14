import { expect, it } from "vitest";
import * as protocol from "../src/index.ts";

it("keeps the fifteen built-ins and rejects malformed command names and invocation fields", () => {
  expect(protocol).toHaveProperty("BuiltinCommandName");
  expect(protocol.BuiltinCommandName.options).toEqual(["spec", "plan", "bugfix", "compact", "rewind", "new", "model", "agent", "goal", "context", "usage", "init", "review", "mcp", "export"]);
  expect(protocol.CommandInvocation.parse({ command: "mcp" })).toEqual({ command: "mcp", arguments: "" });
  expect(protocol.CommandInvocation.safeParse({ command: "../custom" }).success).toBe(false);
  expect(protocol.CommandInvocation.parse({ command: "custom" })).toEqual({ command: "custom", arguments: "" });
  expect(protocol.CommandInvocation.safeParse({ command: "new", shell: "execute" }).success).toBe(false);
  expect(protocol.CommandRequest.parse({ command: "new" })).toEqual({ command: "new", arguments: "" });
  expect(protocol.CommandOutput.parse({ kind: "output", text: "Available models", format: "text" }).kind).toBe("output");
});
