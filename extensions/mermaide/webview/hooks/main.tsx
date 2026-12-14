import "../shared/styles.css";
import "./hooks.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { connectHost } from "../shared/host.ts";
import { loadL10n } from "../shared/l10n.ts";
import { HooksApp } from "./HooksApp.tsx";
loadL10n();
const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <HooksApp host={connectHost()} />
    </StrictMode>,
  );
}
