import express from "express";
import { createServer } from "http";
import type { Socket } from "net";
import { WebSocketServer, WebSocket } from "ws";
import path from "path";
import fs from "fs";
import { config } from "./config.js";
import { filesRouter } from "./routes/files.js";
import { sshRouter } from "./routes/ssh.js";
import { authRouter } from "./routes/auth.js";
import { mobilePairingRouter } from "./routes/mobilePairing.js";
import { mobileDataRouter } from "./routes/mobileData.js";
import { adminRouter } from "./routes/admin.js";
import { chatRouter } from "./routes/chat.js";
import { agentQuestionsRouter } from "./routes/agentQuestions.js";
import { editorDiagnosticsRouter } from "./routes/editorDiagnostics.js";
import { pluginsRouter } from "./routes/plugins.js";
import { teamRouter } from "./routes/team.js";
import { checkpointsRouter } from "./routes/checkpoints.js";
import { diagnosticsRouter } from "./routes/diagnostics.js";
import { runRouter } from "./routes/run.js";
import { runtimeRouter } from "./routes/runtime.js";
import { processSessionsRouter } from "./routes/processSessions.js";
import { previewContentRouter, previewsRouter, handlePreviewUpgrade } from "./routes/previews.js";
import { shutdownProcessSessions, stopProcessSessionsForToken } from "./run/processSessions.js";
import { shutdownPreviews, stopPreviewsForToken } from "./run/previewService.js";
import { debugRouter } from "./routes/debug.js";
import { gitDeliveryRouter } from "./routes/gitDelivery.js";
import { deliveryRouter, deliveryWebhookRouter } from "./routes/delivery.js";
import { extensionsPolicyRouter } from "./routes/extensionsPolicy.js";
import { modelGovernanceRouter } from "./routes/modelGovernance.js";
import { migrationsRouter } from "./routes/migrations.js";
import { authMiddleware } from "./auth/middleware.js";
import { getWsSession } from "./auth/middleware.js";
import { handleChatWs } from "./ws/chat.js";
import { handleFilesWs, shutdownFileWatchStreams } from "./ws/files.js";
import { handleTerminalWs, closeTerminalClient, stopTerminalSessionsForToken, stopTerminalSessionsForWorkspaceChange, recheckTerminalSessions, shutdownTerminalSessions } from "./ws/terminal.js";
import { subscribeTeamAccessChanges } from "./team/teamManager.js";
import { handleTeamWs } from "./ws/team.js";
import { handleMobileWs } from "./ws/mobile.js";
import { getMobileSessionFromUpgrade } from "./mobile/pairing.js";
import { stopRunsForSession } from "./chat/runCoordinator.js";
import { sessionManager, type UserSession } from "./auth/sessionManager.js";
import { canWriteActiveWorkspace, getTeamManager, resolveActiveTeam, teamWorkspaceContains } from "./team/sessionBridge.js";
import { reloadExternalPlugins } from "./plugins/registry.js";
import { evictRepositoryIndexCache } from "./indexing/repositoryIndex.js";
import { evictTypeScriptLanguageService } from "./utils/typescriptLanguageService.js";
import { subscribeWorkspaceMutations } from "./files/mutationRegistry.js";
import { rustCoreClient } from "./core/rustCoreClient.js";
import { sshConnectionPool } from "./remote/sshConnectionPool.js";

import { initializeDesktopBootstrapCredential } from "./auth/desktopBootstrapCredential.js";

initializeDesktopBootstrapCredential();
const app = express();
app.disable("x-powered-by");
reloadExternalPlugins();
// The Web and desktop frontends use same-origin API requests. Cross-origin
// credentials are deliberately unavailable to external sites.
// Signed webhook verification requires the exact bytes received from the provider.
app.use("/api/delivery/webhooks", deliveryWebhookRouter);
app.use("/preview", previewContentRouter);
app.use(express.json({ limit: "10mb" }));

// Auth routes (no middleware — login/logout must be public)
app.use("/api/auth", authRouter);
app.use("/api/mobile/pairing", mobilePairingRouter);
app.use("/api/mobile/data", mobileDataRouter);
app.use("/api/plugins", pluginsRouter);

// Protected API routes
app.use("/api/files", authMiddleware, filesRouter);
app.use("/api/ssh", authMiddleware, sshRouter);
app.use("/api/admin", authMiddleware, adminRouter);
app.use("/api/chat", authMiddleware, chatRouter);
app.use("/api/questions", authMiddleware, agentQuestionsRouter);
app.use("/api/editor-diagnostics", authMiddleware, editorDiagnosticsRouter);
app.use("/api/runtime", authMiddleware, runtimeRouter);
app.use("/api/team", authMiddleware, teamRouter);
app.use("/api/checkpoints", authMiddleware, checkpointsRouter);
app.use("/api/diagnostics", authMiddleware, diagnosticsRouter);
app.use("/api/run", authMiddleware, runRouter);
app.use("/api/process-sessions", authMiddleware, processSessionsRouter);
app.post("/api/terminal-sessions/close", authMiddleware, (req, res) => {
  try {
    closeTerminalClient((req as any).userSession, req.body || {});
    res.json({ stopped: true });
  } catch { res.status(403).json({ error: "Terminal close not permitted" }); }
});
app.use("/api/previews", authMiddleware, previewsRouter);
app.use("/api/debug", authMiddleware, debugRouter);
app.use("/api/git-delivery", authMiddleware, gitDeliveryRouter);
app.use("/api/delivery", authMiddleware, deliveryRouter);
app.use("/api/extension-policy", authMiddleware, extensionsPolicyRouter);
app.use("/api/model-governance", authMiddleware, modelGovernanceRouter);
app.use("/api/migrations", authMiddleware, migrationsRouter);
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

// Static frontend files
function resolveStaticDirectory(dir: string): string {
  const configured = path.resolve(dir);
  if (fs.existsSync(path.join(configured, "index.html"))) {
    return configured;
  }
  const relativeFrontendDist = path.resolve(process.cwd(), "../frontend/dist");
  if (fs.existsSync(path.join(relativeFrontendDist, "index.html"))) {
    return relativeFrontendDist;
  }
  const projectFrontendDist = path.resolve(process.cwd(), "frontend/dist");
  if (fs.existsSync(path.join(projectFrontendDist, "index.html"))) {
    return projectFrontendDist;
  }
  return configured;
}

const staticPath = resolveStaticDirectory(config.staticDir);
app.use("/mobile", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});
app.use(express.static(staticPath));
app.get("*", (_req, res) => {
  const indexPath = path.join(staticPath, "index.html");
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(503).send("CrownForge 静态前端未就绪，请先执行 cd frontend && npm run build");
  }
});

// Express global error handler: prevent malformed JSON or uncaught sync route
// exceptions from producing raw HTML stack traces or unstable responses.
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const isJsonSyntax = err && (err.type === "entity.parse.failed" || (err instanceof SyntaxError && "body" in err));
  const status = isJsonSyntax ? 400 : (typeof err?.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500);
  const message = isJsonSyntax ? "Invalid JSON request body" : (err?.message || "Internal server error");
  if (process.env.CROWNFORGE_STARTUP_LOG) {
    try {
      fs.appendFileSync(process.env.CROWNFORGE_STARTUP_LOG, `[${new Date().toISOString()}] [http:error] status=${status} ${String(err?.stack || message)}\n`, "utf8");
    } catch { /* ignore log errors */ }
  }
  if (!res.headersSent) {
    res.status(status).json({ error: message });
  }
});

// HTTP + WebSocket server
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const connections = new Set<Socket>();
const desktopSockets = new Map<string, Set<WebSocket>>();

sessionManager.onSessionRevoked((token) => {
  stopTerminalSessionsForToken(token);
  stopPreviewsForToken(token);
  stopProcessSessionsForToken(token);
  stopRunsForSession(token);
  for (const ws of desktopSockets.get(token) || []) {
    try { ws.close(1008, "Session ended"); } catch { ws.terminate(); }
  }
  desktopSockets.delete(token);
});

sessionManager.onWorkspaceChanged((token, previousWorkspace) => {
  stopTerminalSessionsForWorkspaceChange(token, previousWorkspace);
  evictRepositoryIndexCache(previousWorkspace);
  evictTypeScriptLanguageService(previousWorkspace);
  void rustCoreClient.watchUnsubscribe(previousWorkspace).catch(() => undefined);
});
subscribeWorkspaceMutations((event) => {
  if (!rustCoreClient.isAvailable()) return;
  const kind = event.operation === "create"
    ? "create"
    : event.operation === "delete"
      ? "delete"
      : event.operation === "rename"
        ? "rename"
        : "modify";
  void rustCoreClient.watchNotify(event.workspaceDir, event.path, kind).catch(() => undefined);
  if (event.previousPath) {
    void rustCoreClient.watchNotify(event.workspaceDir, event.previousPath, "rename").catch(() => undefined);
  }
});
subscribeTeamAccessChanges(() => recheckTerminalSessions());
sshConnectionPool.onDisconnect(() => recheckTerminalSessions());

server.on("connection", (socket) => {
  connections.add(socket);
  socket.on("error", () => { /* Ignore transient client TCP resets. */ });
  socket.on("close", () => connections.delete(socket));
});

server.on("upgrade", (request, socket, head) => {
  socket.on("error", () => { /* Ignore transient upgrade socket resets. */ });
  try {
    if (handlePreviewUpgrade(request, socket, head)) return;
    const url = request.url || "";
    if (!url.startsWith("/ws/")) {
      socket.destroy();
      return;
    }

    let pathname = "";
    try {
      pathname = new URL(url, "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname === "/ws/mobile") {
      const mobile = getMobileSessionFromUpgrade(request);
      if (!mobile) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        ws.on("error", () => { /* Guard against unhandled mobile WS error events. */ });
        try {
          handleMobileWs(ws, request, mobile);
        } catch {
          try { ws.close(1011, "Mobile stream error"); } catch { ws.terminate(); }
        }
      });
      return;
    }

    const session = getWsSession(request);
    if (!session) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request, session);
    });
  } catch {
    try { socket.destroy(); } catch { /* ignore */ }
  }
});

wss.on("connection", (ws: WebSocket, req: any, session: UserSession) => {
  ws.on("error", (err) => {
    if (process.env.CROWNFORGE_STARTUP_LOG) {
      try {
        fs.appendFileSync(process.env.CROWNFORGE_STARTUP_LOG, `[${new Date().toISOString()}] [ws:error] ${String(err?.message || err)}\n`, "utf8");
      } catch { /* ignore log errors */ }
    }
  });
  const url = req.url || "";
  const sockets = desktopSockets.get(session.token) || new Set<WebSocket>();
  sockets.add(ws);
  desktopSockets.set(session.token, sockets);
  const originalWorkspace = session.workspaceDir;
  const originalRemoteKey = session.remoteWorkspace
    ? `${session.remoteWorkspace.connectionId}:${session.remoteWorkspace.remotePath}`
    : "";
  const originalTeamId = resolveActiveTeam(session)?.id || null;
  const validate = setInterval(() => {
    const currentRemoteKey = session.remoteWorkspace
      ? `${session.remoteWorkspace.connectionId}:${session.remoteWorkspace.remotePath}`
      : "";
    if (
      sessionManager.getSession(session.token, { touch: false }) !== session ||
      session.workspaceDir !== originalWorkspace ||
      currentRemoteKey !== originalRemoteKey
    ) {
      ws.close(1008, "Session or workspace changed");
      return;
    }
    if (originalTeamId) {
      try {
        const team = getTeamManager(session).getTeamDetails(originalTeamId, session.username);
        if (!teamWorkspaceContains(team.workspaceDir, originalWorkspace)) { ws.close(1008, "Team access changed"); return; }
      } catch { ws.close(1008, "Team access changed"); return; }
    }
    if (url.startsWith("/ws/terminal") && !canWriteActiveWorkspace(session)) ws.close(1008, "Terminal permission changed");
  }, 15_000);
  validate.unref?.();
  ws.on("close", () => {
    clearInterval(validate);
    sockets.delete(ws);
    if (sockets.size === 0) desktopSockets.delete(session.token);
  });
  if (process.env.CROWNFORGE_STARTUP_LOG) {
    try {
      fs.appendFileSync(process.env.CROWNFORGE_STARTUP_LOG, `[${new Date().toISOString()}] [ws] connected ${url.split("?")[0]}\n`, "utf8");
    } catch { /* ignore log errors */ }
  }
  try {
    if (url.startsWith("/ws/chat")) {
      handleChatWs(ws, session);
    } else if (url.startsWith("/ws/files")) {
      handleFilesWs(ws, session);
    } else if (url.startsWith("/ws/terminal")) {
      handleTerminalWs(ws, session, { framed: new URL(req.url || "", "http://localhost").searchParams.get("protocol") === "2" });
    } else if (url.startsWith("/ws/team")) {
      handleTeamWs(ws, session);
    } else {
      ws.close();
    }
  } catch (err: any) {
    if (process.env.CROWNFORGE_STARTUP_LOG) {
      try {
        fs.appendFileSync(process.env.CROWNFORGE_STARTUP_LOG, `[${new Date().toISOString()}] [ws:handler-error] ${String(err?.stack || err)}\n`, "utf8");
      } catch { /* ignore log errors */ }
    }
    try { ws.close(1011, "WebSocket handler error"); } catch { ws.terminate(); }
  }
});

server.on("error", (error: NodeJS.ErrnoException) => {
  const code = ["EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "EMFILE", "ENFILE"].includes(error.code || "")
    ? error.code
    : "STARTUP_FAILED";
  console.error(`CrewForge backend failed to listen (${code})`);
  if (process.send) {
    try {
      process.send({ type: "error", phase: "listen", code }, () => process.exit(1));
      return;
    } catch { /* The host already disconnected. */ }
  }
  process.exit(1);
});

let shutdownStarted = false;
const shutdown = () => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  shutdownTerminalSessions();
  shutdownPreviews();
  shutdownProcessSessions();
  shutdownFileWatchStreams();
  sshConnectionPool.disconnectAll();
  void rustCoreClient.shutdown().catch(() => undefined);
  wss.clients.forEach((client) => client.terminate());
  server.close(() => process.exit(0));
  connections.forEach((socket) => socket.destroy());
  const deadline = setTimeout(() => process.exit(0), 2500); deadline.unref();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.on("message", (message: unknown) => {
  if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== "shutdown") return;
  shutdown();
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  if (!address || typeof address === "string") {
    console.error("CrewForge backend failed to resolve its listening address");
    process.send?.({ type: "error", phase: "listen", code: "NO_LISTEN_ADDRESS" });
    server.close(() => process.exit(1));
    return;
  }
  const displayHost = config.host === "0.0.0.0" ? "127.0.0.1" : config.host;
  const url = `http://${displayHost}:${address.port}`;
  console.log(`CrewForge running at ${url} (listening on ${config.host}:${address.port})`);
  if (process.env.CROWNFORGE_STARTUP_LOG) {
    try {
      fs.appendFileSync(process.env.CROWNFORGE_STARTUP_LOG, `[${new Date().toISOString()}] [index] listening ${url}\n`, "utf8");
    } catch { /* ignore log errors */ }
  }
  process.send?.({ type: "ready", url });
});
