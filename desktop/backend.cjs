const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const tokenHeader = "X-CrownForge-Desktop-Bootstrap";

function isLegacyWindowsRelease(platform = process.platform, release = os.release()) {
  return platform === "win32" && /^6\.[0-3]\./.test(String(release || ""));
}

function isBreakpointExitCode(code) {
  return code === 2147483651 || code === -2147483645 || code === 0x80000003;
}

function formatExitCodeDetail(code, signal) {
  if (isBreakpointExitCode(code)) {
    return `${code} (0x80000003，通常为内存不足、系统补丁缺失或安全软件拦截所致)`;
  }
  return `${code ?? signal ?? "unknown"}`;
}

function mergeBundledToolPath(env, bootstrapPath) {
  const backendDir = path.dirname(bootstrapPath);
  const existingDirs = (dirs) => dirs.filter((dir) => {
    try {
      return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  const prependDirs = existingDirs([
    path.join(backendDir, "vendor", "git", "cmd"),
    path.join(backendDir, "node_modules", "@vscode", "ripgrep", "bin"),
  ]);
  // Priority 1: system Python takes precedence when installed; bundled Python is
  // appended to the end of PATH as an automatic fallback when host Python is absent.
  const appendDirs = existingDirs([
    path.join(backendDir, "vendor", "python"),
    path.join(backendDir, "vendor", "python", "Scripts"),
  ]);
  if (prependDirs.length === 0 && appendDirs.length === 0) return;

  const gitExe = path.join(backendDir, "vendor", "git", "cmd", "git.exe");
  if (fs.existsSync(gitExe)) {
    env.CROWNFORGE_BUNDLED_GIT = gitExe;
  }
  const pythonExe = path.join(backendDir, "vendor", "python", "python.exe");
  if (fs.existsSync(pythonExe)) {
    env.CROWNFORGE_BUNDLED_PYTHON = pythonExe;
  }

  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
  const currentPath = env[pathKey] || "";
  const normalizeEntry = (entry) => (process.platform === "win32" ? entry.toLowerCase() : entry);
  const currentEntries = new Set(
    currentPath
      .split(path.delimiter)
      .filter(Boolean)
      .map(normalizeEntry),
  );
  const toPrepend = prependDirs.filter((dir) => !currentEntries.has(normalizeEntry(dir)));
  for (const dir of toPrepend) currentEntries.add(normalizeEntry(dir));
  const toAppend = appendDirs.filter((dir) => !currentEntries.has(normalizeEntry(dir)));
  if (toPrepend.length > 0 || toAppend.length > 0) {
    const parts = [
      ...toPrepend,
      ...(currentPath ? [currentPath] : []),
      ...toAppend,
    ];
    env[pathKey] = parts.join(path.delimiter);
  }
}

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
  onLog,
  logFilePath,
  startupTimeoutMs,
  v8MaxOldSpaceMb,
}) {
  const token = randomBytes(32).toString("base64url");
  const isLegacyWindows = isLegacyWindowsRelease();
  const timeoutMs = typeof startupTimeoutMs === "number" && startupTimeoutMs > 0
    ? startupTimeoutMs
    : (isLegacyWindows ? 90000 : 30000);
  const timeoutSec = Math.round(timeoutMs / 1000);
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    CREWFORGE_DESKTOP: "1",
    CROWNFORGE_DESKTOP_RUNTIME: "electron",
    CROWNFORGE_DESKTOP_BOOTSTRAP_TOKEN: token,
    ...(logFilePath ? { CROWNFORGE_STARTUP_LOG: logFilePath } : {}),
    ...(isLegacyWindows && process.env.CROWNFORGE_WINDOWS_WIN7_COMPAT_SHELL === undefined
      ? { CROWNFORGE_WINDOWS_WIN7_COMPAT_SHELL: "1" }
      : {}),
    ...(isLegacyWindows && process.env.CROWNFORGE_LEGACY_WINDOWS === undefined
      ? { CROWNFORGE_LEGACY_WINDOWS: "1" }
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

  // Strip inherited NODE_OPTIONS so host Node 18/20/22 flags never crash Electron 22's Node 16.
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "node_options") delete env[key];
  }
  mergeBundledToolPath(env, bootstrapPath);

  const nodeArgs = [];
  const effectiveHeapMb = typeof v8MaxOldSpaceMb === "number" && v8MaxOldSpaceMb > 0
    ? v8MaxOldSpaceMb
    : 0;
  if (effectiveHeapMb > 0) {
    nodeArgs.push(`--max-old-space-size=${effectiveHeapMb}`);
  }
  nodeArgs.push(bootstrapPath);

  const logLine = (tag, text) => {
    if (typeof onLog !== "function") return;
    const trimmed = String(text || "").trim();
    if (!trimmed) return;
    try { onLog(`[backend:${tag}] ${trimmed}`); } catch {}
  };

  logLine(
    "spawn",
    `execPath=${process.execPath} args=${JSON.stringify(nodeArgs)} legacyWindows=${isLegacyWindows} timeoutMs=${timeoutMs} bundledGit=${env.CROWNFORGE_BUNDLED_GIT || "none"} bundledPython=${env.CROWNFORGE_BUNDLED_PYTHON || "none"}`,
  );

  const child = spawn(process.execPath, nodeArgs, {
    cwd: dataDir,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });

  let stderrTail = "";
  const appendStderr = (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
    stderrTail = (stderrTail + text).slice(-4096);
    logLine("stderr", text);
  };
  const lastStderrSummary = () => {
    const lines = stderrTail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return lines.length > 0 ? lines.slice(-3).join(" | ").slice(0, 320) : "";
  };

  child.stdout?.on("data", (chunk) => {
    process.stdout.write(chunk);
    logLine("stdout", Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || ""));
  });
  child.stderr?.on("data", (chunk) => {
    process.stderr.write(chunk);
    appendStderr(chunk);
  });

  let ended = false;
  let exitReason = null;
  const exited = new Promise((resolve) => {
    child.once("error", (error) => {
      logLine("error", error && (error.stack || error.message) ? (error.stack || error.message) : String(error));
      exitReason = `无法启动本地服务（${error.code || error.message}）`;
    });
    child.once("exit", (code, signal) => {
      ended = true;
      logLine("exit", `code=${code ?? "null"} signal=${signal ?? "null"}`);
      const detail = lastStderrSummary();
      exitReason = exitReason ?? `本地服务已退出（代码 ${formatExitCodeDetail(code, signal)}${detail ? `：${detail}` : ""}）`;
      resolve(exitReason);
    });
  });

  const ready = new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        const detail = lastStderrSummary();
        logLine("timeout", `backend ready timed out after ${timeoutMs}ms${detail ? ` | stderr=${detail}` : ""}`);
        reject(new Error(`本地服务启动超时（${timeoutSec}秒）${detail ? `\n${detail}` : ""}`));
      }
    }, timeoutMs);

    const onMessage = (message) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "ready" && typeof message.url === "string") {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        logLine("ready", message.url);
        checkHealth(message.url)
          .then(() => resolve(message.url))
          .catch(() => resolve(message.url));
      } else if (message.type === "error") {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        const detail = message.message || lastStderrSummary();
        logLine("bootstrap-error", `${message.phase || "startup"}: ${message.code || "unknown"}${detail ? ` | ${detail}` : ""}`);
        reject(new Error(`本地服务启动失败（${message.phase || "startup"}: ${message.code || "unknown"}）${detail ? `\n${detail}` : ""}`));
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
    child.once("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        const detail = lastStderrSummary();
        const err = new Error(`本地服务提前退出（代码 ${formatExitCodeDetail(code, signal)}）${detail ? `\n${detail}` : ""}`);
        err.exitCode = code;
        reject(err);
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
            if (process.platform === "win32" && child.pid) {
              try {
                spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                  windowsHide: true,
                  stdio: "ignore",
                });
              } catch {}
            }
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

module.exports = {
  launchBackend,
  checkHealth,
  tokenHeader,
  isBreakpointExitCode,
  isLegacyWindowsRelease,
  mergeBundledToolPath,
};
