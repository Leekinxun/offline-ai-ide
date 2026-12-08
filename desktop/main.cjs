const { app, BrowserWindow, clipboard, crashReporter, dialog, ipcMain, Menu, session, shell, webContents } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { launchBackend, tokenHeader } = require("./backend.cjs");
const { createPreferencesStore } = require("./preferences.cjs");
const { isTrustedUiUrl, isTrustedSender, externalUrl, createApplicationMenu } = require("./bridge-policy.cjs");

const isLegacyWindows = process.platform === "win32" && /^6\.[0-3]\./.test(os.release());

if (process.platform === "win32") {
  app.disableHardwareAcceleration();
  if (isLegacyWindows && app.commandLine && typeof app.commandLine.appendSwitch === "function") {
    // Windows 7/8 machines frequently have older GPU drivers, RDP adapters, or
    // security hooks that crash Chromium's GPU/compositor processes on startup.
    app.commandLine.appendSwitch("disable-gpu");
    app.commandLine.appendSwitch("disable-gpu-compositing");
    app.commandLine.appendSwitch("disable-gpu-sandbox");
    app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
    if (process.env.CROWNFORGE_NO_SANDBOX === "1") {
      app.commandLine.appendSwitch("no-sandbox");
    }
  }
}

app.setName(app.isPackaged ? "CrownForge" : "CrownForge Dev");
app.setAppUserModelId("com.crownforge.desktop");

if (crashReporter && typeof crashReporter.start === "function") {
  try {
    crashReporter.start({ uploadToServer: false });
  } catch { /* ignore crashReporter setup issues on legacy OS */ }
}

if (process.env.CREWFORGE_DESKTOP_DATA_DIR) {
  const userData = path.resolve(process.env.CREWFORGE_DESKTOP_DATA_DIR);
  fs.mkdirSync(userData, { recursive: true });
  app.setPath("userData", userData);
}

function resolveStartupLogPath() {
  try {
    if (typeof app.getPath !== "function") return null;
    const dataDir = app.getPath("userData");
    if (!dataDir) return null;
    return path.join(dataDir, "logs", "startup.log");
  } catch {
    return null;
  }
}

function appendStartupLog(message) {
  const logPath = resolveStartupLogPath();
  if (!logPath) return;
  try {
    const dir = path.dirname(logPath);
    fs.mkdirSync(dir, { recursive: true });
    try {
      const stat = fs.statSync(logPath);
      if (stat.size > 1024 * 1024) {
        const previous = `${logPath}.1`;
        try { fs.unlinkSync(previous); } catch {}
        fs.renameSync(logPath, previous);
      }
    } catch {}
    const timestamp = new Date().toISOString();
    fs.appendFileSync(logPath, `[${timestamp}] ${String(message)}\n`, "utf8");
  } catch {
    // Logging must never prevent startup.
  }
}

function formatErrorWithLog(detail) {
  const logPath = resolveStartupLogPath();
  return logPath ? `${detail}\n\n诊断日志：${logPath}` : detail;
}

if (typeof process.on === "function") {
  process.on("uncaughtException", (error) => {
    appendStartupLog(`[main:uncaughtException] ${error && (error.stack || error.message) ? (error.stack || error.message) : String(error)}`);
  });
  process.on("unhandledRejection", (reason) => {
    appendStartupLog(`[main:unhandledRejection] ${reason && (reason.stack || reason.message) ? (reason.stack || reason.message) : String(reason)}`);
  });
}

const isPrimaryInstance = app.requestSingleInstanceLock();
let activeBackend;
let backendUrl;
let desktopBootstrapToken;
let mainWindow;
let preferences;
let quitting = false;
let quitReady = false;
let folderPickerOpen = false;
const registeredContents = new Set();

if (!isPrimaryInstance) {
  app.quit();
}

function bundledPath(name) {
  return path.join(app.isPackaged ? process.resourcesPath : path.resolve(__dirname, ".."), name);
}

function ensureDesktopData() {
  const dataDir = app.getPath("userData");
  const workspaceDir = path.join(dataDir, "workspace");
  const pluginsDir = path.join(dataDir, "plugins");
  const usersPath = path.join(dataDir, "users.json");
  const appSettingsPath = path.join(dataDir, "app-settings.json");

  fs.mkdirSync(workspaceDir, { recursive: true });
  if (!fs.existsSync(pluginsDir)) {
    const bundledPlugins = bundledPath("plugins");
    if (fs.existsSync(bundledPlugins)) {
      try {
        fs.cpSync(bundledPlugins, pluginsDir, { recursive: true });
      } catch {
        fs.mkdirSync(pluginsDir, { recursive: true });
      }
    } else {
      fs.mkdirSync(pluginsDir, { recursive: true });
    }
  }

  let initialPassword;
  if (!fs.existsSync(usersPath)) {
    initialPassword = crypto.randomBytes(18).toString("base64url");
    const users = {
      allowedRoots: [app.getPath("home"), workspaceDir],
      pendingRegistrations: [],
      users: [{
        username: "admin",
        password: initialPassword,
        defaultWorkspace: workspaceDir,
        isAdmin: true,
      }],
    };
    try {
      fs.writeFileSync(usersPath, `${JSON.stringify(users, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      initialPassword = undefined;
    }
  }
  return { dataDir, workspaceDir, pluginsDir, usersPath, appSettingsPath, initialPassword };
}

function normalizeDefaultPath(defaultPath) {
  if (typeof defaultPath !== "string" || !defaultPath.trim()) return undefined;
  return path.resolve(defaultPath);
}

function sendFolderPickerResult(child, requestId, result) {
  if (!child || !child.connected || !requestId) return;
  child.send({ type: "desktop-pick-folder-result", requestId, ...result });
}

async function handleFolderPickerRequest(child, message) {
  const requestId = typeof message.requestId === "string" ? message.requestId : "";
  if (!requestId) return;
  if (child !== activeBackend?.child) {
    sendFolderPickerResult(child, requestId, { path: null, error: "INVALID_BACKEND_PROCESS" });
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    sendFolderPickerResult(child, requestId, { path: null, error: "MAIN_WINDOW_UNAVAILABLE" });
    return;
  }
  if (folderPickerOpen) {
    sendFolderPickerResult(child, requestId, { path: null, error: "FOLDER_PICKER_BUSY" });
    return;
  }

  const properties = ["openDirectory"];
  if (process.platform === "darwin") properties.push("createDirectory");

  folderPickerOpen = true;
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties,
      defaultPath: normalizeDefaultPath(message.defaultPath),
    });
    const selectedPath = result.canceled ? null : result.filePaths[0] || null;
    sendFolderPickerResult(child, requestId, { path: selectedPath });
  } catch (error) {
    sendFolderPickerResult(child, requestId, {
      path: null,
      error: error && error.message ? error.message : String(error),
    });
  } finally {
    folderPickerOpen = false;
  }
}

async function startBackend(data) {
  const bootstrapPath = bundledPath(path.join("backend", "bootstrap.cjs"));
  const staticDir = bundledPath(app.isPackaged ? "frontend" : path.join("frontend", "dist"));
  const logFilePath = resolveStartupLogPath();

  const launchOnce = (extra = {}) => {
    activeBackend = launchBackend({
      bootstrapPath,
      dataDir: data.dataDir,
      workspaceDir: data.workspaceDir,
      usersPath: data.usersPath,
      appSettingsPath: data.appSettingsPath,
      pluginsDir: data.pluginsDir,
      staticDir,
      onFolderPickerRequest: handleFolderPickerRequest,
      onLog: appendStartupLog,
      logFilePath,
      ...extra,
    });
    desktopBootstrapToken = activeBackend.token;
    return activeBackend.ready;
  };

  try {
    backendUrl = await launchOnce();
    return backendUrl;
  } catch (error) {
    const code = error && error.exitCode;
    const isBreakpoint = code === 2147483651 || code === -2147483645 || code === 0x80000003;
    if (process.platform === "win32" && isBreakpoint) {
      appendStartupLog(`[main:retry-backend] retrying backend with conservative V8 heap after exitCode=${code}`);
      backendUrl = await launchOnce({ v8MaxOldSpaceMb: 1024 });
      return backendUrl;
    }
    throw error;
  }
}

function isTrustedBootstrapFrame(details, contents) {
  const mainFrame = contents.mainFrame;
  const frame = details.frame;
  if (frame) {
    const sameMainFrame =
      frame === mainFrame ||
      (mainFrame &&
        Number.isSafeInteger(frame.routingId) &&
        Number.isSafeInteger(frame.processId) &&
        frame.routingId === mainFrame.routingId &&
        frame.processId === mainFrame.processId);
    return Boolean(sameMainFrame && isTrustedUiUrl(frame.url, backendUrl));
  }
  const electronMajor = Number(String((process.versions && process.versions.electron) || "").split(".")[0]) || 0;
  // Electron 22 (Win7) webRequest details omit details.frame (undefined).
  // Never admit explicit frame: null (workers/detached frames on newer Electron).
  if (frame === undefined && electronMajor > 0 && electronMajor < 25) {
    const referrerOk = !details.referrer || isTrustedUiUrl(details.referrer, backendUrl);
    const mainFrameOk = !mainFrame || isTrustedUiUrl(mainFrame.url, backendUrl);
    return Boolean(referrerOk && mainFrameOk);
  }
  return false;
}

function installBootstrapRequestHeaders() {
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["*://*/*"] }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    let requestOrigin;
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === "x-crownforge-desktop-bootstrap") delete headers[key];
      else if (lower === "origin") requestOrigin = headers[key];
    }
    try {
      const url = new URL(details.url);
      const contents = details.webContents || (Number.isSafeInteger(details.webContentsId) ? webContents.fromId(details.webContentsId) : undefined);
      const isBootstrapTarget = details.method === "GET" && url.origin === backendUrl &&
        url.pathname === "/api/auth/me" && !url.search && !url.hash && !url.username && !url.password;
      const originOk = (details.initiatorOrigin === undefined || details.initiatorOrigin === backendUrl) &&
        (requestOrigin === undefined || requestOrigin === backendUrl);
      const trusted = Boolean(
        desktopBootstrapToken && isBootstrapTarget &&
        contents && registeredContents.has(contents) && !contents.isDestroyed() &&
        isTrustedBootstrapFrame(details, contents) &&
        isTrustedUiUrl(contents.getURL(), backendUrl) &&
        originOk,
      );
      if (trusted) {
        headers["X-CrownForge-Desktop-Bootstrap"] = desktopBootstrapToken;
      } else if (isBootstrapTarget) {
        appendStartupLog(
          `[auth:bootstrap-skipped] hasToken=${Boolean(desktopBootstrapToken)} hasContents=${Boolean(contents)} registered=${Boolean(contents && registeredContents.has(contents))} hasFrame=${details.frame !== undefined} frameNull=${details.frame === null} originOk=${originOk} url=${contents ? contents.getURL() : "none"}`,
        );
      }
    } catch { /* Malformed or untrusted requests never receive host authority. */ }
    callback({ requestHeaders: headers });
  });
}

function desktopWebPreferences() {
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    preload: path.join(__dirname, "preload.cjs"),
    additionalArguments: [
      `--crownforge-desktop-origin=${backendUrl}`,
      `--crownforge-desktop-version=${app.getVersion()}`,
    ],
    devTools: !app.isPackaged || process.env.CREWFORGE_DEV_ELECTRON === "1",
  };
}

async function openExternal(url) {
  const checked = externalUrl(url, backendUrl);
  if (!checked) return false;
  try {
    await shell.openExternal(checked);
    return true;
  } catch {
    return false;
  }
}

function registerDesktopBridge(prefs) {
  const authorize = (event) => {
    if (!isTrustedSender(event, backendUrl, registeredContents)) throw new Error("Unauthorized desktop request");
  };
  ipcMain.handle("crownforge:preferences:get", (event) => {
    authorize(event);
    return prefs.get();
  });
  ipcMain.handle("crownforge:preferences:set", (event, patch) => {
    authorize(event);
    return prefs.set(patch);
  });
  ipcMain.handle("crownforge:external:open", (event, url) => {
    authorize(event);
    return openExternal(url);
  });
}

function installApplicationMenu() {
  const template = createApplicationMenu(process.platform, (command, focusedWindow) => {
    const window = focusedWindow || BrowserWindow.getFocusedWindow();
    if (!window || window.isDestroyed()) return;
    const contents = window.webContents;
    if (registeredContents.has(contents) && !contents.isDestroyed() && isTrustedUiUrl(contents.getURL(), backendUrl)) {
      contents.send("crownforge:zoom", command);
    }
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function guardWindow(window) {
  const contents = window.webContents;
  registeredContents.add(contents);
  contents.once("destroyed", () => registeredContents.delete(contents));
  contents.setZoomFactor(1);
  void contents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url === "about:blank" || isTrustedUiUrl(url, backendUrl)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          webPreferences: desktopWebPreferences(),
        },
      };
    }
    void openExternal(url);
    return { action: "deny" };
  });
  const guardNavigation = (event, url) => {
    if (url === "about:blank" || isTrustedUiUrl(url, backendUrl)) return;
    event.preventDefault();
    void openExternal(url);
  };
  window.webContents.on("will-navigate", guardNavigation);
  window.webContents.on("will-redirect", guardNavigation);
  window.webContents.on("did-create-window", (childWindow) => guardWindow(childWindow));
}

async function showInitialPassword(password) {
  if (!password) return;
  const choice = dialog.showMessageBoxSync({
    type: "info",
    title: "CrownForge 首次启动",
    message: "已创建本机管理员账号 admin",
    detail: `初始密码：${password}\n\n请保存密码。登录后可以在设置中修改。`,
    buttons: ["复制密码并继续", "继续"],
    defaultId: 0,
    noLink: true,
  });
  if (choice === 0) {
    try {
      await Promise.resolve(clipboard.writeText(password));
    } catch {
      dialog.showMessageBoxSync({
        type: "warning",
        title: "复制失败",
        message: "无法复制初始密码，请手动保存",
        detail: `初始密码：${password}`,
        buttons: ["继续"],
      });
    }
  }
}

async function runWorkbench() {
  try {
    const versions = process.versions || {};
    appendStartupLog(
      `[main:start] platform=${process.platform} arch=${process.arch} release=${os.release()} legacyWindows=${isLegacyWindows} electron=${versions.electron || "unknown"} chrome=${versions.chrome || "unknown"} node=${versions.node || "unknown"}`,
    );
    const data = ensureDesktopData();
    backendUrl = await startBackend(data);
    installBootstrapRequestHeaders();
    preferences = createPreferencesStore(path.join(data.dataDir, "preferences.json"));
    registerDesktopBridge(preferences);
    installApplicationMenu();

    mainWindow = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 900,
      minHeight: 640,
      title: app.isPackaged ? "CrownForge" : "CrownForge Dev",
      show: true,
      backgroundColor: "#10161f",
      webPreferences: desktopWebPreferences(),
    });

    guardWindow(mainWindow);

    let rendererCrashCount = 0;
    mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      appendStartupLog(`[renderer:did-fail-load] code=${errorCode} desc=${errorDescription} url=${validatedURL}`);
    });
    mainWindow.webContents.on("render-process-gone", (_event, details) => {
      const reason = details && details.reason ? details.reason : "unknown";
      const exitCode = details && details.exitCode !== undefined ? details.exitCode : "unknown";
      appendStartupLog(`[renderer:gone] reason=${reason} exitCode=${exitCode}`);
      if (!quitting && reason !== "clean-exit") {
        rendererCrashCount += 1;
        if (rendererCrashCount <= 1 && mainWindow && !mainWindow.isDestroyed() && backendUrl) {
          appendStartupLog(`[renderer:auto-reload] attempting recovery reload #${rendererCrashCount}`);
          void mainWindow.loadURL(backendUrl).catch(() => {});
          return;
        }
        dialog.showErrorBox("CrownForge 页面进程异常退出", formatErrorWithLog(`渲染进程异常退出（${reason}, 代码 ${exitCode}）。`));
      }
    });

    await mainWindow.loadURL(backendUrl);
    mainWindow.show();
    mainWindow.focus();

    if (data.initialPassword) {
      void showInitialPassword(data.initialPassword);
    }

    mainWindow.on("closed", () => {
      mainWindow = undefined;
      app.quit();
    });

    const recentBackendCrashTimestamps = [];
    const watchBackendExit = (backendInstance) => {
      backendInstance.exited.then(async (reason) => {
        appendStartupLog(`[main:backend-exited] quitting=${quitting} reason=${reason}`);
        if (quitting || backendInstance !== activeBackend) return;
        const now = Date.now();
        while (recentBackendCrashTimestamps.length > 0 && now - recentBackendCrashTimestamps[0] > 60_000) {
          recentBackendCrashTimestamps.shift();
        }
        recentBackendCrashTimestamps.push(now);
        if (recentBackendCrashTimestamps.length <= 2 && mainWindow && !mainWindow.isDestroyed()) {
          appendStartupLog(`[main:auto-recover] restarting backend attempt=${recentBackendCrashTimestamps.length}`);
          try {
            backendUrl = await startBackend(data);
            watchBackendExit(activeBackend);
            if (mainWindow && !mainWindow.isDestroyed()) {
              await mainWindow.loadURL(backendUrl);
            }
            return;
          } catch (recoverError) {
            const detail = recoverError && recoverError.message ? recoverError.message : String(recoverError);
            appendStartupLog(`[main:auto-recover-failed] ${detail}`);
            dialog.showErrorBox("CrownForge", formatErrorWithLog(`本地服务已停止且自动恢复失败（${detail}），请重新启动应用。`));
            app.quit();
            return;
          }
        }
        dialog.showErrorBox("CrownForge", formatErrorWithLog(`本地服务已停止（${reason}），请重新启动应用。`));
        app.quit();
      });
    };
    watchBackendExit(activeBackend);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendStartupLog(`[main:startup-failed] ${error && error.stack ? error.stack : message}`);
    dialog.showErrorBox("CrownForge 启动失败", formatErrorWithLog(message));
    app.quit();
  }
}

app.on("child-process-gone", (_event, details) => {
  const type = details && details.type ? details.type : "unknown";
  const reason = details && details.reason ? details.reason : "unknown";
  const exitCode = details && details.exitCode !== undefined ? details.exitCode : "unknown";
  appendStartupLog(`[electron:child-process-gone] type=${type} reason=${reason} exitCode=${exitCode}`);
});

app.on("second-instance", () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", (event) => {
  if (quitReady) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  Promise.allSettled([
    activeBackend?.stop(),
    preferences?.flush?.(),
  ]).then(() => {
    quitReady = true;
    app.quit();
  });
});

if (isPrimaryInstance) {
  app.whenReady().then(runWorkbench).catch((error) => {
    const message = error && error.message ? error.message : String(error);
    appendStartupLog(`[main:whenReady-failed] ${error && error.stack ? error.stack : message}`);
    dialog.showErrorBox("CrownForge 启动失败", formatErrorWithLog(message));
    app.quit();
  });
}

module.exports = {
  guardWindow,
  registerDesktopBridge,
  installApplicationMenu,
  installBootstrapRequestHeaders,
  desktopWebPreferences,
  ensureDesktopData,
  bundledPath,
  handleFolderPickerRequest,
  startBackend,
  runWorkbench,
};
