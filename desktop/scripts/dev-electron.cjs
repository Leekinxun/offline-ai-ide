const { execFileSync, spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { constants } = require("node:os");
const path = require("node:path");

const desktop = path.resolve(__dirname, "..");
const repo = path.dirname(desktop);

function start() {
  const npm = process.env.npm_execpath || "npm";

  let electron;
  try {
    electron = require("electron");
    if (!existsSync(electron)) throw new Error("Electron binary missing");
  } catch {
    try {
      electron = require(path.join(desktop, "node_modules", "electron"));
      if (!existsSync(electron)) throw new Error("Electron binary missing");
    } catch {
      throw new Error("Electron 依赖未安装完成，请运行 npm install --prefix desktop");
    }
  }

  console.log("正在构建前端资源 (frontend)…");
  execFileSync(process.execPath, [npm, "--prefix", "frontend", "run", "build"], {
    cwd: repo,
    stdio: "inherit",
  });

  console.log("正在构建后端代码 (backend)…");
  execFileSync(process.execPath, [npm, "--prefix", "backend", "run", "build"], {
    cwd: repo,
    stdio: "inherit",
  });

  console.log("正在启动 CrownForge Electron 桌面端调试…");
  const child = spawn(electron, [desktop, ...process.argv.slice(2)], {
    cwd: desktop,
    env: {
      ...process.env,
      NODE_ENV: "development",
      CREWFORGE_DEV_ELECTRON: "1",
    },
    stdio: "inherit",
  });

  process.once("SIGINT", () => child.kill("SIGINT"));
  process.once("SIGTERM", () => child.kill("SIGTERM"));
  child.once("error", (error) => {
    console.error(`无法启动 Electron：${error.message}`);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = code ?? 128 + (constants.signals[signal] ?? 0);
  });
}

try {
  start();
} catch (error) {
  console.error(error.message);
  process.exitCode = error.status || 1;
}
