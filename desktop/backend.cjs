const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const tokenHeader = "X-CrownForge-Desktop-Bootstrap";

function checkHealth(origin) {
  return new Promise((resolve, reject) => {
    const request = http.get(`${origin}/api/health`, {
      agent: false,
      timeout: 5000,
    }, (response) => {
      response.resume();
      if (response.statusCode === 200) resolve();
      else reject(new Error(`本地服务健康检查失败（HTTP ${response.statusCode}）`));
    });
    request.on("timeout", () => request.destroy(new Error("本地服务健康检查超时")));
    request.on("error", reject);
  });
}

function launchBackend({
  bootstrapPath,
  dataDir,
  workspaceDir,
  usersPath,
  appSettingsPath,
  pluginsDir,
  staticDir,
  onFolderPickerRequest,
}) {
  const token = randomBytes(32).toString("base64url");
  const isLegacyWindows = process.platform === "win32" && /^6\.[0-3]\./.test(os.release());
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    CREWFORGE_DESKTOP: "1",
    CROWNFORGE_DESKTOP_RUNTIME: "electron",
    CROWNFORGE_DESKTOP_BOOTSTRAP_TOKEN: token,
    ...(isLegacyWindows && process.env.CROWNFORGE_WINDOWS_WIN7_COMPAT_SHELL === undefined
      ? { CROWNFORGE_WINDOWS_WIN7_COMPAT_SHELL: "1" }
      : {}),
    NODE_ENV: process.env.NODE_ENV || "production",
    HOST: "127.0.0.1",
    PORT: "0",
    WORKSPACE_DIR: workspaceDir,
    USERS_CONFIG: usersPath,
    APP_SETTINGS_CONFIG: appSettingsPath,
    TEAM_STORE_ROOT: dataDir,
    PLUGINS_DIR: pluginsDir,
    STATIC_DIR: staticDir,
    VLLM_API_URL: process.env.VLLM_API_URL || "http://127.0.0.1:8000/v1",
  };

  const child = spawn(process.execPath, [bootstrapPath], {
    cwd: dataDir,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });

  child.stdout?.on("data", (chunk) => process.stdout.write(chunk));
  child.stderr?.on("data", (chunk) => process.stderr.write(chunk));

  let ended = false;
  let exitReason = null;
  const exited = new Promise((resolve) => {
    child.once("error", (error) => {
      exitReason = `无法启动本地服务（${error.code || error.message}）`;
    });
    child.once("exit", (code, signal) => {
      ended = true;
      exitReason = exitReason ?? `本地服务已退出（代码 ${code ?? signal ?? "unknown"}）`;
      resolve(exitReason);
    });
  });

  const ready = new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("本地服务启动超时（30秒）"));
      }
    }, 30000);

    const onMessage = (message) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "ready" && typeof message.url === "string") {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        checkHealth(message.url)
          .then(() => resolve(message.url))
          .catch(() => resolve(message.url));
      } else if (message.type === "error") {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`本地服务启动失败（${message.phase || "startup"}: ${message.code || "unknown"}）`));
      } else if (message.type === "desktop-pick-folder") {
        if (typeof onFolderPickerRequest === "function") {
          onFolderPickerRequest(child, message);
        }
      }
    };

    child.on("message", onMessage);
    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(err);
      }
    });
    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`本地服务提前退出（代码 ${code ?? "unknown"}）`));
      }
    });
  });

  let stopping;
  function stop() {
    if (!stopping) {
      stopping = (async () => {
        if (ended) return;
        if (child.connected) {
          try {
            child.send({ type: "shutdown" });
          } catch {}
        }
        const forceKill = setTimeout(() => {
          if (!ended) {
            try { child.kill("SIGTERM"); } catch {}
          }
        }, 3000);
        forceKill.unref?.();
        await exited;
        clearTimeout(forceKill);
      })();
    }
    return stopping;
  }

  return { token, ready, exited, stop, child };
}

module.exports = { launchBackend, checkHealth, tokenHeader };
