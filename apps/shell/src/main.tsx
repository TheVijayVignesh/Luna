import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { App } from "./App";
import { installDiagnostics } from "./diagnostics";
import "./styles/tailwind.css";

installDiagnostics();

// Earliest possible signal that the renderer is alive.
// If this command reaches Rust, the Tauri IPC works.
void invoke("renderer_alive", { stage: "main-tsx-loaded" })
  .then(() => console.info("[boot] main.tsx invoke OK"))
  .catch((e) => console.error("[boot] main.tsx invoke FAILED:", e));

const rootEl = document.getElementById("root");
if (!rootEl) {
  // Diagnostics will see this in the console log.
  // eslint-disable-next-line no-console
  console.error("FATAL: #root element missing in index.html");
} else {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
  // eslint-disable-next-line no-console
  console.info("React mounted into #root");
  void invoke("renderer_alive", { stage: "react-mounted" })
    .catch((e) => console.error("[boot] react-mounted invoke FAILED:", e));
}
