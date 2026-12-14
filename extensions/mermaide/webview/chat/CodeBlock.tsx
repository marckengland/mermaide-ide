// A code block: plain text while it streams, highlighted with Shiki once its fence closes.
import { useEffect, useState, type CSSProperties } from "react";
import type { ThemedToken } from "shiki/core";
import { t } from "../shared/l10n.ts";
import { FONT_BOLD, FONT_ITALIC, FONT_UNDERLINE, highlight } from "./highlight.ts";
import { useThemeKind } from "./theme.ts";

function tokenStyle(token: ThemedToken): CSSProperties {
  const style: CSSProperties = {};
  if (token.color) style.color = token.color;
  if (token.bgColor) style.backgroundColor = token.bgColor;
  if (token.fontStyle !== undefined && token.fontStyle > 0) {
    if (token.fontStyle & FONT_ITALIC) style.fontStyle = "italic";
    if (token.fontStyle & FONT_BOLD) style.fontWeight = "bold";
    if (token.fontStyle & FONT_UNDERLINE) style.textDecoration = "underline";
  }
  return style;
}

/** A code block: plain while it streams, highlighted once its fence closes. */
export function CodeBlock({ lang, code, closed, note }: { readonly lang: string; readonly code: string; readonly closed: boolean; readonly note?: string }) {
  const theme = useThemeKind();
  const [tokens, setTokens] = useState<{ readonly code: string; readonly lines: ThemedToken[][] }>();
  useEffect(() => {
    if (!closed) return;
    let live = true;
    highlight(code, lang, theme).then(
      (lines) => live && setTokens(lines ? { code, lines } : undefined),
      () => live && setTokens(undefined),
    );
    return () => {
      live = false;
    };
  }, [code, lang, closed, theme]);
  const lines = tokens?.code === code ? tokens.lines : undefined;
  const label = lang ? t("Code, {0}", lang) : t("Code");
  return (
    <div className="code-block">
      <div className="code-header">
        <span className="code-lang">{lang || t("text")}</span>
        {note ? <span className="code-note">{note}</span> : null}
      </div>
      {/* Focusable, so a code block that scrolls sideways can be scrolled from the keyboard. */}
      <pre tabIndex={0} aria-label={label}>
        <code>
          {lines
            ? lines.map((line, index) => (
                <span className="line" key={index}>
                  {line.map((token, at) => (
                    <span key={at} style={tokenStyle(token)}>
                      {token.content}
                    </span>
                  ))}
                  {index < lines.length - 1 ? "\n" : null}
                </span>
              ))
            : code}
        </code>
      </pre>
    </div>
  );
}
