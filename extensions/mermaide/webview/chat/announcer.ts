// Screen-reader announcements for streaming replies (R41.1, design: "an aria-live='polite'
// region that updates once per completed paragraph, not per token"). The announcer reads each
// reply's blocks and hands back the ones that closed since it last looked, as plain text.
import { splitBlocks, type Block } from "./blocks.ts";

export interface SpeechStrings {
  readonly code: (lang: string) => string;
  readonly diagram: string;
}

/** A block as it should be read: prose without Markdown syntax; code and diagrams by name. */
export function toSpeech(block: Block, strings: SpeechStrings): string {
  if (block.kind === "fence") return block.lang.toLowerCase() === "mermaid" ? strings.diagram : strings.code(block.lang);
  return block.text
    .split("\n")
    .filter((line) => !/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-+*]\s+|\d{1,9}[.)]\s+)/, "")
        .replace(/^\s*\||\|\s*$/g, "")
        .replace(/\s*\|\s*/g, ", ")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__|\*|_|~~|`)/g, "")
        .trim(),
    )
    .filter((line) => line.length > 0)
    .join(" ");
}

export class ParagraphAnnouncer {
  /** Per reply: how many of its blocks have been announced (or were already there when first seen). */
  readonly #spoken = new Map<string, number>();
  readonly #strings: SpeechStrings;

  constructor(strings: SpeechStrings) {
    this.#strings = strings;
  }

  /**
   * The paragraphs of a reply that closed since the last call. A reply seen for the first time
   * counts what's already closed as read, so opening a view doesn't read old history.
   */
  next(id: string, text: string, streaming: boolean): string[] {
    const blocks = splitBlocks(text, streaming);
    let closed = 0;
    while (closed < blocks.length && blocks[closed]?.closed) closed++;
    const spoken = this.#spoken.get(id);
    this.#spoken.set(id, closed);
    if (spoken === undefined || closed <= spoken) return [];
    return blocks
      .slice(spoken, closed)
      .map((block) => toSpeech(block, this.#strings))
      .filter((line) => line.length > 0);
  }

  /** A reply that starts after the view opened: announce all of it as it closes. */
  start(id: string): void {
    if (!this.#spoken.has(id)) this.#spoken.set(id, 0);
  }
}
