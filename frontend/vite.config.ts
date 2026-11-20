import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { vitePluginWin7Compat } from "./scripts/vite-plugin-win7-compat";

const backendProxyUrl = process.env.BACKEND_PROXY_URL || "http://127.0.0.1:3000";

function createWorkbenchChunk(id: string): string | undefined {
  if (id.includes("vite/preload-helper")) return "app-runtime";
  if (!id.includes("node_modules")) return undefined;

  if (id.includes("/@monaco-editor/react/")) return "monaco-react";
  if (id.includes("/monaco-editor/")) return "monaco-core";
  if (id.includes("/@xterm/")) return "terminal-vendor";
  // Preserve the theme catalog's dynamic imports instead of merging all themes
  // with the optional Highlights backend and its embedded WebAssembly payload.
  if (/\/node_modules\/@pierre\/highlights\/dist\/(?!themes(?:\/|\.))/.test(id)) return "highlights-vendor";
  if (id.includes("/node_modules/@pierre/trees/")) return "trees-vendor";
  if (id.includes("/node_modules/@pierre/diffs/")) return "diffs-vendor";
  if (
    id.includes("/react-markdown/") ||
    id.includes("/remark-") ||
    id.includes("/rehype-") ||
    id.includes("/micromark") ||
    id.includes("/mdast-") ||
    id.includes("/hast-") ||
    id.includes("/unified/") ||
    id.includes("/vfile")
  ) {
    return "markdown-vendor";
  }
  if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return "react-vendor";

  return undefined;
}

export default defineConfig({
  plugins: [react(), vitePluginWin7Compat()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: false,
    proxy: {
      "/preview": {
        target: backendProxyUrl,
        changeOrigin: true,
        ws: true,
      },
      "/api": {
        target: backendProxyUrl,
        changeOrigin: true,
        secure: false,
      },
      "/ws": {
        target: backendProxyUrl.replace(/^http/, "ws"),
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    target: ["chrome108"],
    cssTarget: ["chrome108"],
    outDir: "dist",
    sourcemap: false,
    chunkSizeWarningLimit: 5000,
    rollupOptions: {
      output: {
        manualChunks: createWorkbenchChunk,
      },
    },
  },
});
