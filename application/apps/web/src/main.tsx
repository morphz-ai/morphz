import "./web-crypto-polyfill.js";
import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { installFocusModality } from "./ui/focus-modality.js";
import "./styles/app.css";
import "./styles/views.css";
import "./styles/markdown.css";
import "./styles/reader.css";
import "./styles/script-studio.css";
import "./styles/terminal.css";
import "./styles/code.css";
import "./styles/exchange.css";
import "./styles/dialogs.css";
import "./styles/shell.css";
const releaseFocusModality = installFocusModality(document);
if (import.meta.hot) import.meta.hot.dispose(releaseFocusModality);
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
