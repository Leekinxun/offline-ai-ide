import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { prepareCodexRuntime, verifyCodexRuntime } from "./prepare-codex-runtime.mjs";
import { assertWin7CompatiblePe } from "../../core-rs/scripts/check-win7-imports.mjs";

const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require("electron-builder");
const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootDir = path.resolve(desktopDir, "..");
const stageDir = path.join(desktopDir, ".stage");
const target = process.argv[2];
const targets = {
  "mac-arm64": { host: "darwin", platform: Platform.MAC, arch: Arch.arm64, electron: "44.4.4", outputs: ["dmg", "zip"] },
  "mac-x64": { host: "darwin", platform: Platform.MAC, arch: Arch.x64, electron: "44.4.4", outputs: ["dmg", "zip"] },
  "win-x64": { host: "win32", platform: Platform.WINDOWS, arch: Arch.x64, electron: "44.4.4", outputs: ["nsis", "zip"] },
  "win7-x64": { host: "win32", platform: Platform.WINDOWS, arch: Arch.x64, electron: "22.3.27", outputs: ["nsis", "zip"] },
};
const selected = targets[target];
if (!selected) throw new Error(`Unknown target: ${target || "(missing)"}`);
const isCross = process.platform !== selected.host;
if (isCross && (selected.platform !== Platform.WINDOWS || target !== "win7-x64")) {
  throw new Error(`${target} must be built on ${selected.host} to prepare native modules`);
}
const targetArch = target.endsWith("x64") ? "x64" : "arm64";
const codexRuntime = target === "win-x64" ? prepareCodexRuntime(targetArch) : undefined;
if (!isCross && process.arch !== targetArch) {
  throw new Error(`${target} must be built on a ${targetArch} host so ripgrep and node-pty match the package architecture`);
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status})`);
}

function npm(args, cwd) {
  if (!process.env.npm_execpath) throw new Error("Run this script through npm so npm_execpath is available");
  run(process.execPath, [process.env.npm_execpath, ...args], cwd);
}

npm(["run", "build"], path.join(rootDir, "backend"));
npm(["run", "build"], path.join(rootDir, "frontend"));
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, "backend"), { recursive: true });
for (const [source, destination] of [
  [path.join(rootDir, "backend", "dist"), path.join(stageDir, "backend", "dist")],
  [path.join(rootDir, "frontend", "dist"), path.join(stageDir, "frontend")],
  [path.join(rootDir, "plugins"), path.join(stageDir, "plugins")],
]) fs.cpSync(source, destination, { recursive: true });
for (const file of ["package.json", "package-lock.json", "bootstrap.cjs"]) {
  fs.copyFileSync(path.join(rootDir, "backend", file), path.join(stageDir, "backend", file));
}
if (codexRuntime) fs.cpSync(codexRuntime, path.join(stageDir, "backend/vendor/codex", `win-${targetArch}`), { recursive: true });
const rustCoreBinName = target.startsWith("win") ? "crownforge-core.exe" : "crownforge-core";
const rustCoreSourceCandidates = [
  process.env.CROWNFORGE_CORE_BIN,
  path.join(rootDir, "backend", "vendor", "core", rustCoreBinName),
].filter(Boolean);
const rustCoreSource = rustCoreSourceCandidates.find((candidate) => fs.existsSync(candidate));
if (!rustCoreSource && !isCross) {
  run(process.execPath, [path.join(rootDir, "core-rs", "scripts", "build-core.mjs"), target], rootDir);
}
const finalRustCoreSource = rustCoreSource || path.join(rootDir, "backend", "vendor", "core", rustCoreBinName);
if (fs.existsSync(finalRustCoreSource)) {
  if (target === "win7-x64" && process.env.CROWNFORGE_SKIP_WIN7_PE_CHECK !== "1") {
    assertWin7CompatiblePe(finalRustCoreSource);
  }
  const stagedCoreDir = path.join(stageDir, "backend", "vendor", "core");
  fs.mkdirSync(stagedCoreDir, { recursive: true });
  fs.copyFileSync(finalRustCoreSource, path.join(stagedCoreDir, rustCoreBinName));
  const remoteCoreDir = path.join(rootDir, "backend", "vendor", "core", "remote");
  if (fs.existsSync(remoteCoreDir)) {
    fs.cpSync(remoteCoreDir, path.join(stagedCoreDir, "remote"), { recursive: true });
  }
}
npm(["ci", "--omit=dev"], path.join(stageDir, "backend"));
function ensureVerifiedArchive({ name, url, sha256 }) {
  const cacheDir = path.join(os.tmpdir(), "crownforge-vendor-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const archive = path.join(cacheDir, name);
  const hashFile = (filePath) => crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  if (!fs.existsSync(archive) || hashFile(archive) !== sha256) {
    const curlCmd = process.platform === "win32" ? "curl.exe" : "curl";
    run(curlCmd, ["--fail", "--location", "--silent", "--show-error", "--output", archive, url], desktopDir);
  }
  const actualHash = hashFile(archive);
  if (actualHash !== sha256) {
    throw new Error(`${name} checksum mismatch (expected ${sha256}, got ${actualHash})`);
  }
  return archive;
}

if (target === "win7-x64") {
  npm(["install", "--omit=dev", "--save-exact", "--ignore-scripts", "@vscode/ripgrep@1.15.9"], path.join(stageDir, "backend"));
  const ripgrepArchive = ensureVerifiedArchive({
    name: "ripgrep-v13.0.0-10-x86_64-pc-windows-msvc.zip",
    url: "https://github.com/microsoft/ripgrep-prebuilt/releases/download/v13.0.0-10/ripgrep-v13.0.0-10-x86_64-pc-windows-msvc.zip",
    sha256: "7b35b95cf3d7f92d8fe087006899617b1b5a6dac4bbed5d4f6ace6f0934799dc",
  });
  const binDir = path.join(stageDir, "backend", "node_modules", "@vscode", "ripgrep", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const tarCmd = process.platform === "win32" ? "tar.exe" : "tar";
  run(tarCmd, ["-xf", ripgrepArchive, "-C", binDir], desktopDir);

  // Bundle MinGit 2.46.2 (64-bit) — the last official Git for Windows release supporting Windows 7.
  const minGitArchive = ensureVerifiedArchive({
    name: "MinGit-2.46.2-64-bit.zip",
    url: "https://github.com/git-for-windows/git/releases/download/v2.46.2.windows.1/MinGit-2.46.2-64-bit.zip",
    sha256: "0dca60869825ceb8b6108be69f0c536174fbca45e11300f2c14c34632d8238ed",
  });
  const gitDir = path.join(stageDir, "backend", "vendor", "git");
  fs.mkdirSync(gitDir, { recursive: true });
  run(tarCmd, ["-xf", minGitArchive, "-C", gitDir], desktopDir);
  const stagedGitExe = path.join(gitDir, "cmd", "git.exe");
  if (!fs.existsSync(stagedGitExe)) {
    throw new Error(`Bundled Windows 7 git.exe is missing: ${stagedGitExe}`);
  }

  // Bundle official Python 3.8.10 (64-bit embeddable) — the last official python.org
  // release with native Windows 7 SP1 support — plus Py38-compatible pip/setuptools/wheel.
  const pythonArchive = ensureVerifiedArchive({
    name: "python-3.8.10-embed-amd64.zip",
    url: "https://www.python.org/ftp/python/3.8.10/python-3.8.10-embed-amd64.zip",
    sha256: "abbe314e9b41603dde0a823b76f5bbbe17b3de3e5ac4ef06b759da5466711271",
  });
  const pythonDir = path.join(stageDir, "backend", "vendor", "python");
  const pythonSitePackages = path.join(pythonDir, "Lib", "site-packages");
  const pythonScriptsDir = path.join(pythonDir, "Scripts");
  fs.mkdirSync(pythonSitePackages, { recursive: true });
  fs.mkdirSync(pythonScriptsDir, { recursive: true });
  run(tarCmd, ["-xf", pythonArchive, "-C", pythonDir], desktopDir);

  const stagedPythonExe = path.join(pythonDir, "python.exe");
  if (!fs.existsSync(stagedPythonExe)) {
    throw new Error(`Bundled Windows 7 python.exe is missing: ${stagedPythonExe}`);
  }
  fs.copyFileSync(stagedPythonExe, path.join(pythonDir, "python3.exe"));
  fs.writeFileSync(
    path.join(pythonDir, "python38._pth"),
    ["python38.zip", ".", "Lib\\site-packages", "import site", ""].join("\r\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(pythonSitePackages, "sitecustomize.py"),
    [
      "import sys",
      "",
      'if "" not in sys.path and not getattr(sys.flags, "isolated", 0):',
      '    sys.path.insert(0, "")',
      "",
    ].join("\r\n"),
    "utf8",
  );

  for (const wheel of [
    {
      name: "pip-25.0.1-py3-none-any.whl",
      url: "https://files.pythonhosted.org/packages/c9/bc/b7db44f5f39f9d0494071bddae6880eb645970366d0a200022a1a93d57f5/pip-25.0.1-py3-none-any.whl",
      sha256: "c46efd13b6aa8279f33f2864459c8ce587ea6a1a59ee20de055868d8f7688f7f",
    },
    {
      name: "setuptools-75.3.0-py3-none-any.whl",
      url: "https://files.pythonhosted.org/packages/90/12/282ee9bce8b58130cb762fbc9beabd531549952cac11fc56add11dcb7ea0/setuptools-75.3.0-py3-none-any.whl",
      sha256: "f2504966861356aa38616760c0f66568e535562374995367b4e69c7143cf6bcd",
    },
    {
      name: "wheel-0.45.1-py3-none-any.whl",
      url: "https://files.pythonhosted.org/packages/0b/2c/87f3254fd8ffd29e4c02732eee68a83a1d3c346ae39bc6822dcbcb697f2b/wheel-0.45.1-py3-none-any.whl",
      sha256: "708e7481cc80179af0e556bbf0cc00b8444c7321e2700b8d8580231d13017248",
    },
  ]) {
    const wheelArchive = ensureVerifiedArchive(wheel);
    run(tarCmd, ["-xf", wheelArchive, "-C", pythonSitePackages], desktopDir);
  }

  const pipShim = '@echo off\r\n"%~dp0..\\python.exe" -m pip %*\r\n';
  for (const shimName of ["pip.cmd", "pip3.cmd", "pip3.8.cmd"]) {
    fs.writeFileSync(path.join(pythonScriptsDir, shimName), pipShim, "utf8");
  }
}
const stagedRipgrepBin = path.join(stageDir, "backend", "node_modules", "@vscode", "ripgrep", "bin", target.startsWith("win") ? "rg.exe" : "rg");
let ripgrepPath = stagedRipgrepBin;
if (!fs.existsSync(ripgrepPath)) {
  const ripgrepModuleUrl = pathToFileURL(path.join(stageDir, "backend", "node_modules", "@vscode", "ripgrep", "lib", "index.js")).href;
  const ripgrepModule = await import(ripgrepModuleUrl);
  ripgrepPath = ripgrepModule.rgPath ?? ripgrepModule.default?.rgPath;
}
if (!ripgrepPath || !fs.existsSync(ripgrepPath)) throw new Error("Staged ripgrep executable is missing");
if (target === "win7-x64") {
  const binaryHash = crypto.createHash("sha256").update(fs.readFileSync(ripgrepPath)).digest("hex");
  if (binaryHash !== "5075519d24e22733aacdddd218c7023fc94c49150397e1eda5c4f6b866c3174e") {
    throw new Error("Windows 7 ripgrep binary checksum mismatch");
  }
}
if (!isCross) {
  const ripgrepProbe = spawnSync(ripgrepPath, ["--version"], { cwd: desktopDir, encoding: "utf8" });
  if (ripgrepProbe.error || ripgrepProbe.status !== 0) throw new Error("Staged ripgrep executable cannot run on the build host");
  if (target === "win7-x64" && !ripgrepProbe.stdout.startsWith("ripgrep 13.0.0")) {
    throw new Error("Windows 7 package requires the pinned ripgrep 13 binary");
  }
  process.stdout.write(ripgrepProbe.stdout);
}

if (target.startsWith("win")) {
  const ptyRoot = path.join(stageDir, "backend", "node_modules", "node-pty");
  const winPrebuildDir = path.join(ptyRoot, "prebuilds", "win32-x64");
  if (!fs.existsSync(winPrebuildDir)) {
    const srcPrebuildDir = path.join(rootDir, "backend", "node_modules", "node-pty", "prebuilds", "win32-x64");
    if (fs.existsSync(srcPrebuildDir)) {
      fs.cpSync(srcPrebuildDir, winPrebuildDir, { recursive: true });
    }
  }
  const ptyBuildDir = path.join(ptyRoot, "build");
  if (fs.existsSync(ptyBuildDir)) {
    fs.rmSync(ptyBuildDir, { recursive: true, force: true });
  }
  // Remove non-matching platform prebuilds, Win10 ConPTY bloat on Win7, and ~28 MB of .pdb symbols.
  const prebuildsRoot = path.join(ptyRoot, "prebuilds");
  if (fs.existsSync(prebuildsRoot)) {
    for (const archDir of fs.readdirSync(prebuildsRoot)) {
      if (archDir !== `win32-${targetArch}`) {
        fs.rmSync(path.join(prebuildsRoot, archDir), { recursive: true, force: true });
      }
    }
  }
  if (target === "win7-x64") {
    // Strip optional native bindings from ssh2/cpu-features so Win7 Electron 22 (Node 16)
    // always runs pure-JS SSH2 + built-in OpenSSL without any native addon load risk.
    fs.rmSync(path.join(stageDir, "backend", "node_modules", "cpu-features"), { recursive: true, force: true });
    fs.rmSync(path.join(stageDir, "backend", "node_modules", "ssh2", "lib", "protocol", "crypto", "build"), { recursive: true, force: true });
    fs.rmSync(path.join(ptyRoot, "third_party"), { recursive: true, force: true });
    fs.rmSync(path.join(winPrebuildDir, "conpty"), { recursive: true, force: true });
    for (const entry of fs.existsSync(winPrebuildDir) ? fs.readdirSync(winPrebuildDir) : []) {
      if (entry.endsWith(".pdb")) {
        fs.rmSync(path.join(winPrebuildDir, entry), { force: true });
      }
    }
  }
}

if (!isCross) {
  const rebuild = path.join(desktopDir, "node_modules", "@electron", "rebuild", "lib", "cli.js");
  run(process.execPath, [rebuild, "-f", "-v", selected.electron, "-m", path.join(stageDir, "backend"), "--arch", targetArch], desktopDir);
}

const config = {
  appId: "com.crownforge.desktop",
  productName: "CrownForge",
  electronVersion: selected.electron,
  asar: true,
  npmRebuild: false,
  directories: { output: path.join(rootDir, "desktop-dist", target) },
  files: ["main.cjs", "backend.cjs", "preload.cjs", "preferences.cjs", "bridge-policy.cjs", "package.json"],
  extraResources: [
    { from: path.join(stageDir, "backend"), to: "backend", filter: ["dist/**/*", "vendor/codex/**/*", "vendor/core/**/*", "vendor/git/**/*", "vendor/python/**/*", "bootstrap.cjs", "package.json", "package-lock.json"] },
    { from: path.join(stageDir, "backend", "node_modules"), to: "backend/node_modules", filter: ["**/*", "!**/.bin/**"] },
    { from: path.join(stageDir, "frontend"), to: "frontend" },
    { from: path.join(stageDir, "plugins"), to: "plugins" },
  ],
  artifactName: target === "win7-x64"
    ? "CrownForge-Win7-${version}-${arch}.${ext}"
    : "CrownForge-${version}-${os}-${arch}.${ext}",
  mac: { category: "public.app-category.developer-tools", icon: path.join(desktopDir, "assets", "icon.icns"), identity: null },
  win: { executableName: "CrownForge", icon: path.join(desktopDir, "assets", "icon.ico") },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: true,
    allowToChangeInstallationDirectory: true,
    deleteAppDataOnUninstall: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: "CrownForge",
    include: path.join(desktopDir, "build", "installer.nsh"),
  },
};
await build({
  projectDir: desktopDir,
  targets: selected.platform.createTarget(selected.outputs, selected.arch),
  config,
  publish: "never",
});

const packageResources = selected.platform === Platform.MAC
  ? path.join(config.directories.output, targetArch === "x64" ? "mac" : "mac-arm64", "CrownForge.app", "Contents", "Resources")
  : path.join(config.directories.output, "win-unpacked", "resources");
for (const relative of [
  "backend/bootstrap.cjs",
  "backend/dist/index.js",
  "backend/node_modules/undici/package.json",
  "backend/node_modules/@vscode/ripgrep/package.json",
  "frontend/index.html",
]) {
  const item = path.join(packageResources, relative);
  if (!fs.existsSync(item)) throw new Error(`Packaged resource is missing: ${item}`);
}
if (target === "win7-x64") {
  const ptyNode = path.join(packageResources, "backend", "node_modules", "node-pty", "prebuilds", "win32-x64", "pty.node");
  if (!fs.existsSync(ptyNode)) throw new Error(`Windows 7 pty.node is missing: ${ptyNode}`);
  const rgExe = path.join(packageResources, "backend", "node_modules", "@vscode", "ripgrep", "bin", "rg.exe");
  if (!fs.existsSync(rgExe)) throw new Error(`Windows 7 rg.exe is missing: ${rgExe}`);
  const gitExe = path.join(packageResources, "backend", "vendor", "git", "cmd", "git.exe");
  if (!fs.existsSync(gitExe)) throw new Error(`Windows 7 bundled git.exe is missing: ${gitExe}`);
  for (const relativePythonFile of [
    "backend/vendor/python/python.exe",
    "backend/vendor/python/python3.exe",
    "backend/vendor/python/python38._pth",
    "backend/vendor/python/Scripts/pip.cmd",
    "backend/vendor/python/Lib/site-packages/pip/__init__.py",
  ]) {
    const item = path.join(packageResources, relativePythonFile);
    if (!fs.existsSync(item)) throw new Error(`Windows 7 bundled Python asset is missing: ${item}`);
  }
}
if (fs.existsSync(finalRustCoreSource)) {
  const packagedCore = path.join(packageResources, "backend", "vendor", "core", rustCoreBinName);
  if (!fs.existsSync(packagedCore)) throw new Error(`Packaged Rust core binary is missing: ${packagedCore}`);
}
if (codexRuntime) verifyCodexRuntime(path.join(packageResources, "backend/vendor/codex", `win-${targetArch}`), targetArch);
for (const name of fs.readdirSync(config.directories.output)) {
  if (![".dmg", ".zip", ".exe"].includes(path.extname(name))) continue;
  const digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(config.directories.output, name))).digest("hex");
  fs.writeFileSync(path.join(config.directories.output, `${name}.sha256`), `${digest}  ${name}\n`);
}
