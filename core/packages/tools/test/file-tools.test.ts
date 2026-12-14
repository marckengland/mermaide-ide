// The file tools against a real temp workspace and the real ripgrep binary.
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Exclusion } from "@mermaide/policy";
import { globTool, grepTool, lsTool, readTool, Workspace, writeTool } from "../src/index.ts";
import { cleanup, context, files, tempDir } from "./support.ts";

afterEach(cleanup);

function setup() {
  const ws = tempDir();
  files(ws, {
    "src/a.ts": "export const a = 1;\nexport const b = 2;\n",
    "src/nested/c.ts": "// TODO: c\nconst c = 'Needle';\n",
    "notes.md": "needle in notes\n",
    ".env": "API=needle\n",
    ".gitignore": "dist/\n",
    "dist/out.ts": "needle in build output\n",
  });
  return { ws, workspace: new Workspace(ws) };
}

describe("read", () => {
  it("returns numbered lines, a window of them, and the file as the redaction path", async () => {
    const { ws, workspace } = setup();
    writeFileSync(join(ws, "long.txt"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"));
    const tool = readTool({ workspace });
    expect(tool.permissions?.({ path: "src/a.ts" })).toEqual([{ kind: "read", target: "src/a.ts", cwd: ws }]);
    expect(await tool.run({ path: "src/a.ts" }, context())).toEqual({ output: "     1\texport const a = 1;\n     2\texport const b = 2;", sourcePath: "src/a.ts" });
    const window = await tool.run({ path: "long.txt", offset: 3, limit: 2 }, context());
    expect(window.output).toBe("     3\tline 3\n     4\tline 4\n(6 more lines; continue with offset 5)");
  });

  it("refuses folders, binary files, and missing files", async () => {
    const { ws, workspace } = setup();
    writeFileSync(join(ws, "bin.dat"), Buffer.from([1, 0, 2, 3]));
    const tool = readTool({ workspace });
    expect(await tool.run({ path: "src" }, context())).toMatchObject({ isError: true, output: expect.stringContaining("ls tool") });
    expect(await tool.run({ path: "bin.dat" }, context())).toMatchObject({ isError: true, output: expect.stringContaining("binary") });
    expect(await tool.run({ path: "nope.txt" }, context())).toMatchObject({ isError: true, output: "No file at nope.txt." });
    expect(tool.permissions?.({})).toBeUndefined();
  });
});

describe("write", () => {
  it("creates and replaces workspace files and reports them as edited", async () => {
    const { ws, workspace } = setup();
    const tool = writeTool({ workspace });
    expect(tool.permissions?.({ path: "src/new.ts", content: "x" })).toEqual([{ kind: "write", target: "src/new.ts", cwd: ws }]);
    expect(await tool.run({ path: "src/deep/new.ts", content: "hi\n" }, context())).toEqual({ output: "Created src/deep/new.ts (3 bytes).", editedFiles: ["src/deep/new.ts"] });
    expect(await tool.run({ path: "src/a.ts", content: "x\n" }, context())).toEqual({ output: "Wrote src/a.ts (2 bytes).", editedFiles: ["src/a.ts"] });
    expect(readFileSync(join(ws, "src/a.ts"), "utf8")).toBe("x\n");
  });

  // Making symlinks on Windows needs a privilege.
  it.skipIf(process.platform === "win32")("never writes outside the workspace, through symlinks either", async () => {
    const { ws, workspace } = setup();
    const outside = tempDir();
    symlinkSync(outside, join(ws, "escape"));
    symlinkSync(join(outside, "target.txt"), join(ws, "link.txt"));
    const tool = writeTool({ workspace });
    for (const path of ["../outside.txt", join(outside, "abs.txt"), "escape/through.txt", "link.txt"]) {
      expect(await tool.run({ path, content: "no" }, context())).toMatchObject({ isError: true, output: "Refused: the path must be inside the workspace." });
    }
    expect(existsSync(join(outside, "through.txt"))).toBe(false);
    expect(existsSync(join(outside, "target.txt"))).toBe(false);
  });

  it("property: a path the write tool accepts is always inside the workspace", async () => {
    const { ws, workspace } = setup();
    mkdirSync(join(ws, "a", "b"), { recursive: true });
    const segment = fc.constantFrom("..", ".", "a", "b", "", "x.txt");
    await fc.assert(
      fc.asyncProperty(fc.array(segment, { minLength: 1, maxLength: 6 }), fc.boolean(), async (segments, absolute) => {
        const target = (absolute ? `${ws}/` : "") + segments.join("/");
        const landed = await workspace.writable(target);
        if (landed !== null) expect(workspace.contains(landed)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});

describe("ls", () => {
  it("lists a folder with folders marked, and the root by default", async () => {
    const { workspace } = setup();
    const tool = lsTool({ workspace });
    expect((await tool.run({}, context())).output).toBe("./\n  .env\n  .gitignore\n  dist/\n  notes.md\n  src/");
    expect((await tool.run({ path: "src" }, context())).output).toBe("src/\n  a.ts\n  nested/");
    expect(await tool.run({ path: "notes.md" }, context())).toMatchObject({ isError: true });
  });
});

describe("glob", () => {
  it("finds files by pattern and honors .gitignore", async () => {
    const { workspace } = setup();
    const tool = globTool({ workspace });
    expect((await tool.run({ pattern: "**/*.ts" }, context())).output).toBe("src/a.ts\nsrc/nested/c.ts");
    expect((await tool.run({ pattern: "*.ts", path: "src/nested" }, context())).output).toBe("src/nested/c.ts");
    expect((await tool.run({ pattern: "**/*.py" }, context())).output).toBe("No files match **/*.py.");
  });
});

describe("grep (ripgrep)", () => {
  it("returns file:line matches, honors .gitignore, and leaves out files the policy denies", async () => {
    const { ws, workspace } = setup();
    const tool = grepTool({ workspace, readDenied: (file) => file === join(ws, ".env") });
    const found = await tool.run({ pattern: "needle", ignoreCase: true }, context());
    expect(found.output).toBe("notes.md\n  1: needle in notes\nsrc/nested/c.ts\n  2: const c = 'Needle';\n(1 matches in files the policy denies were left out)");
    expect((await tool.run({ pattern: "const [ab]", include: "*.ts" }, context())).output).toBe("src/a.ts\n  1: export const a = 1;\n  2: export const b = 2;");
    expect((await tool.run({ pattern: "a = (", literal: true }, context())).output).toMatch(/^No matches/);
    expect(await tool.run({ pattern: "(" }, context())).toMatchObject({ isError: true, output: expect.stringContaining("grep failed") });
  });
});
describe("file exclusion (R38)", () => {
  function excludedSetup() {
    const ws = tempDir();
    files(ws, {
      ".mermaideignore": "secrets/\n*.pem\n",
      "secrets/key.txt": "needle secret\n",
      "certs/site.pem": "needle pem\n",
      "sub/.mermaideignore": "local.ts\n",
      "sub/local.ts": "needle local\n",
      "sub/shared.ts": "needle shared\n",
      "src/a.ts": "needle a\n",
      ".gitignore": "dist/\n",
      "dist/out.ts": "needle dist\n",
    });
    return { ws, workspace: new Workspace(ws), exclusion: new Exclusion({ workspace: ws, scratchDir: tempDir("mermaide-rg-") }) };
  }
  const denied = { isError: true, output: "Denied: excluded by .mermaideignore." };

  it("each file tool refuses an excluded path with the file that excluded it", async () => {
    const { ws, workspace, exclusion } = excludedSetup();
    expect(await readTool({ workspace, exclusion }).run({ path: "secrets/key.txt" }, context())).toEqual(denied);
    expect(await readTool({ workspace, exclusion }).run({ path: "sub/local.ts" }, context())).toEqual({ isError: true, output: "Denied: excluded by sub/.mermaideignore." });
    expect(await writeTool({ workspace, exclusion }).run({ path: "certs/new.pem", content: "x" }, context())).toEqual(denied);
    expect(existsSync(join(ws, "certs/new.pem"))).toBe(false);
    expect(await lsTool({ workspace, exclusion }).run({ path: "secrets" }, context())).toEqual(denied);
    expect(await globTool({ workspace, exclusion }).run({ pattern: "*", path: "secrets" }, context())).toEqual(denied);
    expect(await grepTool({ workspace, exclusion }).run({ pattern: "needle", path: "secrets/key.txt" }, context())).toEqual(denied);
  });

  it.skipIf(process.platform === "win32")("a symlink to an excluded file is refused", async () => {
    const { ws, workspace, exclusion } = excludedSetup();
    symlinkSync(join(ws, "secrets", "key.txt"), join(ws, "innocent.txt"));
    expect(await readTool({ workspace, exclusion }).run({ path: "innocent.txt" }, context())).toEqual(denied);
    expect(await writeTool({ workspace, exclusion }).run({ path: "innocent.txt", content: "x" }, context())).toEqual(denied);
    expect(readFileSync(join(ws, "secrets", "key.txt"), "utf8")).toBe("needle secret\n");
  });

  it("ls, glob, and grep leave excluded files out without a trace of their content", async () => {
    const { workspace, exclusion } = excludedSetup();
    expect((await lsTool({ workspace, exclusion }).run({}, context())).output).toBe("./\n  .gitignore\n  .mermaideignore\n  certs/\n  dist/\n  src/\n  sub/\n(1 excluded entry not shown)");
    expect((await globTool({ workspace, exclusion }).run({ pattern: "**/*" }, context())).output).toBe(".gitignore\n.mermaideignore\nsrc/a.ts\nsub/.mermaideignore\nsub/shared.ts");
    expect((await globTool({ workspace, exclusion }).run({ pattern: "*.ts", path: "sub" }, context())).output).toBe("sub/shared.ts");
    expect((await grepTool({ workspace, exclusion }).run({ pattern: "needle" }, context())).output).toBe("src/a.ts\n  1: needle a\nsub/shared.ts\n  1: needle shared");
    expect((await grepTool({ workspace, exclusion }).run({ pattern: "needle", path: "sub" }, context())).output).toBe("sub/shared.ts\n  1: needle shared");
  });

  it("grep's ripgrep skips excluded files itself, through --ignore-file", async () => {
    const { workspace, exclusion } = excludedSetup();
    // Only the ignore file: whatever is left out here, ripgrep left out.
    const ripgrepOnly = { excluded: () => ({ excluded: false as const }), ignored: () => false, ripgrepIgnoreFiles: () => exclusion.ripgrepIgnoreFiles() };
    expect((await grepTool({ workspace, exclusion: ripgrepOnly }).run({ pattern: "needle" }, context())).output).toBe("src/a.ts\n  1: needle a\nsub/shared.ts\n  1: needle shared");
  });

  it(".gitignore scopes search, but an ignored file can still be read by name", async () => {
    const { workspace, exclusion } = excludedSetup();
    expect((await grepTool({ workspace, exclusion }).run({ pattern: "needle dist" }, context())).output).toBe("No matches for needle dist.");
    expect((await grepTool({ workspace, exclusion }).run({ pattern: "needle", include: "*.ts" }, context())).output).toBe("src/a.ts\n  1: needle a\nsub/shared.ts\n  1: needle shared");
    expect((await grepTool({ workspace, exclusion }).run({ pattern: "needle", path: "dist", include: "*.ts" }, context())).output).toBe("dist/out.ts\n  1: needle dist");
    expect(await readTool({ workspace, exclusion }).run({ path: "dist/out.ts" }, context())).toEqual({ output: "     1\tneedle dist", sourcePath: "dist/out.ts" });
  });
});
