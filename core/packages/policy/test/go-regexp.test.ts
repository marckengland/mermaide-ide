// The Go (RE2) to JavaScript translation the ported gitleaks rules load through.
import { describe, expect, it } from "vitest";
import { collapsePrefixes, goRegexp, goRegexpSource, GoRegexpError } from "../src/index.ts";

const first = (pattern: string, text: string): string | undefined => goRegexp(pattern).exec(text)?.[0];

describe("goRegexpSource", () => {
  it("turns flag scopes into letter classes, with no JavaScript flags", () => {
    expect(goRegexpSource("(?i)ab")).toBe("[aA][bB]");
    expect(goRegexpSource("x(?i:y)z")).toBe("x(?:[yY])z");
    expect(goRegexpSource("(?i)a(?-i:B)c")).toBe("[aA](?:B)[cC]");
    expect(goRegexpSource("(?s:.)")).toBe("(?:[\\s\\S])");
    expect(goRegexpSource("(?i)[a-f0-9_-]")).toBe("[A-Fa-f0-9_-]");
    expect(goRegexpSource("(?i)[^a-z]")).toBe("[^A-Za-z]");
  });

  it("scopes a bare flag to the rest of its group, across alternatives, as RE2 does", () => {
    expect(first("a(?i)b|c", "C")).toBe("C");
    expect(first("a(?i)b|c", "aB")).toBe("aB");
    expect(first("a(?i)b|c", "AB")).toBeUndefined();
    expect(first("(x(?i)y)z", "xYz")).toBe("xYz");
    expect(first("(x(?i)y)z", "xYZ")).toBeUndefined();
  });

  it("finds the same leftmost match as a case-insensitive RegExp where V8's modifier groups don't", () => {
    // V8 matches `(?i:[_]?(?:(?:api|h)[_]?)?(?:k|n))` in `_API_K` from the second character.
    expect(first("(?i)[_]?(?:(?:api|h)[_]?)?(?:k|n)", "_API_K")).toBe("_API_K");
    expect(first("(?i)[\\w.-]{0,50}?(?:snyk[_.-]?(?:(?:api|oauth)[_.-]?)?(?:key|token))", 'SNYK_API_KEY ?= "x"')).toBe("SNYK_API_KEY");
  });

  it("translates RE2-only syntax", () => {
    expect(goRegexpSource("a\\z")).toBe("a$");
    expect(goRegexpSource("\\Aa")).toBe("^a");
    expect(goRegexpSource("(?P<alg>x)")).toBe("(?<alg>x)");
    expect(goRegexpSource("[[:alnum:]]")).toBe("[a-zA-Z0-9]");
    expect(first("[^]]+", "ab]c")).toBe("ab");
    expect(first("[]a]+", "]a]b")).toBe("]a]");
    expect(first("\\x60(?i)\\x41", "`a")).toBe("`a");
  });

  it("refuses what it can't translate faithfully", () => {
    for (const pattern of ["\\Qa.b\\E", "\\pL", "(?U)a+", "(?m)^a", "(?=a)", "a\\1", "(a", "a)", "[a"]) expect(() => goRegexpSource(pattern), pattern).toThrow(GoRegexpError);
    expect(() => goRegexp("a", "gi")).toThrow(GoRegexpError);
  });

  it("collapses gitleaks' doubled identifier prefix into one with the same matches", () => {
    const doubled = "[\\w.-]{0,50}?(?i:[\\w.-]{0,50}?(?:okta))(?:=)(00\\w{4})";
    expect(collapsePrefixes(goRegexpSource(doubled))).toBe("(?:[\\w.-]{0,100}?(?:[oO][kK][tT][aA]))(?:=)(00\\w{4})");
    const slow = new RegExp(goRegexpSource(doubled), "g");
    const fast = goRegexp(doubled, "g");
    for (const text of ["my_okta=00abcd", `${"x".repeat(70)}okta=00abcd`, `${"y".repeat(120)}OKTA=00zzzz rest okta=00beef`, "no match here"]) {
      expect([...text.matchAll(fast)].map((match) => [match.index, match[0]])).toEqual([...text.matchAll(slow)].map((match) => [match.index, match[0]]));
    }
  });
});
