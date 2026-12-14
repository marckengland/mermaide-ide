import type { ResearchSourceInput } from "@mermaide/protocol";
import { t } from "../shared/l10n.ts";

export function Sources({ sources }: { readonly sources: readonly ResearchSourceInput[] }) {
  if (!sources.length) return null;
  const unique = new Map<string, ResearchSourceInput>();
  for (const source of sources) if (!unique.has(source.url) || source.kind === "page") unique.set(source.url, source);
  return <aside className="research-sources" aria-label={t("Sources")}>
    <p className="research-sources-title">{t("Sources")}</p>
    <ol>{[...unique.values()].map(source => <li key={source.kind + source.url}><a href={source.url} rel="noreferrer noopener">{source.title || source.url}</a><span className="hint"> {new URL(source.url).host}{source.kind === "search" ? t(" · Search result") : ""}</span></li>)}</ol>
  </aside>;
}
