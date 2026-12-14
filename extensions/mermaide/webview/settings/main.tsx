import "../shared/styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { connectHost } from "../shared/host.ts";
import { loadL10n } from "../shared/l10n.ts";
import { SettingsApp } from "./SettingsApp.tsx";

loadL10n();
const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <SettingsApp host={connectHost()} />
    </StrictMode>,
  );
}
