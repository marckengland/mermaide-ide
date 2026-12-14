// Code highlighting with Shiki (design: "incremental Markdown with Shiki"). The highlighter and
// each grammar load on first use, as chunks next to the chat bundle. The JavaScript regex engine
// needs no WebAssembly, so the webview's CSP stays strict. Tokens carry the theme's colors,
// and React applies them through the DOM, which the CSP allows (inline style attributes it doesn't).
import type { HighlighterCore, ThemedToken } from "shiki/core";
import type { ThemeKind } from "./mermaid-guard.ts";

/** The Shiki theme for each VS Code theme kind. */
export const SHIKI_THEMES: Readonly<Record<ThemeKind, string>> = {
  light: "light-plus",
  dark: "dark-plus",
  "high-contrast": "github-dark-high-contrast",
  "high-contrast-light": "github-light-high-contrast",
};

let highlighter: Promise<HighlighterCore> | undefined;

const hasKey = <T extends object>(object: T, key: PropertyKey): key is keyof T => Object.hasOwn(object, key);

function load(): Promise<HighlighterCore> {
  highlighter ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([import("shiki/core"), import("shiki/engine/javascript")]);
    return createHighlighterCore({
      themes: [import("shiki/themes/light-plus.mjs"), import("shiki/themes/dark-plus.mjs"), import("shiki/themes/github-dark-high-contrast.mjs"), import("shiki/themes/github-light-high-contrast.mjs")],
      langs: [],
      // Forgiving: the few grammar patterns the JS engine can't run are skipped, not fatal.
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    });
  })();
  return highlighter;
}

/** Tokens by theme, language, and code, so a block the list renders again isn't tokenized again. */
const cache = new Map<string, Promise<ThemedToken[][] | undefined>>();
const CACHE_ENTRIES = 300;

/** Tokens per line, or undefined for a language Shiki doesn't know (shown as plain text). */
export function highlight(code: string, lang: string, theme: ThemeKind): Promise<ThemedToken[][] | undefined> {
  const key = `${theme}\n${lang}\n${code}`;
  const cached = cache.get(key);
  if (cached) {
    // Most recently used last, so the oldest entry is the one dropped.
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const tokens = tokenize(code, lang, theme);
  cache.set(key, tokens);
  // A failure (a grammar chunk that didn't load) isn't kept, so the next render tries again.
  tokens.catch(() => cache.delete(key));
  if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value ?? key);
  return tokens;
}

async function tokenize(code: string, lang: string, theme: ThemeKind): Promise<ThemedToken[][] | undefined> {
  const id = lang.toLowerCase();
  if (!id || id === "text" || id === "plaintext" || id === "txt") return undefined;
  const [core, { bundledLanguages }] = await Promise.all([load(), import("shiki/langs")]);
  if (!hasKey(bundledLanguages, id)) return undefined;
  const grammar = bundledLanguages[id];
  if (!core.getLoadedLanguages().includes(id)) await core.loadLanguage(grammar);
  return core.codeToTokensBase(code, { lang: id, theme: SHIKI_THEMES[theme] });
}

/** Shiki's font style bit flags (FontStyle in @shikijs/types). */
export const FONT_ITALIC = 1;
export const FONT_BOLD = 2;
export const FONT_UNDERLINE = 4;
