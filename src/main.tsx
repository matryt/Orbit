import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import "./i18n";
import {
  applyThemeToDocument,
  getSystemPrefersDark,
  loadThemePreference,
  resolveTheme,
} from "./lib/theme";

applyThemeToDocument(resolveTheme(loadThemePreference(), getSystemPrefersDark()));

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
