/** JSONC's comments and trailing commas, removed without inspecting text inside strings. */
export function parseConnectorJson(text: string): unknown {
  let clean = ""; let quoted = false; let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quoted) { clean += char; if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false; continue; }
    if (char === '"') { quoted = true; clean += char; continue; }
    if (char === "/" && text[index + 1] === "/") { while (index + 1 < text.length && text[index + 1] !== "\n") index++; clean += " "; continue; }
    if (char === "/" && text[index + 1] === "*") { const end = text.indexOf("*/", index + 2); if (end < 0) throw new Error("Unclosed JSONC comment."); clean += " "; index = end + 1; continue; }
    clean += char;
  }
  let json = ""; quoted = false; escaped = false;
  for (let index = 0; index < clean.length; index++) {
    const char = clean[index]!;
    if (quoted) { json += char; if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false; continue; }
    if (char === '"') quoted = true;
    if (char === ",") { let next = index + 1; while (next < clean.length && clean[next]!.trim() === "") next++; if (clean[next] === "}" || clean[next] === "]") continue; }
    json += char;
  }
  return JSON.parse(json.replace(/^\uFEFF/, ""));
}
