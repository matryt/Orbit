import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { RootCrashScreen } from "./components/errors/CrashScreens";
import { ErrorBoundary } from "./components/errors/ErrorBoundary";
import { installGlobalErrorHandlers, setReportVersion } from "./lib/errorReport";
import {
  applyThemeToDocument,
  getSystemPrefersDark,
  loadThemePreference,
  resolveTheme,
} from "./lib/theme";
import { APP_VERSION } from "./version";

installGlobalErrorHandlers();
setReportVersion(APP_VERSION);

applyThemeToDocument(resolveTheme(loadThemePreference(), getSystemPrefersDark()));

// Loaded under the root boundary, so an error while evaluating a module shows the crash screen
// instead of a blank window.
let loadFailed = false;
const App = React.lazy(async () => {
  try {
    await import("./i18n");
    return await import("./App");
  } catch (err) {
    loadFailed = true;
    throw err;
  }
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary area="app" fallback={(crash) => <RootCrashScreen crash={crash} canRetry={!loadFailed} />}>
      <React.Suspense fallback={null}>
        <App />
      </React.Suspense>
    </ErrorBoundary>
  </React.StrictMode>,
);
