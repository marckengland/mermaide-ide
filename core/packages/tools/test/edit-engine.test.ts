import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as engine from "../src/edit-engine.ts";

describe("layered text edits", () => {
  it("uses exact matches first and rejects ambiguous exact matches before later layers", () => {
    expect(engine.applyTextEdit({ original: "a\nb\n", oldText: "b", newText: "c" })).toMatchObject({ ok: true, text: "a\nc\n", layer: "exact" });
    expect(engine.applyTextEdit({ original: "a a", oldText: "a", newText: "b" })).toMatchObject({ ok: false, reason: expect.stringMatching(/ambiguous/i) });
    expect(engine.applyTextEdit({ original: "a a", oldText: "a", newText: "b", replaceAll: true })).toMatchObject({ ok: true, text: "b b" });
  });
  it("preserves indentation and line endings when a relaxed layer matches", () => {
    expect(engine.applyTextEdit({ original: "start\r\n    one();  \r\n    two();\r\nend\r\n", oldText: "one();\ntwo();", newText: "first();\nsecond();" })).toMatchObject({ ok: true, text: "start\r\n    first();\r\n    second();\r\nend\r\n", layer: "line-trimmed" });
  });
  it("normalizes escaped search text without changing literal replacement escapes", () => {
    expect(engine.applyTextEdit({ original: "a\nb\n", oldText: "a\\nb", newText: "literal\\n" })).toMatchObject({ ok: true, text: "literal\\n\n", layer: "escape-normalized" });
  });
  it("accepts only unique fuzzy candidates at or above 0.9", () => {
    expect(engine.applyTextEdit({ original: "const value = 1234567890;\n", oldText: "const value = 1234567891;", newText: "const value = 2;" })).toMatchObject({ ok: true, layer: "fuzzy", text: "const value = 2;\n" });
    expect(engine.applyTextEdit({ original: "const value = 1234567890;\nconst value = 1234567892;", oldText: "const value = 1234567891;", newText: "x" })).toMatchObject({ ok: false });
  });
  it("returns the three nearest candidates on failure and rejects placeholders", () => {
    const result = engine.applyTextEdit({ original: "first line\nsecond line\nthird line\nfourth line\n", oldText: "unrelated search", newText: "replacement" });
    expect(result).toMatchObject({ ok: false, candidates: expect.arrayContaining([expect.objectContaining({ line: expect.any(Number), similarity: expect.any(Number), text: expect.any(String) })]) });
    if (!result.ok) expect(result.candidates).toHaveLength(3);
    expect(engine.applyTextEdit({ original: "old", oldText: "old", newText: "// ... rest of code unchanged ..." })).toMatchObject({ ok: false, reason: expect.stringMatching(/placeholder/i) });
  });
  it("never accepts overlapping or truncated match sets as unique edits", () => {
    expect(engine.applyTextEdit({ original: "aaa", oldText: "aa", newText: "b" })).toMatchObject({ ok: false, reason: expect.stringMatching(/ambiguous/i) });
    expect(engine.applyTextEdit({ original: "a ".repeat(10_002), oldText: "a", newText: "b", replaceAll: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/limit|bound/i) });
    expect(engine.applyTextEdit({ original: "match\n" + "blank\n".repeat(10_001), oldText: " match ", newText: "new" })).toMatchObject({ ok: false, reason: expect.stringMatching(/limit|bound/i) });
  });
  it("reverses exact edits byte for byte and never guesses ambiguous edits", () => {
    fc.assert(fc.property(fc.string({ minLength: 1, maxLength: 80 }), (text) => {
      const result = engine.applyTextEdit({ original: `before\n${text}\nafter`, oldText: text, newText: "unique-replacement" });
      if (result.ok) expect(engine.applyTextEdit({ original: result.text, oldText: "unique-replacement", newText: text })).toMatchObject({ ok: true, text: `before\n${text}\nafter` });
      expect(engine.applyTextEdit({ original: `${text}\n${text}`, oldText: text, newText: "changed" })).toMatchObject({ ok: false });
    }), { numRuns: 100 });
  });
});

describe("pure Codex patches", () => {
  it("handles add, update, move, delete and validates every hunk before returning changes", () => {
    expect(engine.applyCodexPatch({ files: { "a.ts": "old\n", "delete.ts": "gone\n" }, patch: "*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@\n-old\n+new\n*** Delete File: delete.ts\n*** Add File: c.ts\n+created\n*** End Patch" })).toMatchObject({ ok: true, files: { "a.ts": null, "b.ts": "new\n", "delete.ts": null, "c.ts": "created\n" } });
    expect(engine.applyCodexPatch({ files: { a: "old\n", b: "second\n" }, patch: "*** Begin Patch\n*** Update File: a\n@@\n-old\n+new\n*** Update File: b\n@@\n-missing\n+bad\n*** End Patch" })).toMatchObject({ ok: false });
  });
  it("refuses malformed paths and preserves Codex overwrite semantics", () => {
    expect(() => engine.parseCodexPatch("*** Begin Patch\n*** Add File: ../outside\n+x\n*** End Patch")).toThrow();
    expect(() => engine.parseCodexPatch("*** Begin Patch\n*** Add File: a\nbad\n*** End Patch")).toThrow();
    expect(engine.applyCodexPatch({ files: { a: "x", b: "y" }, patch: "*** Begin Patch\n*** Update File: a\n*** Move to: b\n@@\n-x\n+z\n*** End Patch" })).toMatchObject({ ok: true, files: { a: null, b: "z\n" } });
    expect(engine.applyCodexPatch({ files: { a: "x" }, patch: "*** Begin Patch\n*** Add File: a\n+z\n*** End Patch" })).toMatchObject({ ok: true, files: { a: "z\n" } });
  });
});
