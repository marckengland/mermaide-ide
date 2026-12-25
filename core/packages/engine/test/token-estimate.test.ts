import { expect, it } from "vitest";
import { estimateTokens } from "../src/prompt/tokens.ts";

it("counts ASCII, wide code points, astral characters and unpaired surrogates exactly as the code-point estimate", () => {
  const examples = [
    ["", 0], ["abcd", 1], ["abcd\n", 2], ["\x00\x7f", 1],
    ["abc猫", 2], ["αé", 1], ["😀😀", 1], ["𠀀𠀁", 2],
    ["\ud800\ud800\udc00\udfff", 2], ["a\ud800猫😀", 3],
  ] as const;
  for (const [input, expected] of examples) expect(estimateTokens(input)).toBe(expected);
});
