import { loadL10n } from "../shared/l10n.ts";
import React from "react";
import { createRoot } from "react-dom/client";
import { connectHost } from "../shared/host.ts";
import { StorageApp } from "./StorageApp.tsx";
import "./storage.css";
loadL10n();
const root = document.getElementById("root");
if (root) createRoot(root).render(<StorageApp host={connectHost()} />);
