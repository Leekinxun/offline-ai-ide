#!/usr/bin/env node
/**
 * Builds the `crownforge-core` Rust sidecar binary for the requested target.
 * Usage: node core-rs/scripts/build-core.mjs [host|mac-arm64|mac-x64|win-x64|win7-x64] [--debug]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertWin7CompatiblePe } from "./check-win7-imports.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const coreRsDir = path.resolve(scriptDir, "..");
const rootDir = path.resolve(coreRsDir, "..");

const args = process.argv.slice(2);
const targetName = args.find((a) => !a.startsWith("-")) || "host";
const isDebug = args.includes("--debug");
const profile = isDebug ? "debug" : "release";

const TARGET_MAP = {
  "mac-arm64": { rustTarget: "aarch64-apple-darwin", bin: "crownforge-core" },
  "mac-x64": { rustTarget: "x86_64-apple-darwin", bin: "crownforge-core" },
  "linux-x64": { rustTarget: "x86_64-unknown-linux-musl", bin: "crownforge-core", remoteDest: "crownforge-core-linux-x86_64" },
  "linux-arm64": { rustTarget: "aarch64-unknown-linux-musl", bin: "crownforge-core", remoteDest: "crownforge-core-linux-aarch64" },
  "win-x64": { rustTarget: "x86_64-pc-windows-msvc", bin: "crownforge-core.exe" },
  "win7-x64": {
    rustTarget: process.env.CROWNFORGE_WIN7_RUST_TARGET || "x86_64-pc-windows-msvc",
    bin: "crownforge-core.exe",
    win7: true,
  },
};

function runCargo(cargoArgs, extraEnv = {}) {
  const result = spawnSync("cargo", cargoArgs, {
    cwd: coreRsDir,
    env: { ...process.env, ...extraEnv },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`cargo ${cargoArgs.join(" ")} failed with exit code ${result.status}`);
  }
}

let outputBinPath;
if (targetName === "host") {
  const cargoArgs = ["build", "-p", "core-daemon"];
  if (!isDebug) cargoArgs.push("--release");
  runCargo(cargoArgs);
  const binName = process.platform === "win32" ? "crownforge-core.exe" : "crownforge-core";
  outputBinPath = path.join(coreRsDir, "target", profile, binName);
} else {
  const spec = TARGET_MAP[targetName];
  if (!spec) {
    throw new Error(`Unknown target "${targetName}". Expected one of: host, ${Object.keys(TARGET_MAP).join(", ")}`);
  }
  const cargoArgs = ["build", "-p", "core-daemon", "--target", spec.rustTarget];
  if (!isDebug) cargoArgs.push("--release");
  const extraEnv = {};

  if (spec.win7) {
    cargoArgs.push("--features", "win7");
    if (spec.rustTarget.includes("win7")) {
      cargoArgs.unshift("+nightly");
      cargoArgs.push("-Z", "build-std=std,panic_abort");
    } else if (!process.env.CROWNFORGE_WIN7_THUNKS_DIR) {
      console.warn(
        "[build-core] Building win7-x64 with standard MSVC target without CROWNFORGE_WIN7_THUNKS_DIR; " +
        "set CROWNFORGE_WIN7_THUNKS_DIR (containing YY_Thunks_for_Win7.obj) or CROWNFORGE_WIN7_RUST_TARGET=x86_64-win7-windows-msvc for Win7 SP1 compatibility."
      );
    }
    const existingFlags = process.env.RUSTFLAGS || "";
    extraEnv.RUSTFLAGS = `${existingFlags} -C target-feature=+crt-static`.trim();
  } else if (targetName === "win-x64") {
    const existingFlags = process.env.RUSTFLAGS || "";
    extraEnv.RUSTFLAGS = `${existingFlags} -C target-feature=+crt-static`.trim();
  }

  runCargo(cargoArgs, extraEnv);
  outputBinPath = path.join(coreRsDir, "target", spec.rustTarget, profile, spec.bin);

  if (spec.win7 && fs.existsSync(outputBinPath) && process.env.CROWNFORGE_SKIP_WIN7_PE_CHECK !== "1") {
    assertWin7CompatiblePe(outputBinPath);
  }
}

if (!fs.existsSync(outputBinPath)) {
  throw new Error(`Expected built binary not found at ${outputBinPath}`);
}

const remoteSpec = TARGET_MAP[targetName];
const vendorCoreDir = remoteSpec?.remoteDest
  ? path.join(rootDir, "backend", "vendor", "core", "remote")
  : path.join(rootDir, "backend", "vendor", "core");
fs.mkdirSync(vendorCoreDir, { recursive: true });
const destBin = path.join(vendorCoreDir, remoteSpec?.remoteDest || path.basename(outputBinPath));
fs.copyFileSync(outputBinPath, destBin);
if (process.platform !== "win32") {
  fs.chmodSync(destBin, 0o755);
}
console.log(`[build-core] Built and staged ${destBin} (${(fs.statSync(destBin).size / (1024 * 1024)).toFixed(2)} MB)`);
