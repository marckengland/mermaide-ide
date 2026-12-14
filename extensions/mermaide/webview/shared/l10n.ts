// UI strings go through @vscode/l10n from the start (design: webview foundation). The host puts
// VS Code's translation bundle for the extension (vscode.l10n.bundle) into the page as JSON; with
// no bundle (English), the strings are used as written.
import * as l10n from "@vscode/l10n";

/** Load the bundle the host embedded in `<script type="application/json" id="mermaide-l10n">`. */
export function loadL10n(doc: Pick<Document, "getElementById"> = document): void {
  const text = doc.getElementById("mermaide-l10n")?.textContent;
  if (!text) return;
  try {
    const contents: unknown = JSON.parse(text);
    if (typeof contents === "object" && contents !== null && !Array.isArray(contents)) {
      const strings: Record<string, string> = {};
      for (const [key, value] of Object.entries(contents)) if (typeof value === "string") strings[key] = value;
      l10n.config({ contents: strings });
    }
  } catch {
    // A broken bundle falls back to English rather than breaking the view.
  }
}

export const t = l10n.t;
