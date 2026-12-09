"use strict";

const fs = require("node:fs");
const path = require("node:path");

function writeBootLog(message) {
  const logPath = process.env.CROWNFORGE_STARTUP_LOG;
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [bootstrap] ${String(message)}\n`, "utf8");
  } catch {
    // Logging must never prevent backend startup.
  }
}

function prependBundledToolsToPath() {
  const existingDirs = (dirs) => dirs.filter((dir) => {
    try {
      return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
  const prependDirs = existingDirs([
    path.join(__dirname, "vendor", "git", "cmd"),
    path.join(__dirname, "node_modules", "@vscode", "ripgrep", "bin"),
  ]);
  const appendDirs = existingDirs([
    path.join(__dirname, "vendor", "python"),
    path.join(__dirname, "vendor", "python", "Scripts"),
  ]);
  if (prependDirs.length === 0 && appendDirs.length === 0) return;

  const gitExe = path.join(__dirname, "vendor", "git", "cmd", "git.exe");
  if (fs.existsSync(gitExe)) {
    process.env.CROWNFORGE_BUNDLED_GIT = gitExe;
  }
  const pythonExe = path.join(__dirname, "vendor", "python", "python.exe");
  if (fs.existsSync(pythonExe)) {
    process.env.CROWNFORGE_BUNDLED_PYTHON = pythonExe;
  }

  const currentPath = process.env.PATH || process.env.Path || "";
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
    process.env.PATH = parts.join(path.delimiter);
  }
  writeBootLog(`bundled-tools: prepend=[${prependDirs.join(", ")}] append=[${appendDirs.join(", ")}]`);
}

process.on("warning", (warning) => {
  const detail = warning && (warning.stack || warning.message) ? String(warning.stack || warning.message) : String(warning);
  writeBootLog(`warning: ${detail}`);
});

process.on("unhandledRejection", (reason) => {
  const detail = reason && (reason.stack || reason.message) ? String(reason.stack || reason.message) : String(reason);
  writeBootLog(`unhandledRejection: ${detail}`);
  console.error(`[CrewForge] Unhandled rejection: ${detail}`);
});

const TRANSIENT_IO_ERROR_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECONNABORTED",
  "ECANCELED",
  "ERR_IPC_CHANNEL_CLOSED",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
]);

process.on("uncaughtException", (error) => {
  const code = error && typeof error === "object" ? error.code : undefined;
  const detail = error && (error.stack || error.message) ? String(error.stack || error.message) : String(error);
  writeBootLog(`uncaughtException(code=${code || "none"}): ${detail}`);
  console.error(`[CrewForge] Uncaught exception: ${detail}`);
  if (typeof code === "string" && TRANSIENT_IO_ERROR_CODES.has(code)) {
    // Transient socket/pipe resets on Windows must not terminate the local IDE backend.
    return;
  }
  // Flush and exit cleanly with code 1 instead of crashing silently.
  process.exit(1);
});

function fail(error) {
  const code = error && ["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED", "ERR_INVALID_PACKAGE_CONFIG", "ERR_UNKNOWN_FILE_EXTENSION", "EACCES"].includes(error.code)
    ? error.code
    : "STARTUP_FAILED";
  const detail = error && (error.stack || error.message) ? String(error.stack || error.message) : String(error || "");
  writeBootLog(`fail(${code}): ${detail}`);
  console.error(`CrewForge backend failed to load (${code}): ${detail}`);
  if (typeof process.send === "function") {
    try {
      process.send({
        type: "error",
        phase: "bootstrap",
        code,
        message: error && error.message ? String(error.message).slice(0, 300) : undefined,
      }, () => process.exit(1));
      return;
    } catch { /* The host already disconnected. */ }
  }
  process.exit(1);
}

try {
  writeBootLog(`entry: pid=${process.pid} node=${process.version} arch=${process.arch} cwd=${process.cwd()}`);
  prependBundledToolsToPath();

  // Electron 22 embeds Node 16, which lacks some Web APIs used by the backend.
  // Install one matching set before loading any ES modules that might capture them.
  const { serialize, deserialize } = require("node:v8");
  const { pathToFileURL } = require("node:url");

  const webApis = ["fetch", "Headers", "Request", "Response", "FormData"];
  if (webApis.some((name) => typeof globalThis[name] !== "function")) {
    const undici = require("undici");
    for (const name of webApis) {
      if (typeof globalThis[name] !== "function") globalThis[name] = undici[name];
    }
  }
  if (typeof globalThis.structuredClone !== "function") {
    globalThis.structuredClone = (value) => deserialize(serialize(value));
  }
  if (typeof globalThis.DOMException !== "function") {
    // Node 16 has a native DOMException for abort reasons but does not expose
    // its constructor globally. Reuse it so AbortError keeps its standard code.
    const probe = new AbortController();
    probe.abort();
    const NativeDOMException = probe.signal.reason?.constructor;
    globalThis.DOMException = typeof NativeDOMException === "function"
      ? NativeDOMException
      : class DOMException extends Error {
          constructor(message = "", name = "Error") {
            super(message);
            this.name = name;
            this.code = name === "AbortError" ? 20 : 0;
          }
        };
  }
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.prototype.throwIfAborted !== "function") {
    AbortSignal.prototype.throwIfAborted = function throwIfAborted() {
      if (this.aborted) {
        throw this.reason !== undefined
          ? this.reason
          : new globalThis.DOMException("The operation was aborted", "AbortError");
      }
    };
  }
  if (typeof AbortSignal.timeout !== "function") {
    AbortSignal.timeout = (ms) => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      }, ms);
      timer.unref?.();
      return controller.signal;
    };
  }
  if (typeof AbortSignal.any !== "function") {
    const owners = new WeakMap();
    const finalizer = new FinalizationRegistry((cleanup) => cleanup());
    const makeCleanup = (listeners, token) => () => {
      for (const [signal, listener] of listeners) signal.removeEventListener("abort", listener);
      listeners.length = 0;
      finalizer.unregister(token);
    };
    const makeListener = (signal, controllerRef, cleanup) => () => {
      controllerRef.deref()?.abort(signal.reason);
      cleanup();
    };
    AbortSignal.any = (signals) => {
      const sources = [...signals];
      if (sources.some((signal) => !(signal instanceof AbortSignal))) {
        throw new TypeError("AbortSignal.any expects AbortSignal values");
      }
      const controller = new AbortController();
      const listeners = [];
      const token = {};
      const cleanup = makeCleanup(listeners, token);
      const controllerRef = new WeakRef(controller);
      owners.set(controller.signal, controller);
      finalizer.register(controller.signal, cleanup, token);
      for (const signal of sources) {
        if (signal.aborted) {
          controller.abort(signal.reason);
          cleanup();
          break;
        }
        const listener = makeListener(signal, controllerRef, cleanup);
        signal.addEventListener("abort", listener, { once: true });
        listeners.push([signal, listener]);
      }
      return controller.signal;
    };
  }

  writeBootLog("polyfills-ready: importing dist/index.js");
  const entryUrl = pathToFileURL(path.join(__dirname, "dist", "index.js")).href;
  import(entryUrl).catch(fail);
} catch (error) {
  fail(error);
}
