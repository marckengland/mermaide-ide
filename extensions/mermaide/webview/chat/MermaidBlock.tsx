// A Mermaid block behind the guard. The drawing is shown as an SVG image: an image can't run
// script, reach the network, or be restyled by the page, and its inline styles work under the
// webview's CSP. The source stays one keypress away for screen readers and copying.
import { useEffect, useState } from "react";
import { t } from "../shared/l10n.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { mermaidEngine } from "./mermaid.ts";
import { diagramType, MermaidGuard, type MermaidView } from "./mermaid-guard.ts";
import { useThemeKind } from "./theme.ts";

const guard = new MermaidGuard(mermaidEngine);

/** The width Mermaid gave the drawing (`max-width: Npx` on its root), so the image isn't stretched. */
export function svgWidth(svg: string): number | undefined {
  const match = /max-width:\s*([\d.]+)px/.exec(svg);
  const width = match ? Number(match[1]) : NaN;
  return Number.isFinite(width) && width > 0 ? Math.ceil(width) : undefined;
}

export const svgDataUri = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

export function MermaidBlock({ blockKey, source, closed }: { readonly blockKey: string; readonly source: string; readonly closed: boolean }) {
  const theme = useThemeKind();
  const [view, setView] = useState<MermaidView>(() => guard.immediate(blockKey));
  useEffect(() => {
    let live = true;
    void guard.view({ key: blockKey, source, closed, theme }).then((next) => {
      if (live) setView(next);
    });
    return () => {
      live = false;
    };
  }, [blockKey, source, closed, theme]);
  if (view.kind === "source") {
    const note = view.reason === "invalid" ? t("This diagram has a Mermaid syntax error, so it's shown as source.") : view.reason === "failed" ? t("This diagram couldn't be drawn, so it's shown as source.") : undefined;
    return <CodeBlock lang="mermaid" code={source} closed={closed} {...(note ? { note } : {})} />;
  }
  const type = diagramType(source);
  const width = svgWidth(view.svg);
  return (
    <figure className="mermaid">
      <img src={svgDataUri(view.svg)} alt={type ? t("Mermaid diagram: {0}", type) : t("Mermaid diagram")} {...(width ? { width } : {})} />
      <details>
        <summary>{t("Diagram source")}</summary>
        <CodeBlock lang="mermaid" code={source} closed />
      </details>
    </figure>
  );
}
