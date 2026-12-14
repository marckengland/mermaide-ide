/**
 * Splits `<think>…</think>` reasoning out of streamed text, for models that inline their
 * reasoning in the answer (several open models behind OpenAI-compatible servers). It works on
 * deltas, so a tag split across chunks is still found, and text that only looks like the start
 * of a tag is held back until it's clear.
 */
export class ThinkFilter {
  #buffer = "";
  #inThink = false;
  readonly #open: string;
  readonly #close: string;

  constructor(tags: { readonly open?: string; readonly close?: string } = {}) {
    this.#open = tags.open ?? "<think>";
    this.#close = tags.close ?? "</think>";
  }

  /** Feed one delta; returns the answer text and the reasoning text it completes. */
  push(delta: string): { readonly text: string; readonly reasoning: string } {
    this.#buffer += delta;
    let text = "";
    let reasoning = "";
    for (;;) {
      const tag = this.#inThink ? this.#close : this.#open;
      const at = this.#buffer.indexOf(tag);
      if (at >= 0) {
        if (this.#inThink) reasoning += this.#buffer.slice(0, at);
        else text += this.#buffer.slice(0, at);
        this.#buffer = this.#buffer.slice(at + tag.length);
        this.#inThink = !this.#inThink;
        continue;
      }
      // Keep a possible partial tag at the end for the next delta.
      const keep = partialSuffix(this.#buffer, tag);
      const ready = this.#buffer.slice(0, this.#buffer.length - keep);
      if (this.#inThink) reasoning += ready;
      else text += ready;
      this.#buffer = this.#buffer.slice(this.#buffer.length - keep);
      return { text, reasoning };
    }
  }

  /** The stream ended: whatever is held back is flushed as what it was. */
  end(): { readonly text: string; readonly reasoning: string } {
    const rest = this.#buffer;
    this.#buffer = "";
    return this.#inThink ? { text: "", reasoning: rest } : { text: rest, reasoning: "" };
  }
}

/** Length of the longest suffix of `text` that is a proper prefix of `tag`. */
function partialSuffix(text: string, tag: string): number {
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length--) {
    if (tag.startsWith(text.slice(text.length - length))) return length;
  }
  return 0;
}
