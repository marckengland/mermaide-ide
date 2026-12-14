// A light token estimate for the token meter (R17.6, design: "Token meter"). No provider count
// endpoint or tokenizer is used yet (R46: no new dependencies), so every count is labeled
// "approx.". The rule of thumb matches BPE tokenizers well enough for a meter: about 4 characters
// of ASCII text per token, one token per CJK character, and about 2 characters per token for
// other scripts (Cyrillic, Greek, accented Latin, emoji).

const isWide = (code: number): boolean =>
  (code >= 0x3000 && code <= 0x9fff) || // CJK punctuation, kana, CJK unified ideographs
  (code >= 0xac00 && code <= 0xd7af) || // Hangul syllables
  (code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
  (code >= 0x20000 && code <= 0x3ffff); // CJK extensions

/** Estimated tokens in a text. Deterministic, so the same text always counts the same. */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let wide = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) ascii++;
    else if (isWide(code)) wide++;
    else other++;
  }
  return Math.ceil(ascii / 4 + wide + other / 2);
}
