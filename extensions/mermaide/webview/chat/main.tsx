import "../shared/styles.css";
import "./chat.css";
import "../decisions/decisions.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { connectHost } from "../shared/host.ts";
import { loadL10n } from "../shared/l10n.ts";
import { ArtifactContent } from "@mermaide/protocol";
import { ArtifactPreview } from "./Artifacts.tsx";
import { ChatApp } from "./ChatApp.tsx";

loadL10n();
const root = document.getElementById("root");
if (root) {
  const surface = root.dataset.surface === "editor" ? "editor" : "sidebar";
  document.body.classList.add("chat-page", surface);
  const artifact = root.dataset.surface === "artifact" ? ArtifactContent.safeParse(JSON.parse(document.getElementById("mermaide-initial")?.textContent ?? "null")) : undefined;
  createRoot(root).render(
    <StrictMode>
      {artifact?.success ? <ArtifactPreview value={artifact.data} /> : <ChatApp host={connectHost()} surface={surface} />}
    </StrictMode>,
  );
}
