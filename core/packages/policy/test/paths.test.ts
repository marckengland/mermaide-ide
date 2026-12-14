// The shared path helpers: canonicalization and containment. Windows' short names can't be made
// on macOS or Linux, so the win32 cases run `path.win32` over an injected realpath; the POSIX
// cases run on real symlinked temp folders (`/var` is `/private/var` on macOS: the same bug).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalPath, compileLayer, isInside, isSubpath, lexicalRelative, pathBelow, relativeInside } from "../src/index.ts";

/** A Windows file system: existing folders (any case), and the 8.3 short name `RUNNER~1` for `runneradmin`. */
function fakeWindows(existing: readonly string[]) {
  const known = new Set(existing.map((dir) => dir.toLowerCase()));
  const realpath = (target: string): string => {
    const long = path.win32.resolve(target).replace(/^C:\\Users\\RUNNER~1(?=\\|$)/i, "C:\\Users\\runneradmin");
    if (!known.has(long.toLowerCase())) throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
    // The on-disk spelling: the drive upper-case, the rest as it was created.
    return existing.find((dir) => dir.toLowerCase() === long.toLowerCase()) ?? long;
  };
  return { path: path.win32, realpath, foldCase: true } as const;
}

describe("path helpers on Windows (path.win32)", () => {
  const ws = "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\mermaide-x\\ws";
  const win = fakeWindows(["C:\\", "C:\\Users", "C:\\Users\\runneradmin", "C:\\Users\\runneradmin\\AppData", "C:\\Users\\runneradmin\\AppData\\Local", "C:\\Users\\runneradmin\\AppData\\Local\\Temp", "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\mermaide-x", ws, `${ws}\\src`, "D:\\"]);
  const short = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\mermaide-x\\ws";

  it("canonicalPath expands the short name, and a missing file resolves through its folder", () => {
    expect(canonicalPath(short, win)).toBe(ws);
    expect(canonicalPath(`${short}\\src\\new\\file.ts`, win)).toBe(`${ws}\\src\\new\\file.ts`);
    expect(canonicalPath("c:\\users\\runner~1\\appdata\\local\\temp\\mermaide-x\\WS", win)).toBe(ws);
  });

  it("isInside holds whichever side uses the short name, and never across drives or out through ..", () => {
    expect(isInside(short, `${ws}\\.env`, win)).toBe(true);
    expect(isInside(ws, `${short}\\.env`, win)).toBe(true);
    expect(isInside(short, short, win)).toBe(true);
    expect(relativeInside(short, `${ws}\\src\\a.ts`, win)).toBe("src/a.ts");
    expect(isInside(ws, "D:\\Users\\runneradmin\\AppData\\Local\\Temp\\mermaide-x\\ws\\a", win)).toBe(false);
    expect(isInside(ws, `${ws}\\..\\ws-other\\a`, win)).toBe(false);
    expect(isInside(ws, `${ws}-other\\a`, win)).toBe(false);
    expect(isInside(ws, `${ws}\\..x`, win)).toBe(true);
  });

  it("compares drive letters and names case-insensitively, keeping the target's spelling", () => {
    expect(lexicalRelative("c:\\ws", "C:\\WS\\Src\\A.ts", win)).toBe("Src/A.ts");
    expect(isSubpath("C:\\ws", "c:\\ws", win)).toBe(true);
    expect(isSubpath("C:\\ws", "D:\\ws", win)).toBe(false);
  });

  it("handles UNC shares: the same share is inside, another share or server isn't", () => {
    const unc = { path: path.win32, foldCase: true } as const;
    expect(lexicalRelative("\\\\srv\\share\\ws", "\\\\srv\\share\\ws\\a\\b.txt", unc)).toBe("a/b.txt");
    expect(isSubpath("\\\\srv\\share\\ws", "\\\\srv\\other\\ws\\a", unc)).toBe(false);
    expect(isSubpath("\\\\srv\\share\\ws", "\\\\srv2\\share\\ws\\a", unc)).toBe(false);
    expect(isSubpath("\\\\srv\\share\\ws", "C:\\ws\\a", unc)).toBe(false);
  });

  it("pathBelow finds the root through its alias and keeps what's below it as written", () => {
    expect(pathBelow(ws, `${short}\\link\\.env`, win)).toBe("link/.env");
    expect(pathBelow(short, `${ws}\\src\\a.ts`, win)).toBe("src/a.ts");
    expect(pathBelow(ws, "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\elsewhere\\a", win)).toBeUndefined();
  });

  it("a rooted path rule without a drive (/tmp/**) takes the workspace's drive, as its targets do, not the process's", () => {
    const rule = (base: string) => compileLayer({ source: "user", file: null, config: { version: 1, rules: [{ kind: "external_directory", pattern: "/tmp/**", decision: "allow" }] } }, { ...win, base }).layer.rules[0];
    const matches = (base: string, target: string) => rule(base)?.matches({ kind: "path", candidates: [target] });
    // The workspace on C: (the runner's temp folder) while the Core runs from D:\a\… (the checkout).
    expect(matches(ws, "C:\\tmp\\mermaide-policy-outside\\notes.txt")).toBe(true);
    expect(matches(ws, "D:\\tmp\\mermaide-policy-outside\\notes.txt")).toBe(false);
    expect(matches("D:\\work\\ws", "D:\\tmp\\notes.txt")).toBe(true);
    expect(matches("D:\\work\\ws", "C:\\tmp\\notes.txt")).toBe(false);
  });
});

describe("path helpers on POSIX (real symlinks)", () => {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-paths-")));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const posix = process.platform !== "win32";
  const real = path.join(base, "real");
  const ws = path.join(real, "ws");
  const alias = path.join(base, "alias");
  if (posix) {
    mkdirSync(path.join(ws, "src"), { recursive: true });
    mkdirSync(path.join(base, "elsewhere", "dir"), { recursive: true });
    symlinkSync(real, alias);
    symlinkSync(path.join(base, "elsewhere", "dir"), path.join(ws, "out"));
  }

  it.skipIf(!posix)("a workspace named through a symlinked folder is the same workspace", () => {
    expect(canonicalPath(path.join(alias, "ws"))).toBe(ws);
    expect(canonicalPath(path.join(alias, "ws", "new", "file.ts"))).toBe(path.join(ws, "new", "file.ts"));
    expect(isInside(path.join(alias, "ws"), path.join(ws, ".env"))).toBe(true);
    expect(isInside(ws, path.join(alias, "ws", ".env"))).toBe(true);
    expect(pathBelow(ws, path.join(alias, "ws", "src", "a.ts"))).toBe("src/a.ts");
  });

  it.skipIf(!posix)("a symlink out of the root is outside, and .. after it goes up from where it points", () => {
    expect(isInside(ws, path.join(ws, "out", "x"))).toBe(false);
    expect(pathBelow(ws, path.join(ws, "out", "x"))).toBe("out/x");
    expect(canonicalPath(`${ws}/out/../x`)).toBe(path.join(base, "elsewhere", "x"));
    expect(isInside(ws, `${ws}/out/../x`)).toBe(false);
  });

  it("the OS temp folder as the OS names it is inside its canonical path (/var and /private/var on macOS)", () => {
    const raw = mkdtempSync(path.join(os.tmpdir(), "mermaide-paths-raw-"));
    try {
      expect(isInside(raw, path.join(realpathSync.native(raw), "a", ".env"))).toBe(true);
      expect(isInside(realpathSync.native(raw), path.join(raw, "a"))).toBe(true);
      expect(pathBelow(realpathSync.native(raw), path.join(raw, "a", "b"))).toBe("a/b");
    } finally {
      rmSync(raw, { recursive: true, force: true });
    }
  });
});

describe("lexicalRelative (properties)", () => {
  const segment = fc.stringMatching(/^[A-Za-z0-9._-]{1,8}$/).filter((name) => name !== "." && name !== "..");
  it("a path joined below the root is inside with its own segments, and one .. above it is outside", () => {
    fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 5 }), segment, (segments, sibling) => {
        for (const [p, root] of [[path.posix, "/ws/root"], [path.win32, "C:\\ws\\root"]] as const) {
          const options = { path: p, foldCase: p === path.win32 };
          expect(lexicalRelative(root, p.join(root, ...segments), options)).toBe(segments.join("/"));
          // `root/../<sibling>` is the root again only when the sibling is named like it.
          expect(isSubpath(root, p.join(root, "..", sibling, ...segments), options)).toBe((options.foldCase ? sibling.toLowerCase() : sibling) === "root");
        }
      }),
    );
  });
});
