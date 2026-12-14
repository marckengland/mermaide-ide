// Incremental Markdown (R1.6, design "Streaming render"): a streaming reply is split into its
// top-level blocks, so each delta re-parses and re-renders only the block still being written.
// A block is closed once nothing later can change it: a blank line ended it (a list waits for
// the next line, which may continue it), its code fence closed, or the reply finished.

export type Block =
  | { readonly kind: "markdown"; readonly text: string; readonly closed: boolean }
  | { readonly kind: "fence"; readonly text: string; readonly closed: boolean; readonly lang: string; readonly code: string };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([^`]*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const BLANK = /^[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const INDENTED = /^(?: {2,}|\t)/;

interface OpenFence {
  readonly marker: string;
  readonly lang: string;
  readonly lines: string[];
}

/**
 * Split Markdown into top-level blocks. `streaming` means more text may follow, so the last
 * line may be partial: a closing fence there doesn't count until its newline arrives (it could
 * still grow into "```js", which opens a fence instead).
 *
 * Link reference definitions in one block don't apply to another. Model replies rarely use them.
 */
export function splitBlocks(text: string, streaming: boolean): Block[] {
  const blocks: Block[] = [];
  const lines = text.split("\n");
  let markdown: string[] = [];
  /** A list followed by a blank line: closed only once the next line shows it doesn't continue. */
  let pendingList = false;
  let fence: OpenFence | undefined;

  const flushMarkdown = (closed: boolean) => {
    // Drop the blank lines between blocks; they carry nothing.
    while (markdown.length > 0 && BLANK.test(markdown.at(-1) ?? "")) markdown.pop();
    if (markdown.length > 0) blocks.push({ kind: "markdown", text: markdown.join("\n"), closed });
    markdown = [];
    pendingList = false;
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const complete = index < lines.length - 1 || !streaming;
    if (fence) {
      const close = FENCE_CLOSE.exec(line);
      if (close && complete && close[1]?.[0] === fence.marker[0] && (close[1]?.length ?? 0) >= fence.marker.length) {
        blocks.push({ kind: "fence", lang: fence.lang, code: fence.lines.slice(1).join("\n"), text: [...fence.lines, line].join("\n"), closed: true });
        fence = undefined;
      } else fence.lines.push(line);
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    // A tilde fence's info string may contain backticks; a backtick fence's may not.
    if (open && (open[1]?.startsWith("~") || !open[2]?.includes("`"))) {
      flushMarkdown(true);
      fence = { marker: open[1] ?? "```", lang: (open[2] ?? "").trim().split(/\s+/)[0] ?? "", lines: [line] };
      continue;
    }
    if (BLANK.test(line)) {
      if (markdown.length === 0) continue;
      if (!complete) {
        markdown.push(line);
        continue;
      }
      if (LIST_ITEM.test(markdown[0] ?? "")) {
        pendingList = true;
        markdown.push(line);
      } else flushMarkdown(true);
      continue;
    }
    if (pendingList) {
      // After a blank line, an indented line or another item continues the list.
      if (INDENTED.test(line) || LIST_ITEM.test(line)) pendingList = false;
      else flushMarkdown(true);
    }
    markdown.push(line);
  }
  if (fence) {
    // Still open: shown as code until its closing fence arrives (or the reply ends without one).
    blocks.push({ kind: "fence", lang: fence.lang, code: fence.lines.slice(1).join("\n"), text: fence.lines.join("\n"), closed: !streaming });
  }
  flushMarkdown(!streaming);
  return blocks;
}
