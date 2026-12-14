// The redactor's faster scans (R10.5) find what the plain ones find: `ruleSearch` gives the same
// matches as `matchAll`, and `KeywordScanner` the same keywords as `includes`.
//
// **Validates: Requirements 10.5**
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { gitleaksRules } from "../src/index.ts";
import { KeywordScanner, ruleSearch, splitLazyPrefix, splitLineAnchor } from "../src/rule-search.ts";

/** A match as everything downstream reads it: start, text, groups, and group offsets. */
const shape = (match: RegExpExecArray): unknown => [match.index, [...match], match.indices?.map((at) => (at === undefined ? null : [...at]))];
const plain = (regex: RegExp, text: string): unknown[] => {
  regex.lastIndex = 0;
  return [...text.matchAll(regex)].map(shape);
};
// Built once per pattern, as the redactor does: building parses the pattern, which for the curl
// rules costs far more than a search, and rebuilding it for every input made the properties slow.
const searches = new Map<string, ReturnType<typeof ruleSearch>>();
const fast = (regex: RegExp, text: string): unknown[] => {
  const key = `${regex.flags}/${regex.source}`;
  let search = searches.get(key);
  if (search === undefined) searches.set(key, (search = ruleSearch(regex)));
  return [...search(text)].map(shape);
};

describe("splitLazyPrefix", () => {
  it("splits a lazy leading class, also inside non-capturing groups", () => {
    expect(splitLazyPrefix(String.raw`[\w.-]{0,50}?(?:key|token)=(\w+)`)).toEqual({ core: String.raw`(?:key|token)=(\w+)`, cls: String.raw`\w.-`, max: 50 });
    expect(splitLazyPrefix(String.raw`(?:(?:[\w.-]{0,50}?key)x)(y)`)).toEqual({ core: String.raw`(?:(?:key)x)(y)`, cls: String.raw`\w.-`, max: 50 });
    expect(splitLazyPrefix("[^\\]a]{0,3}?b")).toEqual({ core: "b", cls: "^\\]a", max: 3 });
  });

  it("leaves patterns alone where something else binds to the prefix", () => {
    // Alternation at the top level or in a wrapping group.
    expect(splitLazyPrefix(String.raw`[\w]{0,5}?a|b`)).toBeUndefined();
    expect(splitLazyPrefix(String.raw`(?:[\w]{0,5}?a|b)c`)).toBeUndefined();
    // A quantifier on the prefix or on a wrapping group.
    expect(splitLazyPrefix(String.raw`[\w]{0,5}?*a`)).toBeUndefined();
    expect(splitLazyPrefix(String.raw`(?:[\w]{0,5}?a)+`)).toBeUndefined();
    expect(splitLazyPrefix(String.raw`(?:[\w]{0,5}?a){2}`)).toBeUndefined();
    // Not lazy, not from 0, or inside a capturing group.
    expect(splitLazyPrefix(String.raw`[\w]{0,5}a`)).toBeUndefined();
    expect(splitLazyPrefix(String.raw`[\w]{1,5}?a`)).toBeUndefined();
    expect(splitLazyPrefix(String.raw`([\w]{0,5}?a)`)).toBeUndefined();
    // Alternation deeper down doesn't bind to the prefix.
    expect(splitLazyPrefix(String.raw`[\w]{0,5}?(?:a|b)`)).toEqual({ core: "(?:a|b)", cls: String.raw`\w`, max: 5 });
  });

  it("applies to the gitleaks rules with a lazy identifier prefix", () => {
    const split = gitleaksRules().rules.filter((rule) => splitLazyPrefix(rule.regex.source) !== undefined);
    expect(split.length).toBeGreaterThanOrEqual(90);
  });

  it("isn't used for flags where a class can match more than one code unit or case", () => {
    const regex = /[a-z]{0,3}?b/giu;
    expect(fast(regex, "xAAB aab")).toEqual(plain(regex, "xAAB aab"));
  });
});

describe("ruleSearch", () => {
  it("finds what matchAll finds for small patterns of every shape", () => {
    const pattern = fc.record({
      wrap: fc.integer({ min: 0, max: 2 }),
      cls: fc.constantFrom("a-c", String.raw`\w`, "ab.", "^x", String.raw`\s`, "\\]a"),
      max: fc.integer({ min: 0, max: 4 }),
      rest: fc.constantFrom("b", "c+", "(b|c)d", "(?=c)", String.raw`\bc`, "", "a*b", String.raw`(a)\1`, "(?<n>b)?c", "$", "x|y", "(?<=a)b", String.raw`\n`, "]"),
    });
    const text = fc.string({ unit: fc.constantFrom("a", "b", "c", "d", "x", "y", ".", " ", "\n", "]"), maxLength: 40 });
    fc.assert(
      fc.property(pattern, text, ({ wrap, cls, max, rest }, input) => {
        const inner = `[${cls}]{0,${max}}?${rest.includes("|") ? `(?:${rest})` : rest}`;
        const source = wrap === 0 ? inner : `${"(?:".repeat(wrap)}${inner}${")".repeat(wrap)}(?:z)?`;
        const regex = new RegExp(source, "gd");
        expect(splitLazyPrefix(source)).toBeDefined();
        expect(fast(regex, input)).toEqual(plain(regex, input));
      }),
      { numRuns: 3000 },
    );
  });

  it("finds what matchAll finds for every gitleaks rule", () => {
    const rules = gitleaksRules().rules;
    const keywords = [...new Set(rules.flatMap((rule) => rule.keywords))];
    const fragment = fc.oneof(
      fc.constantFrom(...keywords),
      fc.constantFrom(...keywords).map((keyword) => keyword.toUpperCase()),
      fc.constantFrom(" ", "=", ":", ": ", " = ", '"', "'", "\n", "\t", ".", "-", "_", "=>", ":=", "/", "@"),
      fc.string({ unit: fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"), minLength: 1, maxLength: 70 }),
    );
    fc.assert(
      fc.property(fc.array(fragment, { maxLength: 12 }), (fragments) => {
        const text = fragments.join("");
        for (const rule of rules) expect(fast(rule.regex, text), rule.id).toEqual(plain(rule.regex, text));
      }),
      { numRuns: 300 },
    );
  });
});

describe("splitLineAnchor", () => {
  it("splits an anchor with one end off a group that runs over its line", () => {
    expect(splitLineAnchor(String.raw`\bcurl\b(?:.*?|.*?(?:[\r\n]{1,2}.*?){1,5})[ \t](-H)`)).toEqual({ anchor: String.raw`\bcurl\b` });
    expect(splitLineAnchor(String.raw`<a key="(?:(?:x)?pw)"\s*v="(.{8,})"\s*\/>`)).toEqual({ anchor: String.raw`<a key="(?:(?:x)?pw)"\s*v="` });
    expect(splitLineAnchor("ab(.+)c")).toEqual({ anchor: "ab" });
    // A repetition settled by the next character: `\s` can't match `v`, `[0-9]` can't match `x`.
    expect(splitLineAnchor(String.raw`a\s+v[0-9]{2,4}x(.*)`)).toEqual({ anchor: String.raw`a\s+v[0-9]{2,4}x` });
  });

  it("leaves patterns alone where an anchor could end in more than one place, or the rest could depend on where it starts", () => {
    // The anchor ends with a repetition, or one that the next part could also match.
    expect(splitLineAnchor(String.raw`a\s*(.*)b`)).toBeUndefined();
    expect(splitLineAnchor("a*a(.*)b")).toBeUndefined();
    expect(splitLineAnchor("x(?:ab)?a(.*)b")).toBeUndefined();
    expect(splitLineAnchor("x(?:a|b)(.*)b")).toBeUndefined();
    expect(splitLineAnchor("x(?:ab)*c(.*)b")).toBeUndefined();
    // A capturing group or a lookaround in the anchor, or no anchor.
    expect(splitLineAnchor("(x)(.*)b")).toBeUndefined();
    expect(splitLineAnchor("x(?=y)(.*)b")).toBeUndefined();
    expect(splitLineAnchor("(.*)b")).toBeUndefined();
    expect(splitLineAnchor(String.raw`\b(.*)b`)).toBeUndefined();
    // Alternation at the top level, or a backreference anywhere.
    expect(splitLineAnchor("x(.*)b|c")).toBeUndefined();
    expect(splitLineAnchor(String.raw`x(.*)\1`)).toBeUndefined();
    // The group has an upper bound, a quantifier, or an alternative that doesn't open with `.` repeated.
    expect(splitLineAnchor("x(.{0,5})b")).toBeUndefined();
    expect(splitLineAnchor("x(?:.*)?b")).toBeUndefined();
    expect(splitLineAnchor("x(?:.*|b)c")).toBeUndefined();
    expect(splitLineAnchor("x(?:a.*)c")).toBeUndefined();
  });

  it("applies to the gitleaks rules that run from an anchor over its line, and only those", () => {
    const split = gitleaksRules().rules.filter((rule) => splitLineAnchor(rule.regex.source) !== undefined);
    expect(split.map((rule) => rule.id)).toEqual(["curl-auth-header", "curl-auth-user", "nuget-config-password"]);
  });

  it("finds what matchAll finds for small patterns of that shape", () => {
    const pattern = fc.record({
      anchor: fc.constantFrom("a", String.raw`\ba\b`, "ab", String.raw`a\s*b`, "(?:(?:x)?a)", "a[bx]", String.raw`a\s+"`, "aa", String.raw`\Ba`),
      run: fc.constantFrom("(?:.*?|.*?(?:[\\r\\n]{1,2}.*?){1,3})", "(?:.*|.*(?:[\\r\\n]{1,2}.*){1,3})", "(.{2,})", "(.*?)", "(.+)", "(?:.+?|.*b)"),
      rest: fc.constantFrom("b", String.raw`\s-H`, String.raw`"\s*\/>`, "c(d)", "$", String.raw`(?:\s|$)`, String.raw`(?<=b)c`, "(?:b|c)", "(?<n>b)?c", String.raw`[ \n](x)`, ""),
    });
    const text = fc.string({ unit: fc.constantFrom("a", "b", "c", "d", "x", " ", "\n", "\r", "\u2028", '"', "/>", "-H"), maxLength: 40 });
    fc.assert(
      fc.property(pattern, text, ({ anchor, run, rest }, input) => {
        const source = `${anchor}${run}${rest}`;
        const regex = new RegExp(source, "gd");
        expect(splitLineAnchor(source)).toBeDefined();
        expect(fast(regex, input)).toEqual(plain(regex, input));
      }),
      { numRuns: 3000 },
    );
  });

  it("finds what matchAll finds for the curl and NuGet rules", () => {
    const rules = gitleaksRules().rules.filter((rule) => splitLineAnchor(rule.regex.source) !== undefined);
    const fragment = fc.oneof(
      { weight: 3, arbitrary: fc.constantFrom("curl", "curl ", "xcurl", " -H ", "-H", "--header", " --header=", " -u ", "-u", "--user", " --user=", "<add key=", '<add key="Password"', '<add key="ClearTextPassword"', ' value="', 'value="', '" />', '"/>') },
      { weight: 3, arbitrary: fc.constantFrom('"Authorization: ', "'Authorization: ", "Basic ", "Bearer ", "Token ", '"X-Api-Key: ', "'X-Token:", '"', "'", ":", "$", "{", "}", "@", "=", "<", ">") },
      { weight: 3, arbitrary: fc.constantFrom(" ", "  ", "\t", "\n", "\r\n", "\r", "\n\n", "\u2028") },
      { weight: 2, arbitrary: fc.string({ unit: fc.constantFrom(..."ABCXYZabcxyz0123456789+/.-_"), minLength: 1, maxLength: 14 }) },
    );
    // Near-matches: a command put together from the parts each rule looks for, some of them left out or swapped.
    const token = fc.string({ unit: fc.constantFrom(..."ABCXYZabcxyz0123456789+/=.-_~@"), minLength: 2, maxLength: 14 });
    const secret = fc.string({ unit: fc.constantFrom(..."ABCXYZabcxyz0123456789+/=.-_~@"), minLength: 6, maxLength: 14 });
    const gap = fc.constantFrom(" ", "", "\t", "\n", "\r\n", " x ", " -X POST ", "\n\n\n", "\u2028");
    const credential = fc.oneof(
      fc.tuple(fc.constantFrom('"', "'"), fc.constantFrom("Authorization: Basic ", "Authorization: Bearer ", "authorization: token ", "Authorization: ", "X-Api-Key: ", "Api-Token:", "X-Foo-Token: "), secret, fc.constantFrom('"', "'", "")).map(([quote, name, value, close]) => `${quote}${name}${value}${close === "" ? "" : quote}`),
      fc.tuple(token, fc.constantFrom(":", ""), token).map(([user, colon, pass]) => `${user}${colon}${pass}`),
      fc.tuple(fc.constantFrom('"', "'"), token, token).map(([quote, user, pass]) => `${quote}${user}:${pass}${quote}`),
    );
    const command = fc
      .tuple(fc.constantFrom("curl", "curl", "xcurl"), gap, fc.constantFrom(" -H", " --header", " -u", " --user", "\n-H", " -H"), fc.constantFrom(" ", "=", "", "  "), credential, fc.constantFrom(" ", "", "\n", "x"))
      .map((parts) => parts.join(""));
    const nuget = fc
      .tuple(fc.constantFrom('<add key="Password"', '<add key="ClearTextPassword"', '<add key="Pass"'), fc.constantFrom(" ", "", "\n  "), fc.constantFrom('value="', "value='"), token, fc.constantFrom("", token), fc.constantFrom('" />', '"/>', '"\n/>', '"'))
      .map((parts) => parts.join(""));
    const matched = new Map<string, number>();
    fc.assert(
      fc.property(fc.array(fc.oneof({ weight: 4, arbitrary: fragment }, { weight: 1, arbitrary: command }, { weight: 1, arbitrary: nuget }), { maxLength: 16 }), (fragments) => {
        const text = fragments.join("");
        for (const rule of rules) {
          const expected = plain(rule.regex, text);
          matched.set(rule.id, (matched.get(rule.id) ?? 0) + expected.length);
          expect(fast(rule.regex, text), rule.id).toEqual(expected);
        }
      }),
      { numRuns: 4000 },
    );
    // The inputs reach the rules' matches, not only their failures.
    for (const rule of rules) expect(matched.get(rule.id) ?? 0, rule.id).toBeGreaterThan(50);
  }, 30_000);
});

describe("KeywordScanner", () => {
  it("finds a keyword wherever it is, across other keywords and non-ASCII text", () => {
    const scanner = new KeywordScanner(["key", "api_key", "é", "", "ey"]);
    expect([...scanner.present("my api_key=1")].sort()).toEqual(["", "api_key", "ey", "key"]);
    expect([...scanner.present("café")].sort()).toEqual(["", "é"]);
    expect([...scanner.present("k\u00e9ey")].sort()).toEqual(["", "ey", "é"]);
  });

  it("finds the same keywords as includes", () => {
    const unit = fc.constantFrom("a", "b", "c", "é");
    fc.assert(
      fc.property(fc.array(fc.string({ unit, maxLength: 4 }), { maxLength: 8 }), fc.string({ unit, maxLength: 30 }), (keywords, text) => {
        const scanner = new KeywordScanner(keywords);
        expect([...scanner.present(text)].sort()).toEqual([...new Set(keywords.filter((keyword) => text.includes(keyword)))].sort());
        expect(scanner.any(text)).toBe(keywords.some((keyword) => text.includes(keyword)));
      }),
      { numRuns: 2000 },
    );
  });
});
