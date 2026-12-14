// The virtualized message list (R41.5). It follows the WAI-ARIA feed pattern, which is made
// for lists that render only part of their items: each message is an <article> with its
// position in the whole list (aria-posinset of aria-setsize), and the keyboard moves between
// messages (Page Down / Page Up, and the arrow keys, Home, and End on a message), bringing the
// target into view first. One message is the list's tab stop (roving tabindex), and it's
// always rendered, so Tab never lands on nothing. While the user is at the bottom, the list
// stays at the bottom as the reply streams.
import type { ChatMessage } from "@mermaide/protocol";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { computeOffsets, visibleRange } from "./virtual.ts";

/** Height used for a message until it's been measured. */
export const ESTIMATED_HEIGHT = 96;
/** Pixels rendered above and below the viewport. */
export const OVERSCAN_PX = 800;
/** Within this many pixels of the bottom counts as "at the bottom". */
const BOTTOM_SLACK = 24;

export interface MessageListProps {
  readonly messages: readonly ChatMessage[];
  readonly label: string;
  readonly busy: boolean;
  readonly renderMessage: (message: ChatMessage, labelId: string) => ReactNode;
}

export function MessageList({ messages, label, busy, renderMessage }: MessageListProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const [measured, setMeasured] = useState(0);
  const [viewport, setViewport] = useState({ top: 0, height: 800 });
  const atBottom = useRef(true);
  const [active, setActive] = useState<string>();
  const focusNext = useRef<string>(undefined);
  const count = messages.length;

  const offsets = useMemo(
    () => computeOffsets(count, (index) => heights.current.get(messages[index]?.id ?? "") ?? ESTIMATED_HEIGHT),
    // `measured` changes when a height does.
    [messages, count, measured],
  );
  const total = offsets[count] ?? 0;
  const range = visibleRange({ offsets, scrollTop: viewport.top, viewport: viewport.height, overscan: OVERSCAN_PX });
  // The tab stop: the message last focused, else the newest.
  const activeIndex = useMemo(() => {
    const found = active === undefined ? -1 : messages.findIndex((message) => message.id === active);
    return found >= 0 ? found : count - 1;
  }, [active, messages, count]);
  const rendered = useMemo(() => {
    const indexes: number[] = [];
    for (let index = range.start; index < range.end; index++) indexes.push(index);
    if (activeIndex >= 0 && (activeIndex < range.start || activeIndex >= range.end)) indexes.push(activeIndex);
    return indexes;
  }, [range.start, range.end, activeIndex]);

  // Measure rendered messages. A message above the viewport that changes height moves the
  // scroll position with it, so what the user is reading doesn't jump. The observer is made on
  // first use, from the ref of the first message rendered, and each message is unobserved when
  // it leaves the DOM (a detached element reports 0 px, which isn't its height).
  const observer = useRef<ResizeObserver>(undefined);
  const measure = useCallback((entries: readonly ResizeObserverEntry[]) => {
    let changed = false;
    for (const entry of entries) {
      if (!(entry.target instanceof HTMLElement) || !entry.target.isConnected) continue;
      const key = entry.target.dataset.key;
      const height = entry.borderBoxSize[0]?.blockSize ?? entry.target.offsetHeight;
      if (!key || height <= 0) continue;
      const before = heights.current.get(key) ?? ESTIMATED_HEIGHT;
      if (Math.abs(height - before) < 0.5) continue;
      heights.current.set(key, height);
      changed = true;
      const element = scroller.current;
      if (element && !atBottom.current && entry.target.offsetTop + before <= element.scrollTop) element.scrollTop += height - before;
    }
    if (changed) setMeasured((value) => value + 1);
  }, []);
  useEffect(
    () => () => {
      observer.current?.disconnect();
      observer.current = undefined;
    },
    [],
  );
  const observe = useCallback(
    (element: HTMLElement | null) => {
      if (!element) return;
      observer.current ??= new ResizeObserver(measure);
      const resize = observer.current;
      resize.observe(element);
      return () => resize.unobserve(element);
    },
    [measure],
  );

  // The viewport's size.
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const resize = new ResizeObserver(() => setViewport({ top: element.scrollTop, height: element.clientHeight }));
    resize.observe(element);
    return () => resize.disconnect();
  }, []);

  // Stay at the bottom while the user is there.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && atBottom.current) element.scrollTop = element.scrollHeight;
  }, [total]);

  // Focus a message the keyboard moved to, once it's rendered.
  useLayoutEffect(() => {
    const key = focusNext.current;
    if (!key) return;
    const element = scroller.current?.querySelector<HTMLElement>(`article[data-key="${CSS.escape(key)}"]`);
    if (element) {
      focusNext.current = undefined;
      element.focus({ preventScroll: true });
    }
  });

  const frame = useRef(0);
  const onScroll = () => {
    const element = scroller.current;
    if (!element) return;
    atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_SLACK;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => setViewport({ top: element.scrollTop, height: element.clientHeight }));
  };

  const moveTo = (index: number) => {
    const at = Math.max(0, Math.min(count - 1, index));
    const target = messages[at];
    const element = scroller.current;
    if (!target || !element) return;
    const top = offsets[at] ?? 0;
    const bottom = offsets[at + 1] ?? top;
    // Bring it into view: its top at the top when it's above, or when it's taller than the viewport.
    if (top < element.scrollTop || bottom - top > element.clientHeight) element.scrollTop = top;
    else if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight;
    atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_SLACK;
    setViewport({ top: element.scrollTop, height: element.clientHeight });
    setActive(target.id);
    focusNext.current = target.id;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLElement)) return;
    const article = event.target.closest("article");
    if (!article || !(article instanceof HTMLElement)) return;
    const index = messages.findIndex((message) => message.id === article.dataset.key);
    if (index < 0) return;
    // Page keys work anywhere in a message; the others only on the message itself, so they
    // still scroll code and move the caret inside it.
    const onArticle = event.target === article;
    let next: number | undefined;
    if (event.key === "PageDown" || (onArticle && event.key === "ArrowDown")) next = index + 1;
    else if (event.key === "PageUp" || (onArticle && event.key === "ArrowUp")) next = index - 1;
    else if (onArticle && event.key === "Home") next = 0;
    else if (onArticle && event.key === "End") next = count - 1;
    if (next === undefined) return;
    event.preventDefault();
    moveTo(next);
  };

  return (
    <div className="message-scroller" ref={scroller} onScroll={onScroll}>
      <div role="feed" aria-label={label} aria-busy={busy} className="message-feed" style={{ height: total }} onKeyDown={onKeyDown}>
        {rendered.map((index) => {
          const message = messages[index];
          if (!message) return null;
          const labelId = `message-${message.id}`;
          return (
            <article
              key={message.id}
              ref={observe}
              data-key={message.id}
              className={`message ${message.role}`}
              style={{ top: offsets[index] ?? 0 }}
              tabIndex={index === activeIndex ? 0 : -1}
              aria-posinset={index + 1}
              aria-setsize={count}
              aria-labelledby={labelId}
              onFocus={(event) => {
                if (event.target === event.currentTarget) setActive(message.id);
              }}
            >
              {renderMessage(message, labelId)}
            </article>
          );
        })}
      </div>
    </div>
  );
}
