// Copyright (c) 2026 Kilo Code
// Copyright (c) 2025 opencode
// SPDX-License-Identifier: MIT
// Ported from: Kilo-Org/kilocode@7d977bce994af36f0edf752cb53e3aefc7aeb214 packages/opencode/test/util/wildcard.test.ts
//
// Modified by the Mermaide contributors: the `match` cases on vitest. The `all` and
// `allStructured` cases are left out with those helpers (Mermaide's rules are last-match-wins).
// Added: `**/` matching zero or more folders.
import { describe, expect, it } from "vitest";
import { match } from "../src/wildcard.ts";

describe("wildcard match", () => {
  it("handles glob tokens", () => {
    expect(match("file1.txt", "file?.txt")).toBe(true);
    expect(match("file12.txt", "file?.txt")).toBe(false);
    expect(match("foo+bar", "foo+bar")).toBe(true);
  });

  it("matches a command with or without arguments for a trailing space and wildcard", () => {
    expect(match("ls", "ls *")).toBe(true);
    expect(match("ls -la", "ls *")).toBe(true);
    expect(match("ls foo bar", "ls *")).toBe(true);
    // "ls*" (no space) matches "ls", and also "lstmeval", which is the case to avoid.
    expect(match("ls", "ls*")).toBe(true);
    expect(match("lstmeval", "ls*")).toBe(true);
    expect(match("lstmeval", "ls *")).toBe(false);
    expect(match("git status", "git *")).toBe(true);
    expect(match("git", "git *")).toBe(true);
    expect(match("git commit -m foo", "git *")).toBe(true);
  });

  it("normalizes slashes for cross-platform globbing", () => {
    expect(match("C:\\Windows\\System32\\*", "C:/Windows/System32/*")).toBe(true);
    expect(match("C:/Windows/System32/drivers", "C:\\Windows\\System32\\*")).toBe(true);
  });

  it("is case-insensitive on Windows only", () => {
    if (process.platform === "win32") {
      expect(match("C:\\windows\\system32\\hosts", "C:/Windows/System32/*")).toBe(true);
      expect(match("c:/windows/system32/hosts", "C:\\Windows\\System32\\*")).toBe(true);
    } else {
      expect(match("/users/test/file", "/Users/test/*")).toBe(false);
    }
  });

  it("matches **/ as zero or more folders (Mermaide)", () => {
    expect(match(".env", "**/.env*")).toBe(true);
    expect(match("app/.env.local", "**/.env*")).toBe(true);
    expect(match("/home/me/project/.env", "**/.env*")).toBe(true);
    expect(match("src/env.ts", "**/.env*")).toBe(false);
  });
});
