// Copyright (c) 2026 Kilo Code
// SPDX-License-Identifier: MIT
// Ported from: Kilo-Org/kilocode@7d977bce994af36f0edf752cb53e3aefc7aeb214 packages/opencode/test/kilocode/bash-hierarchy.test.ts
//
// Modified by the Mermaide contributors: the same cases on vitest.
import { describe, expect, it } from "vitest";
import { addAll } from "../src/hierarchy.ts";

function collect(command: string[], text: string): string[] {
  const set = new Set<string>();
  addAll(set, command, text);
  return [...set];
}

describe("addAll", () => {
  it("an arity-1 command with arguments gives the base wildcard and the exact text", () => {
    const result = collect(["ls", "-la"], "ls -la");
    expect(result).toContain("ls *");
    expect(result).toContain("ls -la");
  });

  it("an arity-2 command without extra arguments skips the redundant exact text", () => {
    expect(collect(["git", "status"], "git status")).toEqual(["git *", "git status *"]);
  });

  it("an arity-2 command with extra arguments includes the exact text", () => {
    expect(collect(["npm", "install", "lodash"], "npm install lodash")).toEqual(["npm *", "npm install *", "npm install lodash"]);
  });

  it("an arity-3 command without extra arguments skips the redundant exact text", () => {
    expect(collect(["npm", "run", "dev"], "npm run dev")).toEqual(["npm *", "npm run *", "npm run dev *"]);
  });

  it("an arity-3 command with extra arguments includes the exact text", () => {
    expect(collect(["docker", "compose", "up", "-d"], "docker compose up -d")).toEqual(["docker *", "docker compose *", "docker compose up *", "docker compose up -d"]);
  });

  it("a single word without arguments skips the redundant exact text", () => {
    expect(collect(["pwd"], "pwd")).toEqual(["pwd *"]);
  });

  it("an empty command gives nothing", () => {
    expect(collect([], "")).toEqual([]);
  });

  it("an unknown command with arguments includes the exact text", () => {
    expect(collect(["mycustomtool", "arg1", "arg2"], "mycustomtool arg1 arg2")).toEqual(["mycustomtool *", "mycustomtool arg1 arg2"]);
  });

  it("duplicates are dropped", () => {
    const set = new Set<string>();
    addAll(set, ["git", "status"], "git status");
    addAll(set, ["git", "diff"], "git diff");
    expect([...set].filter((pattern) => pattern === "git *")).toHaveLength(1);
  });
});
