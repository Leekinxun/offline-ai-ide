const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, session, shell, webContents } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { launchBackend, tokenHeader } = require("./backend.cjs");
const { createPreferencesStore } = require("./preferences.cjs");
const { isTrustedUiUrl, isTrustedSender, externalUrl, createApplicationMenu } = require("./bridge-policy.cjs");

if (process.platform === "win32") {
  app.disableHardwareAcceleration();
}

app.setName(app.isPackaged ? "CrownForge" : "CrownForge Dev");
app.setAppUserModelId("com.crownforge.desktop");

if (process.env.CREWFORGE_DESKTOP_DATA_DIR) {
  const userData = path.resolve(process.env.CREWFORGE_DESKTOP_DATA_DIR);
  fs.mkdirSync(userData, { recursive: true });
  app.setPath("userData", userData);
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

  activeBackend = launchBackend({
    bootstrapPath,
    dataDir: data.dataDir,
    workspaceDir: data.workspaceDir,
    usersPath: data.usersPath,
    appSettingsPath: data.appSettingsPath,
    pluginsDir: data.pluginsDir,
    staticDir,
    onFolderPickerRequest: handleFolderPickerRequest,
  });

  desktopBootstrapToken = activeBackend.token;
  backendUrl = await activeBackend.ready;
  return backendUrl;
}

function installBootstrapRequestHeaders() {
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["*://*/*"] }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "x-crownforge-desktop-bootstrap") delete headers[key];
    }
    try {
      const url = new URL(details.url);
      const contents = details.webContents || (Number.isSafeInteger(details.webContentsId) ? webContents.fromId(details.webContentsId) : undefined);
      const frame = details.frame;
      const trusted = desktopBootstrapToken && details.method === "GET" && url.origin === backendUrl &&
        url.pathname === "/api/auth/me" && !url.search && !url.hash && !url.username && !url.password &&
        contents && registeredContents.has(contents) && !contents.isDestroyed() && frame && frame === contents.mainFrame &&
        isTrustedUiUrl(frame.url, backendUrl) && isTrustedUiUrl(contents.getURL(), backendUrl) &&
        (details.initiatorOrigin === undefined || details.initiatorOrigin === backendUrl);
      if (trusted) headers["X-CrownForge-Desktop-Bootstrap"] = desktopBootstrapToken;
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

    activeBackend.exited.then((reason) => {
      if (!quitting) {
        dialog.showErrorBox("CrownForge", `本地服务已停止（${reason}），请重新启动应用。`);
        app.quit();
      }
    });
  } catch (error) {
    dialog.showErrorBox("CrownForge 启动失败", error.message || String(error));
    app.quit();
  }
}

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
    dialog.showErrorBox("CrownForge 启动失败", error.message || String(error));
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
