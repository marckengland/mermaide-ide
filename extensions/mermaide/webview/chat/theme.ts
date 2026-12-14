// The active VS Code theme's kind, from the class VS Code puts on the webview's <body>
// (vscode-light, vscode-dark, vscode-high-contrast, vscode-high-contrast-light). Code
// highlighting and diagrams follow it, high-contrast themes included (R41.1).
import { useSyncExternalStore } from "react";
import type { ThemeKind } from "./mermaid-guard.ts";

export function themeKindOf(classes: Pick<DOMTokenList, "contains">): ThemeKind {
  if (classes.contains("vscode-high-contrast-light")) return "high-contrast-light";
  if (classes.contains("vscode-high-contrast")) return "high-contrast";
  if (classes.contains("vscode-light")) return "light";
  return "dark";
}

function subscribe(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

export function useThemeKind(): ThemeKind {
  return useSyncExternalStore(
    subscribe,
    () => themeKindOf(document.body.classList),
    () => "dark",
  );
}
