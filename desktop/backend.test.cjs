const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { checkHealth, isBreakpointExitCode, isLegacyWindowsRelease, launchBackend, mergeBundledToolPath, tokenHeader } = require("./backend.cjs");

test("tokenHeader matches CrownForge bootstrap header contract", () => {
  assert.equal(tokenHeader, "X-CrownForge-Desktop-Bootstrap");
});

test("checkHealth verifies 200 OK from health endpoint", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const origin = `http://127.0.0.1:${server.address().port}`;
  await assert.doesNotReject(() => checkHealth(origin));
});

test("checkHealth rejects non-200 responses", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(503);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const origin = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(() => checkHealth(origin), /健康检查失败/);
});

test("launchBackend includes stderr summary and forwards logs on early exit", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "crownforge-backend-test-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const scriptPath = path.join(tempDir, "fail-bootstrap.cjs");
  fs.writeFileSync(scriptPath, 'console.error("BOOM_WIN7_DIAGNOSTIC"); process.exit(2);\n', "utf8");

  const logs = [];
  const handle = launchBackend({
    bootstrapPath: scriptPath,
    dataDir: tempDir,
    workspaceDir: tempDir,
    usersPath: path.join(tempDir, "users.json"),
    appSettingsPath: path.join(tempDir, "app-settings.json"),
    pluginsDir: tempDir,
    staticDir: tempDir,
    onLog: (line) => logs.push(line),
    startupTimeoutMs: 5000,
  });

  await assert.rejects(handle.ready, /BOOM_WIN7_DIAGNOSTIC/);
  await handle.exited;
  assert.ok(logs.some((line) => line.includes("BOOM_WIN7_DIAGNOSTIC")));
});

test("mergeBundledToolPath prepends MinGit and appends bundled Python as fallback", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "crownforge-gitpath-test-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const gitCmdDir = path.join(tempDir, "vendor", "git", "cmd");
  const pythonDir = path.join(tempDir, "vendor", "python");
  const pythonScriptsDir = path.join(pythonDir, "Scripts");
  fs.mkdirSync(gitCmdDir, { recursive: true });
  fs.mkdirSync(pythonScriptsDir, { recursive: true });
  const gitExe = path.join(gitCmdDir, "git.exe");
  const pythonExe = path.join(pythonDir, "python.exe");
  fs.writeFileSync(gitExe, "stub", "utf8");
  fs.writeFileSync(pythonExe, "stub", "utf8");

  const env = { Path: "/system/python/bin" };
  mergeBundledToolPath(env, path.join(tempDir, "bootstrap.cjs"));
  assert.equal(env.CROWNFORGE_BUNDLED_GIT, gitExe);
  assert.equal(env.CROWNFORGE_BUNDLED_PYTHON, pythonExe);
  const segments = env.Path.split(path.delimiter);
  assert.equal(segments[0], gitCmdDir);
  assert.equal(segments[1], "/system/python/bin");
  assert.equal(segments[2], pythonDir);
  assert.equal(segments[3], pythonScriptsDir);
  assert.equal(env.PATH, undefined);
});

test("isBreakpointExitCode recognizes Windows 0x80000003 signed and unsigned forms", () => {
  assert.equal(isBreakpointExitCode(2147483651), true);
  assert.equal(isBreakpointExitCode(-2147483645), true);
  assert.equal(isBreakpointExitCode(0x80000003), true);
  assert.equal(isBreakpointExitCode(1), false);
});

test("isLegacyWindowsRelease identifies Windows 7/8/8.1 kernels only", () => {
  assert.equal(isLegacyWindowsRelease("win32", "6.1.7601"), true);
  assert.equal(isLegacyWindowsRelease("win32", "6.3.9600"), true);
  assert.equal(isLegacyWindowsRelease("win32", "10.0.19045"), false);
  assert.equal(isLegacyWindowsRelease("darwin", "6.1.7601"), false);
});

test("NSIS seamless in-place upgrade script stops background processes and preserves user data", () => {
  const installerNsh = fs.readFileSync(path.join(__dirname, "build", "installer.nsh"), "utf8");
  assert.match(installerNsh, /!macro customInit/);
  assert.match(installerNsh, /!macro customUnInit/);
  assert.match(installerNsh, /!macro customUnInstallCheck\b/);
  assert.match(installerNsh, /crownforge-core\.exe/);
  assert.match(installerNsh, /CrownForge\.exe/);

  const packageMjs = fs.readFileSync(path.join(__dirname, "scripts", "package.mjs"), "utf8");
  assert.match(packageMjs, /deleteAppDataOnUninstall:\s*false/);
  assert.match(packageMjs, /installer\.nsh/);
});
