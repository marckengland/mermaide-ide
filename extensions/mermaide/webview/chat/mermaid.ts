// The Mermaid engine for the guard: mermaid loads on the first diagram, as chunks next to the
// chat bundle. Diagrams are drawn with `securityLevel: "strict"` and shown as images (see
// MermaidBlock), so nothing in a diagram can run script or load anything.
import type { MermaidConfig } from "mermaid";
import type { MermaidEngine, ThemeKind } from "./mermaid-guard.ts";

type Mermaid = (typeof import("mermaid"))["default"];

let loaded: Promise<Mermaid> | undefined;
const load = (): Promise<Mermaid> => (loaded ??= import("mermaid").then((module) => module.default));

const cssVar = (name: string, fallback: string): string => getComputedStyle(document.body).getPropertyValue(name).trim() || fallback;

/** Mermaid's theme for a VS Code theme kind. High-contrast themes take their colors from the theme itself. */
export function mermaidTheme(kind: ThemeKind): Pick<MermaidConfig, "theme" | "themeVariables"> {
  switch (kind) {
    case "light":
      return { theme: "default" };
    case "dark":
      return { theme: "dark" };
    case "high-contrast":
    case "high-contrast-light": {
      const dark = kind === "high-contrast";
      const background = cssVar("--vscode-editor-background", dark ? "#000000" : "#ffffff");
      const foreground = cssVar("--vscode-editor-foreground", dark ? "#ffffff" : "#000000");
      const border = cssVar("--vscode-contrastBorder", dark ? "#6fc3df" : "#0f4a85");
      return {
        theme: "base",
        themeVariables: {
          darkMode: dark,
          background,
          primaryColor: background,
          secondaryColor: background,
          tertiaryColor: background,
          primaryTextColor: foreground,
          secondaryTextColor: foreground,
          tertiaryTextColor: foreground,
          primaryBorderColor: border,
          secondaryBorderColor: border,
          tertiaryBorderColor: border,
          lineColor: foreground,
          textColor: foreground,
          mainBkg: background,
          nodeBorder: border,
          clusterBkg: background,
          clusterBorder: border,
          edgeLabelBackground: background,
        },
      };
    }
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

let counter = 0;
/** Mermaid's configuration is global, so drawings run one at a time. */
let queue: Promise<unknown> = Promise.resolve();

export const mermaidEngine: MermaidEngine = {
  async parse(source) {
    const mermaid = await load();
    return (await mermaid.parse(source, { suppressErrors: true })) !== false;
  },
  render(source, theme) {
    const run = queue.then(async () => {
      const mermaid = await load();
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        // SVG text rather than HTML labels, so the drawing works as an image.
        htmlLabels: false,
        fontFamily: cssVar("--vscode-font-family", "sans-serif"),
        ...mermaidTheme(theme),
      });
      const { svg } = await mermaid.render(`mermaide-diagram-${++counter}`, source);
      return svg;
    });
    queue = run.catch(() => undefined);
    return run;
  },
};
