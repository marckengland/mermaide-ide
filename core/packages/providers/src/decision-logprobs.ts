import type { ModelTokenLogprob } from "@mermaide/engine";
import { z } from "zod";

const alternative = z.object({ token: z.string().max(256), logprob: z.number().finite().max(0) });
const token = alternative.extend({ top_logprobs: z.array(alternative).max(20) });
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Retain only bounded numeric token evidence, never arbitrary provider metadata. */
export class DecisionLogprobs {
  #tokens: ModelTokenLogprob[] = [];
  #invalid = false;
  #add(raw: unknown): void {
    if (!Array.isArray(raw) || raw.length + this.#tokens.length > 4096) { this.#invalid = true; return; }
    for (const value of raw) {
      const parsed = token.safeParse(value);
      if (!parsed.success) { this.#invalid = true; return; }
      this.#tokens.push({ token: parsed.data.token, logprob: parsed.data.logprob, alternatives: parsed.data.top_logprobs });
    }
  }
  chunk(raw: unknown): void {
    const value = object(raw);
    if (value.type === "response.output_text.delta") { if (value.logprobs !== undefined) this.#add(value.logprobs); return; }
    const choices = value.choices;
    if (!Array.isArray(choices)) return;
    const content = object(object(choices[0]).logprobs).content;
    if (content !== undefined) this.#add(content);
  }
  finish(metadata: unknown, text: string): readonly ModelTokenLogprob[] | undefined {
    if (!this.#tokens.length && !this.#invalid) {
      for (const name of ["openai", "azure", "deepseek"]) {
        const raw = object(object(metadata)[name]).logprobs;
        const rows = Array.isArray(raw) ? raw.flat() : object(raw).content;
        if (rows !== undefined) { this.#add(rows); break; }
      }
    }
    return !this.#invalid && this.#tokens.length > 0 && this.#tokens.map(item => item.token).join("") === text ? this.#tokens : undefined;
  }
}
