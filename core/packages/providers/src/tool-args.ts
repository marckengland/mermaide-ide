import { jsonrepair } from "jsonrepair";

/**
 * A tool call's arguments, as the model streamed them. Models sometimes emit JSON with a
 * trailing comma, single quotes, or a truncated end; jsonrepair fixes those. What still isn't
 * an object comes back as an error, and the tool call gets that error as its result instead of
 * running with made-up arguments.
 */
export function parseToolArguments(raw: string): { readonly ok: true; readonly value: Record<string, unknown>; readonly repaired: boolean } | { readonly ok: false; readonly message: string } {
  const text = raw.trim() === "" ? "{}" : raw;
  const asObject = (value: unknown) => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
  try {
    const value = asObject(JSON.parse(text));
    if (value) return { ok: true, value, repaired: false };
  } catch {
    // Try to repair it below.
  }
  try {
    const value = asObject(JSON.parse(jsonrepair(text)));
    if (value) return { ok: true, value, repaired: true };
  } catch {
    // Unrepairable.
  }
  return { ok: false, message: `The tool arguments aren't a JSON object: ${text.slice(0, 200)}` };
}
