// Copyright (c) 2026 Kilo Code
// Copyright (c) 2025 opencode
// SPDX-License-Identifier: MIT
// Ported from: Kilo-Org/kilocode@7d977bce994af36f0edf752cb53e3aefc7aeb214 packages/opencode/test/permission/arity.test.ts
//
// Modified by the Mermaide contributors: the same cases on vitest.
import { expect, it } from "vitest";
import { prefix } from "../src/arity.ts";

it("arity 1: unknown commands default to the first word", () => {
  expect(prefix(["unknown", "command", "subcommand"])).toEqual(["unknown"]);
  expect(prefix(["touch", "foo.txt"])).toEqual(["touch"]);
});

it("arity 2: two-word commands", () => {
  expect(prefix(["git", "checkout", "main"])).toEqual(["git", "checkout"]);
  expect(prefix(["docker", "run", "nginx"])).toEqual(["docker", "run"]);
});

it("arity 3: three-word commands", () => {
  expect(prefix(["aws", "s3", "ls", "my-bucket"])).toEqual(["aws", "s3", "ls"]);
  expect(prefix(["npm", "run", "dev", "script"])).toEqual(["npm", "run", "dev"]);
});

it("the longest match wins for nested prefixes", () => {
  expect(prefix(["docker", "compose", "up", "service"])).toEqual(["docker", "compose", "up"]);
  expect(prefix(["consul", "kv", "get", "config"])).toEqual(["consul", "kv", "get"]);
});

it("matches of exactly the arity's length", () => {
  expect(prefix(["git", "checkout"])).toEqual(["git", "checkout"]);
  expect(prefix(["npm", "run", "dev"])).toEqual(["npm", "run", "dev"]);
});

it("edge cases", () => {
  expect(prefix([])).toEqual([]);
  expect(prefix(["single"])).toEqual(["single"]);
  expect(prefix(["git"])).toEqual(["git"]);
});
