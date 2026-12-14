/** Session titles (R2.11): a quick one from the first prompt, then the `cheap` role's, until the user renames the session. */

export const TITLE_MAX = 60;

/** Collapse whitespace and cut at a word boundary to at most `max` characters, with an ellipsis. */
function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, "")}…`;
}

/** The first line of the prompt that has words, without Markdown heading or list markers. */
export function titleFromPrompt(prompt: string): string {
  const line = prompt
    .split("\n")
    .map((candidate) => candidate.replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s*)/, "").trim())
    .find((candidate) => /[\p{L}\p{N}]/u.test(candidate));
  return shorten(line ?? prompt, TITLE_MAX) || "New session";
}

/** A title a model wrote, cleaned up: one line, no surrounding quotes or trailing period. Null when nothing usable is left. */
export function cleanTitle(raw: string): string | null {
  const line = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .split("\n")
    .map((candidate) => candidate.trim())
    .find(Boolean);
  if (!line) return null;
  const unquoted = line
    .replace(/^(title:\s*)/i, "")
    .replace(/[.\s]+$/, "")
    .replace(/^["'“‘`*]+|["'”’`*]+$/g, "")
    .replace(/[.\s]+$/, "")
    .trim();
  if (!/[\p{L}\p{N}]/u.test(unquoted)) return null;
  return shorten(unquoted, TITLE_MAX);
}

/** The instruction the `cheap` role gets. The prompt goes in the user message, cut to a sensible length. */
export const TITLE_SYSTEM_PROMPT = "Write a short title (3 to 7 words) for a chat that starts with the user's message below. Reply with the title only: no quotes, no period.";
export const TITLE_PROMPT_CHARS = 4000;

/** Title calls use step 0, which no turn step does (turn steps start at 1), so their usage can be told apart. */
export const TITLE_STEP = 0;
