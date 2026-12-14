// Session search (R2.11): titles and message text, through the Core's search index. Results
// show the matched words marked; picking one shows that session in every chat view.
import type { SessionId, SessionSearchHit } from "@mermaide/protocol";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { t } from "../shared/l10n.ts";

/** `snippet` with each [start, length] range wrapped in <mark>. */
export function highlight(snippet: string, ranges: readonly (readonly [number, number])[]): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const [start, length] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (start < at) continue;
    if (start > at) out.push(snippet.slice(at, start));
    out.push(<mark key={start}>{snippet.slice(start, start + length)}</mark>);
    at = start + length;
  }
  if (at < snippet.length) out.push(snippet.slice(at));
  return out;
}

export interface SessionSearchProps {
  readonly onSearch: (query: string) => Promise<readonly SessionSearchHit[] | string>;
  readonly onOpen: (session: SessionId) => void;
  readonly onClose: () => void;
}

const DEBOUNCE_MS = 200;

export function SessionSearch(props: SessionSearchProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<readonly SessionSearchHit[]>();
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const latest = useRef(0);
  const { onSearch } = props;

  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResults(undefined);
      setError(undefined);
      return;
    }
    const mine = ++latest.current;
    const timer = setTimeout(() => {
      void onSearch(trimmed).then((found) => {
        if (mine !== latest.current) return;
        if (typeof found === "string") {
          setError(found);
          setResults(undefined);
        } else {
          setError(undefined);
          setResults(found);
        }
      });
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, onSearch]);

  return (
    <section className="session-search" aria-label={t("Search sessions")}>
      <div className="session-search-bar">
        <label htmlFor={`${id}-q`} className="visually-hidden">
          {t("Search sessions")}
        </label>
        <input
          id={`${id}-q`}
          ref={input}
          type="search"
          className="text-input"
          placeholder={t("Search titles and messages")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              props.onClose();
            }
          }}
        />
        <button type="button" className="tool-button" onClick={props.onClose}>
          {t("Close")}
        </button>
      </div>
      <p className="visually-hidden" role="status">
        {results === undefined ? "" : results.length === 1 ? t("1 session found") : t("{0} sessions found", results.length)}
      </p>
      {error ? <p className="notice">{error}</p> : null}
      {results && results.length === 0 ? <p className="hint">{t("No sessions match.")}</p> : null}
      {results && results.length > 0 ? (
        <ul className="search-results">
          {results.map((hit) => (
            <li key={hit.session.id}>
              <button type="button" className="search-result" onClick={() => props.onOpen(hit.session.id)}>
                <span className="search-title">
                  {hit.session.pinned ? t("{0} (pinned)", hit.session.title) : hit.session.title}
                </span>
                {hit.match.in === "message" ? <span className="search-snippet">{highlight(hit.match.snippet, hit.match.ranges)}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
