import "../shared/styles.css";
import "./spec-map.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SpecIdSchema, SpecMapQuery } from "@mermaide/protocol";
import { connectHost } from "../shared/host.ts";
import { loadL10n } from "../shared/l10n.ts";
import { SpecMapApp, type SpecMapInitial } from "./SpecMapApp.tsx";

loadL10n();
let initial: SpecMapInitial | undefined;
try {
  const value = JSON.parse(document.getElementById("mermaide-initial")?.textContent ?? "null");
  const spec = SpecIdSchema.safeParse(value?.spec);
  const query = SpecMapQuery.safeParse(value?.query ?? {});
  if (spec.success && query.success) initial = { spec: spec.data, query: query.data };
} catch { /* A missing or invalid initial selection falls back to the spec picker. */ }
const root = document.getElementById("root");
if (root) createRoot(root).render(<StrictMode><SpecMapApp host={connectHost()} {...(initial ? { initial } : {})} /></StrictMode>);
