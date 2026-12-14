// The Mermaid guard (R1.6, design "Streaming render"): a Mermaid block is drawn only once its
// code fence has closed and `mermaid.parse()` accepts it. Until then the block's last good
// drawing stays in place, or its source shows as code, so a streaming reply never shows a
// broken diagram.

export type ThemeKind = "light" | "dark" | "high-contrast" | "high-contrast-light";

export interface MermaidEngine {
  /** Whether the source is a valid diagram. */
  parse(source: string): Promise<boolean>;
  /** Draw it as SVG markup. */
  render(source: string, theme: ThemeKind): Promise<string>;
}

export type MermaidView =
  | { readonly kind: "diagram"; readonly svg: string }
  /** `streaming`: the fence is still open. `invalid`: parse rejected it. `failed`: Mermaid didn't load, or drawing threw. */
  | { readonly kind: "source"; readonly reason: "streaming" | "invalid" | "failed" };

type DrawOutcome = { readonly kind: "drawn"; readonly svg: string } | { readonly kind: "invalid" } | { readonly kind: "failed" };

export class MermaidGuard {
  readonly #engine: MermaidEngine;
  /** Per block: its last good drawing. */
  readonly #lastGood = new Map<string, string>();
  /** Per theme and source: the drawing, so a block scrolled back into view isn't drawn again. */
  readonly #drawn = new Map<string, Promise<DrawOutcome>>();

  constructor(engine: MermaidEngine) {
    this.#engine = engine;
  }

  /** What to show right away, before `view` settles. */
  immediate(key: string): MermaidView {
    const svg = this.#lastGood.get(key);
    return svg === undefined ? { kind: "source", reason: "streaming" } : { kind: "diagram", svg };
  }

  /** What block `key` should show for `source`. Never parses or draws a block whose fence is open. */
  async view(options: { readonly key: string; readonly source: string; readonly closed: boolean; readonly theme: ThemeKind }): Promise<MermaidView> {
    const { key, source, closed, theme } = options;
    const kept = (reason: "streaming" | "invalid" | "failed"): MermaidView => {
      const svg = this.#lastGood.get(key);
      return svg === undefined ? { kind: "source", reason } : { kind: "diagram", svg };
    };
    if (!closed) return kept("streaming");
    const id = `${theme}\n${source}`;
    let drawing = this.#drawn.get(id);
    if (!drawing) {
      drawing = this.#draw(source, theme);
      this.#drawn.set(id, drawing);
    }
    const outcome = await drawing;
    // Only a drawing or a parse error is kept; a failure (Mermaid didn't load, drawing threw) is retried next time.
    if (outcome.kind === "failed") this.#drawn.delete(id);
    if (outcome.kind !== "drawn") return kept(outcome.kind);
    this.#lastGood.set(key, outcome.svg);
    return { kind: "diagram", svg: outcome.svg };
  }

  async #draw(source: string, theme: ThemeKind): Promise<DrawOutcome> {
    try {
      if (!(await this.#engine.parse(source))) return { kind: "invalid" };
      return { kind: "drawn", svg: await this.#engine.render(source, theme) };
    } catch {
      return { kind: "failed" };
    }
  }
}

/** A diagram's type, from its first statement ("flowchart", "sequenceDiagram"), for its accessible name. */
export function diagramType(source: string): string {
  let frontMatter = false;
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "---") {
      frontMatter = !frontMatter;
      continue;
    }
    if (frontMatter || trimmed === "" || trimmed.startsWith("%%")) continue;
    return trimmed.split(/[\s;]/)[0] ?? "";
  }
  return "";
}
