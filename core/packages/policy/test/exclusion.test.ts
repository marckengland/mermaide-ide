// File exclusion (R38): the gitignore-syntax matcher, nested files and their precedence, the
// hard-deny families against `.gitignore`'s search scope, symlinks, the workspace walk for the
// sandbox, and the ripgrep ignore file. A property checks the matcher against `git check-ignore`.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Exclusion, lastIgnoreMatch, parseIgnore } from "../src/index.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-exclusion-")));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return root;
}

const matches = (patterns: string, relative: string, isDirectory = false): boolean => {
  const rule = lastIgnoreMatch(parseIgnore(patterns, { caseInsensitive: false }), relative, isDirectory);
  return rule !== undefined && !rule.negated;
};

describe("gitignore syntax", () => {
  it.each([
    ["*.log", "debug.log", true],
    ["*.log", "a/b/debug.log", true],
    ["*.log", "debug.log.txt", false],
    ["/build", "build", true],
    ["/build", "src/build", false],
    ["doc/*.txt", "doc/notes.txt", true],
    ["doc/*.txt", "doc/sub/notes.txt", false],
    ["doc/**/*.txt", "doc/sub/deep/notes.txt", true],
    ["doc/**/*.txt", "doc/notes.txt", true],
    ["**/secrets", "a/b/secrets", true],
    ["a/**", "a/b", true],
    ["a/**", "a", false],
    ["file?.md", "file1.md", true],
    ["file?.md", "file/.md", false],
    ["[abc].ts", "b.ts", true],
    ["[!abc].ts", "d.ts", true],
    ["[!abc].ts", "a.ts", false],
    ["\\#hash", "#hash", true],
    ["\\!bang", "!bang", true],
    ["trailing\\ ", "trailing ", true],
    ["trailing   ", "trailing", true],
    ["# comment", "# comment", false],
    // `**` forms, each checked against `git check-ignore --no-index` (git 2.55). A `**` next to
    // start, end, or `/` crosses folders, and each `**/` also matches no folder at all, repeated
    // ones included; any other `**` is a plain `*`.
    ["**/**/src", "src", true],
    ["**/**/a", "a", true],
    ["**/**/a", "x/y/a", true],
    ["**/**", "a", true],
    ["**/**/**", "a/b/c", true],
    ["a/**/**/b", "a/b", true],
    ["a/**/**/b", "a/x/y/b", true],
    ["a/**/**/**/b", "a/b", true],
    ["a/***/b", "a/b", true],
    ["a/***/b", "a/x/y/b", true],
    ["a/**/b/**/c", "a/b/c", true],
    ["a/**/**", "a", false],
    ["a/**/**", "a/b/c", true],
    ["**/a/**", "a", false],
    ["**/a/**", "x/a/b", true],
    ["a**b", "axb", true],
    ["a**b", "ax/yb", false],
    ["**a", "x/a", true],
    ["x/a**", "x/ab", true],
    ["x/a**", "x/ab/c", false],
    ["a**/b", "ab/b", true],
    ["a**/b", "a/x/b", false],
    ["a/**b", "a/xb", true],
    ["a/**b", "a/x/yb", false],
    ["**\\/x", "x", false],
    ["**\\/x", "a/b/x", true],
    ["a/**\\/x", "a/x", false],
    ["a/**\\/x", "a/b/c/x", true],
    ["\\**/x", "*a/x", true],
    ["\\**/x", "a/x", false],
    // Classes, also checked against git: `[:name:]` classes, `\` escapes, a reversed range
    // matching its first character only, `]` first, and never `/`. An unclosed `[` or an unknown
    // `[:name:]` matches nothing.
    ["[[:alpha:]]/a", "a/a", true],
    ["[[:digit:]x]", "x", true],
    ["[[:digit:]x]", "a", false],
    ["[[:foo:]]", "f", false],
    ["[[:alpha]b", "[b", true],
    ["[[:alpha]b", "zb", false],
    ["a[b", "a[b", false],
    ["a\\[b", "a[b", true],
    ["a[z-a]x", "azx", true],
    ["a[z-a]x", "aax", false],
    ["[\\d]", "d", true],
    ["[\\d]", "1", false],
    ["[a\\]b]", "]", true],
    ["[a\\]b]", "\\", false],
    ["[!]a]", "]", false],
    ["[!]a]", "b", true],
    ["[a-c-e]", "-", true],
    ["[a-c-e]", "d", false],
    ["x[/]y", "x/y", false],
    ["x[!a]y", "x/y", false],
    // Bytes, not characters: `é` is two.
    ["a?", "aé", false],
    ["a??", "aé", true],
  ])("%s against %s: %s", (pattern, relative, expected) => {
    expect(matches(pattern, relative)).toBe(expected);
  });

  it("a trailing slash matches folders only", () => {
    expect(matches("cache/", "cache", true)).toBe(true);
    expect(matches("cache/", "cache", false)).toBe(false);
    // Only one slash comes off; `a/` is then a path that needs a slash of its own, as in git.
    expect(matches("a//", "a", true)).toBe(false);
  });

  it("skips a UTF-8 BOM at the start of the file", () => {
    expect(lastIgnoreMatch(parseIgnore("\uFEFFbom.txt\n", { caseInsensitive: false }), "bom.txt", false)).toMatchObject({ pattern: "bom.txt", line: 1 });
  });

  it("folds case as git does with core.ignorecase: not a class's single characters or an escaped one", () => {
    const folded = (patterns: string, relative: string) => lastIgnoreMatch(parseIgnore(patterns, { caseInsensitive: true }), relative, false) !== undefined;
    expect(folded("Doc/*.TXT", "doc/a.txt")).toBe(true);
    expect(folded("[[:upper:]]u", "uu")).toBe(true);
    expect(folded("[A-C]r", "br")).toBe(true);
    expect(folded("[A]x", "Ax")).toBe(false);
    expect(folded("[A]x", "ax")).toBe(false);
    expect(folded("\\Bq", "Bq")).toBe(false);
    expect(folded("\\Bq", "bq")).toBe(false);
  });

  it("the last matching line wins, and ! re-includes", () => {
    expect(matches("*.env\n!public.env", "public.env")).toBe(false);
    expect(matches("*.env\n!public.env", "private.env")).toBe(true);
    expect(matches("!public.env\n*.env", "public.env")).toBe(true);
  });

  /** The matcher against `git check-ignore` in a scratch repo: random patterns, a random file path. */
  const agreesWithGit = () => {
    const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "mermaide-gitcheck-")));
    roots.push(root);
    execFileSync("git", ["init", "-q", root]);
    const name = fc.constantFrom("a", "b", "src", "x.log", "y.env", "Doc", "n1");
    const piece = fc.constantFrom("a", "b", "src", "*", "*.log", "?", "**", "[ab]", "y.env", "n?", "Doc");
    const pattern = fc
      .tuple(fc.boolean(), fc.boolean(), fc.array(piece, { minLength: 1, maxLength: 3 }), fc.boolean())
      .map(([negated, leading, parts, trailing]) => `${negated ? "!" : ""}${leading ? "/" : ""}${parts.join("/")}${trailing ? "/" : ""}`);
    return fc.property(fc.array(pattern, { minLength: 1, maxLength: 4 }), fc.array(name, { minLength: 1, maxLength: 4 }), (patterns, segments) => {
      const text = `${patterns.join("\n")}\n`;
      writeFileSync(path.join(root, ".git", "info", "exclude"), text);
      const relative = segments.join("/");
      // The path is a file; its folders are folders (checked level by level, as git does).
      let expected = false;
      try {
        execFileSync("git", ["-C", root, "-c", "core.ignorecase=false", "check-ignore", "-q", "--no-index", relative], { stdio: "ignore" });
        expected = true;
      } catch {
        expected = false;
      }
      const rules = parseIgnore(text, { caseInsensitive: false });
      let actual = false;
      for (let depth = 1; depth <= segments.length && !actual; depth += 1) {
        const rule = lastIgnoreMatch(rules, segments.slice(0, depth).join("/"), depth < segments.length);
        actual = rule !== undefined && !rule.negated;
      }
      expect(actual).toBe(expected);
    });
  };

  it("agrees with git check-ignore (fast-check property)", () => {
    // **Validates: Requirements 38.1, 38.2**
    fc.assert(agreesWithGit(), { numRuns: 150 });
    // 150 `git check-ignore` runs: close to 5 s on the Windows runner.
  }, 60_000);

  it.each([
    // `["**/**/src", "a"]` against `src/y.env`: git ignores the folder `src`, so its file too.
    { seed: -953477518, path: "4:1:0:1:7:7:7:10" },
    // `**/**/a` against `a`.
    { seed: 1689431686, path: "102:5" },
  ])("replays a counterexample git disagreed on (seed $seed)", ({ seed, path: replay }) => {
    // **Validates: Requirements 38.1, 38.2**
    fc.assert(agreesWithGit(), { seed, path: replay });
  });
});

describe("Exclusion", () => {
  it("denies what .mermaideignore excludes, with the file that excluded it", () => {
    const root = tree({ ".mermaideignore": "secrets/\n*.pem\n", "secrets/key.txt": "k", "certs/site.pem": "p", "src/a.ts": "a" });
    const exclusion = new Exclusion({ workspace: root });
    expect(exclusion.excluded(path.join(root, "secrets", "key.txt"))).toMatchObject({ excluded: true, reason: "excluded by .mermaideignore" });
    expect(exclusion.excluded(path.join(root, "secrets"))).toMatchObject({ excluded: true });
    expect(exclusion.excluded(path.join(root, "certs", "site.pem"))).toMatchObject({ excluded: true });
    expect(exclusion.excluded(path.join(root, "src", "a.ts"))).toEqual({ excluded: false });
    // A file that doesn't exist yet is excluded too, so it can't be written.
    expect(exclusion.excluded(path.join(root, "secrets", "new.txt"))).toMatchObject({ excluded: true });
    expect(exclusion.check({ kind: "write", target: "secrets/new.txt", cwd: root })).toMatchObject({ excluded: true, reason: "excluded by .mermaideignore" });
    expect(exclusion.check({ kind: "read", target: "src/a.ts" })).toEqual({ excluded: false });
    expect(exclusion.check({ kind: "shell", target: "cat secrets/key.txt" })).toEqual({ excluded: false });
  });

  it("reads CRLF .mermaideignore and .gitignore files like LF ones", () => {
    const root = tree({ ".mermaideignore": "# secrets\r\n\r\nsecrets/\r\n*.pem\r\n!public.pem\r\n", ".gitignore": "dist/\r\n", "secrets/key.txt": "k", "certs/site.pem": "p", "public.pem": "p", "dist/out.js": "x", "src/a.ts": "a" });
    const exclusion = new Exclusion({ workspace: root });
    expect(exclusion.excluded(path.join(root, "secrets", "key.txt"))).toMatchObject({ excluded: true });
    expect(exclusion.excluded(path.join(root, "certs", "site.pem"))).toMatchObject({ excluded: true });
    expect(exclusion.excluded(path.join(root, "public.pem"))).toEqual({ excluded: false });
    expect(exclusion.excluded(path.join(root, "src", "a.ts"))).toEqual({ excluded: false });
    expect(exclusion.ignored(path.join(root, "dist", "out.js"))).toBe(true);
    expect(parseIgnore("a\r\n!b/\r\n", { caseInsensitive: false }).map((rule) => [rule.pattern, rule.negated, rule.dirOnly, rule.line])).toEqual([["a", false, false, 1], ["b", true, true, 2]]);
  });
  it("a reversed range in one line doesn't drop the file's other rules", () => {
    // `[z-a]` used to become an invalid regex, the file failed to parse, and nothing in it applied.
    const root = tree({ ".mermaideignore": "[z-a]\nsecret.txt\n", "secret.txt": "s", "z": "z", "a": "a" });
    const exclusion = new Exclusion({ workspace: root });
    expect(exclusion.excluded(path.join(root, "secret.txt"))).toMatchObject({ excluded: true, reason: "excluded by .mermaideignore" });
    expect(exclusion.excluded(path.join(root, "z"))).toMatchObject({ excluded: true });
    expect(exclusion.excluded(path.join(root, "a")).excluded).toBe(false);
  });

  it("nested files: a deeper file beats a shallower one, and an excluded folder can't be re-included", () => {
    const root = tree({
      ".mermaideignore": "*.secret\nprivate/\n",
      "docs/.mermaideignore": "!public.secret\n",
      "docs/public.secret": "x",
      "docs/other.secret": "x",
      "private/.mermaideignore": "!*\n",
      "private/readme.md": "x",
      "lib/.mermaideignore": "/local.txt\n",
      "lib/local.txt": "x",
      "lib/sub/local.txt": "x",
    });
    const exclusion = new Exclusion({ workspace: root });
    expect(exclusion.excluded(path.join(root, "docs", "public.secret")).excluded).toBe(false);
    expect(exclusion.excluded(path.join(root, "docs", "other.secret"))).toMatchObject({ excluded: true, reason: "excluded by .mermaideignore" });
    expect(exclusion.excluded(path.join(root, "private", "readme.md"))).toMatchObject({ excluded: true, reason: "excluded by .mermaideignore" });
    expect(exclusion.excluded(path.join(root, "lib", "local.txt"))).toMatchObject({ excluded: true, reason: "excluded by lib/.mermaideignore" });
    expect(exclusion.excluded(path.join(root, "lib", "sub", "local.txt")).excluded).toBe(false);
  });

  it("connector files are their own families: a .mermaideignore negation can't re-include them", () => {
    const root = tree({ ".cursorignore": "vendor/\n", ".mermaideignore": "!vendor/\n", ".aiexclude": "*.key\n", "vendor/a.js": "x", "id.key": "k", ".geminiignore": "notes.md\n", "notes.md": "n" });
    const withConnectors = new Exclusion({ workspace: root, connectorFiles: () => [{ name: ".cursorignore", connector: "cursor" }, { name: ".aiexclude", connector: "gemini" }] });
    expect(withConnectors.excluded(path.join(root, "vendor", "a.js"))).toMatchObject({ excluded: true, reason: "excluded by .cursorignore" });
    expect(withConnectors.excluded(path.join(root, "id.key"))).toMatchObject({ excluded: true, reason: "excluded by .aiexclude" });
    // .geminiignore isn't in force here (its connector is off).
    expect(withConnectors.excluded(path.join(root, "notes.md")).excluded).toBe(false);
    expect(new Exclusion({ workspace: root }).excluded(path.join(root, "vendor", "a.js")).excluded).toBe(false);
  });

  it("the user's ~/.mermaide/.mermaideignore applies from the workspace root, below the workspace's own files", () => {
    const home = tree({ ".mermaide/.mermaideignore": "*.draft\n" });
    const root = tree({ "a.draft": "x", "keep/.mermaideignore": "!b.draft\n", "keep/b.draft": "x" });
    const exclusion = new Exclusion({ workspace: root, home, userFiles: [path.join(home, ".mermaide", ".mermaideignore")] });
    expect(exclusion.excluded(path.join(root, "a.draft"))).toMatchObject({ excluded: true, reason: "excluded by ~/.mermaide/.mermaideignore" });
    expect(exclusion.excluded(path.join(root, "keep", "b.draft")).excluded).toBe(false);
  });

  it(".gitignore scopes search but never denies", () => {
    const root = tree({ ".gitignore": "dist/\n", "dist/out.js": "x", ".mermaideignore": "secret.txt\n", "secret.txt": "s", "src/a.ts": "a" });
    const exclusion = new Exclusion({ workspace: root });
    expect(exclusion.excluded(path.join(root, "dist", "out.js")).excluded).toBe(false);
    expect(exclusion.ignored(path.join(root, "dist", "out.js"))).toBe(true);
    expect(exclusion.ignored(path.join(root, "secret.txt"))).toBe(true);
    expect(exclusion.ignored(path.join(root, "src", "a.ts"))).toBe(false);
  });

  it("follows symlinks, dangling ones too, and picks up edits to the files", () => {
    const root = tree({ ".mermaideignore": "secret.txt\n", "secret.txt": "s" });
    symlinkSync(path.join(root, "secret.txt"), path.join(root, "link.txt"));
    symlinkSync(path.join(root, "gone", "secret.txt"), path.join(root, "dangling.txt"));
    const exclusion = new Exclusion({ workspace: root });
    expect(exclusion.excluded(path.join(root, "link.txt"))).toMatchObject({ excluded: true });
    expect(exclusion.excluded(path.join(root, "dangling.txt"))).toMatchObject({ excluded: true });
    writeFileSync(path.join(root, ".mermaideignore"), "# nothing\n");
    expect(exclusion.excluded(path.join(root, "link.txt")).excluded).toBe(false);
  });

  it("paths outside the workspace aren't this workspace's to exclude", () => {
    const root = tree({ ".mermaideignore": "*\n" });
    expect(new Exclusion({ workspace: root }).excluded(path.join(os.tmpdir(), "elsewhere.txt")).excluded).toBe(false);
  });

  it("walks the workspace for the sandbox, listing an excluded folder once and skipping .git", () => {
    const root = tree({ ".mermaideignore": "secrets/\n*.pem\n", "secrets/a.txt": "x", "secrets/b/c.txt": "x", "deep/er/x.pem": "p", "deep/.cursorignore": "notes.md\n", "deep/notes.md": "n", ".git/HEAD.pem": "ref", "src/a.ts": "a" });
    let now = 0;
    const exclusion = new Exclusion({ workspace: root, connectorFiles: () => [{ name: ".cursorignore" }], now: () => now });
    expect([...exclusion.excludedPaths()].sort()).toEqual([path.join(root, "deep", "er", "x.pem"), path.join(root, "deep", "notes.md"), path.join(root, "secrets")].sort());
    writeFileSync(path.join(root, "src", "b.pem"), "p");
    // Reused until the TTL passes or it's invalidated.
    expect(exclusion.excludedPaths()).not.toContain(path.join(root, "src", "b.pem"));
    now = 5_000;
    expect(exclusion.excludedPaths()).toContain(path.join(root, "src", "b.pem"));
  });

  it("writes one ripgrep ignore file with every rule rewritten from the root", () => {
    const scratch = tree({});
    const root = tree({ ".mermaideignore": "*.pem\n/top.txt\n", "sub dir/.mermaideignore": "!keep.pem\nlocal/\n", "sub dir/x": "x" });
    const exclusion = new Exclusion({ workspace: root, scratchDir: scratch });
    const [file, ...rest] = exclusion.ripgrepIgnoreFiles();
    expect(rest).toEqual([]);
    expect(readFileSync(file ?? "", "utf8")).toBe("*.pem\n/top.txt\n!/sub\\ dir/**/keep.pem\n/sub\\ dir/**/local/\n");
    expect(new Exclusion({ workspace: tree({ "a.txt": "a" }), scratchDir: scratch }).ripgrepIgnoreFiles()).toEqual([]);
  });
});
