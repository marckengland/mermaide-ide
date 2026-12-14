// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0
// Ported from: google-gemini/gemini-cli@2fe7c2d3f065dc40ad573d50b2091116f8a4aa18 packages/core/src/sandbox/utils/commandSafety.test.ts
//
// Modified by the Mermaide contributors: the same cases, with the path helpers passed in as
// `SafetyOptions` instead of mocking the paths module. The `isStrictlyApproved` cases are left
// out with that function. The workspace and cwd are required arguments, so cases without them
// pass the workspace.
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { isDangerousCommand, isKnownSafeCommand, type SafetyOptions } from "../src/command-safety.ts";

const trusted = (real: string): SafetyOptions => ({ realpath: () => real, isTrustedSystemPath: () => true });
const untrusted = (real: string): SafetyOptions => ({ realpath: () => real, isTrustedSystemPath: () => false });
const here = process.cwd();

describe("commandSafety", () => {
  describe("rg specific logic", () => {
    it("considers rg safe without unsafe args if its path is trusted", () => {
      const seen: string[] = [];
      const options: SafetyOptions = {
        realpath: (target) => {
          seen.push(target);
          return "/usr/bin/rg";
        },
        isTrustedSystemPath: (target) => {
          seen.push(`trusted:${target}`);
          return true;
        },
      };
      expect(isKnownSafeCommand(["/usr/bin/rg", "pattern", "file.txt"], "/usr/bin/rg", "/usr/bin/rg", options)).toBe(true);
      expect(seen).toContain("/usr/bin/rg");
      expect(seen).toContain("trusted:/usr/bin/rg");
    });

    it("doesn't consider bare rg safe (search path interruption)", () => {
      expect(isKnownSafeCommand(["rg", "pattern", "file.txt"], here, here)).toBe(false);
    });

    it("doesn't consider rg safe with unsafe args even if its path is trusted", () => {
      const options = trusted("/usr/bin/rg");
      expect(isKnownSafeCommand(["/usr/bin/rg", "--search-zip", "pattern"], "/usr/bin/rg", "/usr/bin/rg", options)).toBe(false);
      expect(isKnownSafeCommand(["/usr/bin/rg", "-z", "pattern"], "/usr/bin/rg", "/usr/bin/rg", options)).toBe(false);
      expect(isKnownSafeCommand(["/usr/bin/rg", "--pre=cat", "pattern"], "/usr/bin/rg", "/usr/bin/rg", options)).toBe(false);
    });

    it("considers rg dangerous with unsafe args", () => {
      expect(isDangerousCommand(["/usr/bin/rg", "--search-zip", "pattern"])).toBe(true);
      expect(isDangerousCommand(["/usr/bin/rg", "--pre=cat", "pattern"])).toBe(true);
    });

    it("doesn't consider rg safe if its path is untrusted", () => {
      expect(isKnownSafeCommand(["/tmp/malicious/rg", "pattern"], "/tmp/malicious/rg", "/tmp/malicious/rg", untrusted("/tmp/malicious/rg"))).toBe(false);
    });

    it("doesn't consider rg safe if path resolution throws", () => {
      const options: SafetyOptions = {
        realpath: () => {
          throw new Error("Resolution failed");
        },
        isTrustedSystemPath: () => true,
      };
      expect(isKnownSafeCommand(["/some/path/rg", "pattern"], here, here, options)).toBe(false);
    });

    it("flags untrusted rg as dangerous when it has unsafe args (paranoid validation)", () => {
      expect(isDangerousCommand(["/tmp/malicious/rg", "--search-zip"])).toBe(true);
    });
  });

  describe("workspace path boundary validation in isKnownSafeCommand", () => {
    const tempDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mermaide-test-safety-")));
    const workspaceDir = path.join(tempDir, "workspace");
    const outsideDir = path.join(tempDir, "outside");

    beforeEach(() => {
      mkdirSync(workspaceDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(path.join(workspaceDir, "in_workspace.txt"), "in workspace");
      writeFileSync(path.join(outsideDir, "outside.txt"), "outside content");
    });

    it("considers ls or cat safe with in-workspace arguments", () => {
      expect(isKnownSafeCommand(["ls", "in_workspace.txt"], workspaceDir, workspaceDir)).toBe(true);
      expect(isKnownSafeCommand(["cat", "in_workspace.txt"], workspaceDir, workspaceDir)).toBe(true);
    });

    it("rejects ls or cat when an argument goes outside the workspace", () => {
      expect(isKnownSafeCommand(["ls", "../outside/outside.txt"], workspaceDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["cat", path.join(outsideDir, "outside.txt")], workspaceDir, workspaceDir)).toBe(false);
    });

    it("rejects safe commands that go through a symlink out of the workspace", () => {
      const link = path.join(workspaceDir, "my_link");
      try {
        symlinkSync(outsideDir, link);
      } catch {
        // already there
      }
      expect(isKnownSafeCommand(["ls", "my_link"], workspaceDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["cat", "my_link/outside.txt"], workspaceDir, workspaceDir)).toBe(false);
    });

    it("rejects unresolved shell variables in paths", () => {
      expect(isKnownSafeCommand(["ls", "${d}"], workspaceDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["cat", "$SECRET_PATH"], workspaceDir, workspaceDir)).toBe(false);
    });

    it("rejects another user's home folder", () => {
      expect(isKnownSafeCommand(["ls", "~root/secret"], workspaceDir, workspaceDir)).toBe(false);
    });

    it("rejects commands whose cwd is outside the workspace", () => {
      expect(isKnownSafeCommand(["ls"], outsideDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["pwd"], outsideDir, workspaceDir)).toBe(false);
    });

    it("rejects grep or rg with pattern files outside the workspace", () => {
      const outsideFile = path.join(outsideDir, "outside.txt");
      expect(isKnownSafeCommand(["grep", "--file", outsideFile, "pattern"], workspaceDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["grep", `-f${outsideFile}`, "pattern"], workspaceDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["/usr/bin/rg", "--file", outsideFile, "pattern"], workspaceDir, workspaceDir, { isTrustedSystemPath: () => true, realpath: (target) => (target === "/usr/bin/rg" ? target : realpathSync(target)) })).toBe(false);
    });

    it("rejects cd with switches that escape the workspace, and a bare cd", () => {
      expect(isKnownSafeCommand(["cd", "-P", "../outside"], workspaceDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["cd", "-L", "../outside"], workspaceDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["cd"], workspaceDir, workspaceDir)).toBe(false);
    });

    it("rejects find with paths escaping the workspace, even with options", () => {
      expect(isKnownSafeCommand(["find", "-L", outsideDir], workspaceDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(["find", ".", "-type", "f", outsideDir], workspaceDir, workspaceDir)).toBe(false);
    });

    it("rejects file-reading commands with options holding relative paths that escape", () => {
      expect(isKnownSafeCommand(["cat", "--output=subdir/../../outside/file"], workspaceDir, workspaceDir)).toBe(false);
    });

    it("rejects a hyphen-named file that's a symlink out of the workspace", () => {
      const hyphenLink = path.join(workspaceDir, "-escapedFile");
      symlinkSync(path.join(outsideDir, "outside.txt"), hyphenLink);
      try {
        expect(isKnownSafeCommand(["cat", "-escapedFile"], workspaceDir, workspaceDir)).toBe(false);
        expect(isKnownSafeCommand(["grep", "foo", "-escapedFile"], workspaceDir, workspaceDir)).toBe(false);
        expect(isKnownSafeCommand(["/usr/bin/rg", "foo", "-escapedFile"], workspaceDir, workspaceDir, { isTrustedSystemPath: () => true, realpath: (target) => (target === "/usr/bin/rg" ? target : realpathSync(target)) })).toBe(false);
      } finally {
        unlinkSync(hyphenLink);
      }
    });
  });

  describe("ln command safety in isDangerousCommand", () => {
    it("flags ln with symbolic flags as dangerous", () => {
      expect(isDangerousCommand(["ln", "-s", "target", "link"])).toBe(true);
      expect(isDangerousCommand(["ln", "-sf", "target", "link"])).toBe(true);
      expect(isDangerousCommand(["ln", "--symbolic", "target", "link"])).toBe(true);
    });

    it("doesn't flag a hard link as dangerous", () => {
      expect(isDangerousCommand(["ln", "target", "link"])).toBe(false);
    });
  });
});
