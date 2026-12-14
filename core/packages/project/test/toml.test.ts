// The detectors' TOML reader (task 5.4): the TOML the manifests use, and a refusal (with its line)
// for anything it doesn't understand.
import { describe, expect, it } from "vitest";
import { parseToml, tomlGet, TomlError } from "../src/index.ts";

describe("parseToml", () => {
  it("reads tables, arrays of tables, dotted and quoted keys, strings, numbers, arrays, and inline tables", () => {
    const table = parseToml(
      [
        "# comment",
        'title = "a \\"b\\" \\u00e9"',
        "literal = 'C:\\path'",
        'multi = """',
        'one\\',
        '  two"""',
        "hex = 0xff",
        "big = 1_000",
        "pi = 3.14",
        "on = true",
        "[tool.poetry.dependencies]",
        'python = "^3.12"',
        '"quoted.key" = { version = "1", optional = true }',
        "[[bin]]",
        'name = "a"',
        "[[bin]]",
        'name = "b"',
        "[workspace]",
        "members = [",
        '  "crates/*", # trailing comment',
        "]",
        'site.url = "https://example.com"',
        "when = 1979-05-27T07:32:00Z",
      ].join("\n"),
    );
    expect(tomlGet(table, "title")).toBe('a "b" é');
    expect(tomlGet(table, "literal")).toBe("C:\\path");
    expect(tomlGet(table, "multi")).toBe("onetwo");
    expect([tomlGet(table, "hex"), tomlGet(table, "big"), tomlGet(table, "pi"), tomlGet(table, "on")]).toEqual([255, 1000, 3.14, true]);
    expect(tomlGet(table, "tool", "poetry", "dependencies", "python")).toBe("^3.12");
    expect(tomlGet(table, "tool", "poetry", "dependencies", "quoted.key", "optional")).toBe(true);
    expect(tomlGet(table, "bin")).toEqual([{ name: "a" }, { name: "b" }]);
    expect(tomlGet(table, "workspace", "members")).toEqual(["crates/*"]);
    expect(tomlGet(table, "workspace", "site", "url")).toBe("https://example.com");
    expect(tomlGet(table, "workspace", "when")).toBe("1979-05-27T07:32:00Z");
  });

  it("keeps __proto__ a plain key", () => {
    const table = parseToml('__proto__ = "x"\n[constructor]\nprototype = 1\n');
    expect(tomlGet(table, "__proto__")).toBe("x");
    expect(({} as Record<string, unknown>).prototype).toBeUndefined();
  });

  it("refuses duplicates and what it doesn't understand, with the line", () => {
    expect(() => parseToml("a = 1\na = 2\n")).toThrow(TomlError);
    expect(() => parseToml("[a]\n[a]\n")).toThrow(/line 2/);
    expect(() => parseToml("a = \n")).toThrow(TomlError);
    expect(() => parseToml('a = "unterminated\n')).toThrow(TomlError);
  });
});
