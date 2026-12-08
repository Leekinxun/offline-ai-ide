import "./legacy-polyfills";
import React from "react";
import ReactDOM from "react-dom/client";
import { initializeUiPreferences } from "./desktop/preferences";

interface ErrorBoundaryState {
  error: Error | null;
}

class RootErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("[CrownForge] Unhandled UI render error:", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            minHeight: "100vh",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "12px",
            padding: "24px",
            fontFamily: "system-ui, -apple-system, sans-serif",
            background: "#10161f",
            color: "#e6edf3",
            textAlign: "center",
          }}
        >
          <h2 style={{ margin: 0, fontSize: "18px" }}>界面渲染遇到异常 / Interface Error</h2>
          <p style={{ margin: 0, maxWidth: "540px", fontSize: "13px", color: "#9fb0c3", wordBreak: "break-word" }}>
            {this.state.error.message || "Unexpected rendering error"}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: "8px 18px",
              borderRadius: "6px",
              border: "none",
              background: "#2867d6",
              color: "#ffffff",
              fontSize: "13px",
              cursor: "pointer",
            }}
          >
            重新加载 / Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

async function bootstrap() {
  const container = document.getElementById("root")!;
  const root = ReactDOM.createRoot(container);
  try {
    if (window.location.pathname === "/mobile" || window.location.pathname.startsWith("/mobile/")) {
      document.documentElement.lang = "zh-CN";
      document.documentElement.classList.add("crownforge-mobile-page");
      document.title = "CrownForge · 手机控制台";
      const { MobileApp } = await import("./mobile/MobileApp");
      root.render(
        <React.StrictMode>
          <RootErrorBoundary>
            <MobileApp />
          </RootErrorBoundary>
        </React.StrictMode>
      );
      return;
    }

    const [{ initializePluginRuntime }, { default: App }, { I18nProvider }] = await Promise.all([
      import("./plugins/runtime"),
      import("./App"),
      import("./i18n"),
    ]);
    await Promise.all([
      initializePluginRuntime().catch((error) => {
        console.warn("CrownForge plugin runtime initialization degraded:", error);
      }),
      initializeUiPreferences().catch(() => {
        console.warn("CrownForge could not load desktop preferences.");
      }),
    ]);
    root.render(
      <React.StrictMode>
        <RootErrorBoundary>
          <I18nProvider>
            <App />
          </I18nProvider>
        </RootErrorBoundary>
      </React.StrictMode>
    );
  } catch (error) {
    console.error("[CrownForge] Bootstrap failed:", error);
    const message = error instanceof Error ? error.message : String(error);
    root.render(
      <div
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: "12px",
          padding: "24px",
          fontFamily: "system-ui, -apple-system, sans-serif",
          background: "#10161f",
          color: "#e6edf3",
          textAlign: "center",
        }}
      >
        <h2 style={{ margin: 0, fontSize: "18px" }}>应用初始化失败 / Initialization Failed</h2>
        <p style={{ margin: 0, maxWidth: "540px", fontSize: "13px", color: "#9fb0c3", wordBreak: "break-word" }}>
          {message}
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            padding: "8px 18px",
            borderRadius: "6px",
            border: "none",
            background: "#2867d6",
            color: "#ffffff",
            fontSize: "13px",
            cursor: "pointer",
          }}
        >
          重试 / Retry
        </button>
      </div>
    );
  }
}

void bootstrap();
