import "../shared/styles.css";
import "./skills.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { parseSkillsInitial } from "./model.ts";
import { connectHost } from "../shared/host.ts";
import { loadL10n } from "../shared/l10n.ts";
import { SkillsApp, type SkillsInitial } from "./SkillsApp.tsx";
loadL10n();
let initial: SkillsInitial | undefined;
try {
  initial = parseSkillsInitial(JSON.parse(document.getElementById("mermaide-initial")?.textContent ?? "null"));
} catch { /* A malformed initial selection opens the ordinary inventory. */ }
const root = document.getElementById("root");
if (root) createRoot(root).render(<StrictMode><SkillsApp host={connectHost()} {...(initial ? { initial } : {})} /></StrictMode>);
