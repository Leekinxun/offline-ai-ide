import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import express from "express";
import ssh2, { type SFTPWrapper } from "ssh2";
import { WebSocket, WebSocketServer } from "ws";
import { SessionManager, setSessionManagerForTests, sessionManager } from "../auth/sessionManager.js";
import { resolveRustCoreBinary } from "../core/rustCoreClient.js";
import { TOOL_DISPATCH } from "../agent/tools.js";
import { buildSystemPrompt } from "../agent/systemPrompt.js";
import { TodoManager } from "../agent/todoManager.js";
import { listFileMutations } from "../files/mutationRegistry.js";
import { filesRouter } from "../routes/files.js";
import { sshRouter } from "../routes/ssh.js";
import { handleFilesWs, shutdownFileWatchStreams } from "../ws/files.js";
import { remoteCoreTunnelManager } from "./remoteCoreTunnel.js";
import { sshConnectionPool } from "./sshConnectionPool.js";

const { Server: SshServer, utils: sshUtils } = ssh2;
const SFTP_STATUS = sshUtils.sftp.STATUS_CODE;
const SFTP_OPEN_MODE = sshUtils.sftp.OPEN_MODE;

function toAttrs(st: fs.Stats) {
  return {
    mode: st.mode,
    uid: st.uid || 0,
    gid: st.gid || 0,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

function generateSshKeyPair(): { privatePem: string; publicKey: ReturnType<typeof sshUtils.parseKey> } {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const parsed = sshUtils.parseKey(privateKey);
  assert(!(parsed instanceof Error) && !Array.isArray(parsed));
  return { privatePem: privateKey, publicKey: parsed };
}

async function startMockSshServer(
  t: TestContext,
  options: {
    remoteRoot: string;
    username: string;
    password: string;
    authorizedPublicKey?: ReturnType<typeof sshUtils.parseKey>;
    hostKeyPem?: string;
  },
) {
  const hostKey = options.hostKeyPem || generateSshKeyPair().privatePem;
  const rootReal = fs.realpathSync(options.remoteRoot);
  const ptyResizes: Array<{ cols: number; rows: number }> = [];

  const mapPath = (reqPath: string): string => {
    if (!reqPath || reqPath === "." || reqPath === "~") return rootReal;
    if (reqPath.startsWith(rootReal)) return reqPath;
    if (reqPath.startsWith("/")) return reqPath;
    return path.join(rootReal, reqPath);
  };

  const activeClients = new Set<{ end: () => void }>();
  const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
    activeClients.add(client);
    client.once("close", () => activeClients.delete(client));
    client.on("error", () => { /* expected when client rejects unverified host key */ });
    client.on("authentication", (ctx) => {
      if (ctx.username !== options.username) {
        ctx.reject();
        return;
      }
      if (ctx.method === "password" && ctx.password === options.password) {
        ctx.accept();
        return;
      }
      if (ctx.method === "publickey" && options.authorizedPublicKey && !(options.authorizedPublicKey instanceof Error) && !Array.isArray(options.authorizedPublicKey)) {
        const expectedPub = options.authorizedPublicKey.getPublicSSH();
        if (ctx.key.data.equals(expectedPub)) {
          if (!ctx.signature) {
            ctx.accept();
            return;
          }
          const ok = options.authorizedPublicKey.verify(ctx.blob!, ctx.signature, ctx.hashAlgo);
          if (ok) {
            ctx.accept();
            return;
          }
        }
      }
      ctx.reject(["password", "publickey"]);
    });

    client.on("ready", () => {
      client.on("tcpip", (acceptTcp, rejectTcp, info) => {
        const upstream = net.connect(info.destPort, info.destIP);
        upstream.once("connect", () => {
          const channel = acceptTcp();
          channel.pipe(upstream);
          upstream.pipe(channel);
          channel.once("close", () => upstream.destroy());
          upstream.once("close", () => channel.destroy());
        });
        upstream.once("error", () => rejectTcp());
      });

      client.on("session", (accept) => {
        const session = accept();

        session.on("pty", (acceptPty, _reject, info) => {
          ptyResizes.push({ cols: info.cols, rows: info.rows });
          acceptPty?.();
        });

        session.on("window-change", (_accept, _reject, info) => {
          ptyResizes.push({ cols: info.cols, rows: info.rows });
        });

        session.on("shell", (acceptShell) => {
          const stream = acceptShell();
          stream.write("MOCK_SSH_SHELL_READY\r\n");
          stream.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf8");
            stream.write(`ECHO:${text}`);
            if (text.includes("exit")) {
              stream.exit(0);
              stream.end();
            }
          });
        });

        session.on("exec", (acceptExec, _reject, info) => {
          const stream = acceptExec();
          if (info.command.includes("uname -s -m")) {
            stream.write("Linux x86_64\n");
            stream.exit(0);
            stream.end();
            return;
          }
          if (info.command.startsWith("mkdir -p ")) {
            const m = info.command.match(/mkdir -p '([^']+)'/);
            if (m) fs.mkdirSync(m[1], { recursive: true });
            stream.exit(0);
            stream.end();
            return;
          }
          if (info.command.includes("--token-env CROWNFORGE_CORE_TOKEN")) {
            const tokMatch = info.command.match(/CROWNFORGE_CORE_TOKEN='([^']+)'\s+'([^']+)'/);
            if (!tokMatch) {
              stream.exit(1);
              stream.end();
              return;
            }
            const [, coreTok, binPath] = tokMatch;
            const child = spawn(binPath, ["--host", "127.0.0.1", "--port", "0", "--token-env", "CROWNFORGE_CORE_TOKEN"], {
              env: { ...process.env, CROWNFORGE_CORE_TOKEN: coreTok },
              stdio: ["pipe", "pipe", "pipe"],
            });
            child.stdout.on("data", (d) => stream.write(d));
            child.stderr.on("data", (d) => stream.stderr.write(d));
            stream.on("data", (d: Buffer) => child.stdin.write(d));
            stream.once("close", () => {
              try { child.stdin.end(); } catch { /* ignore */ }
            });
            stream.once("end", () => {
              try { child.stdin.end(); } catch { /* ignore */ }
            });
            child.once("exit", (code) => {
              try { stream.exit(code ?? 0); } catch { /* ignore */ }
              try { stream.end(); } catch { /* ignore */ }
            });
            return;
          }
          if (info.command.includes("git status")) {
            stream.write("# branch.head main\0");
            stream.exit(0);
            stream.end();
            return;
          }
          if (info.command.includes("find . ")) {
            const relFiles: string[] = [];
            const cwdMatch = info.command.match(/^cd '([^']+)'/);
            const walkRoot = cwdMatch ? cwdMatch[1] : rootReal;
            const walk = (dir: string, prefix: string) => {
              for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
                else if (entry.isFile()) relFiles.push(`./${rel}`);
              }
            };
            if (fs.existsSync(walkRoot)) walk(walkRoot, "");
            stream.write(`${relFiles.join("\n")}\n`);
            stream.exit(0);
            stream.end();
            return;
          }
          if (info.command.includes("grep ")) {
            const cwdMatch = info.command.match(/^cd '([^']+)'/);
            const qMatch = info.command.match(/-- '([^']+)' \./);
            const walkRoot = cwdMatch ? cwdMatch[1] : rootReal;
            const needle = qMatch ? qMatch[1] : "";
            const hits: string[] = [];
            const walk = (dir: string, prefix: string) => {
              for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full, rel);
                else if (entry.isFile()) {
                  const text = fs.readFileSync(full, "utf8");
                  text.split("\n").forEach((line, idx) => {
                    if (needle && line.includes(needle)) hits.push(`./${rel}:${idx + 1}:${line}`);
                  });
                }
              }
            };
            if (fs.existsSync(walkRoot)) walk(walkRoot, "");
            stream.write(hits.length ? `${hits.join("\n")}\n` : "");
            stream.exit(hits.length ? 0 : 1);
            stream.end();
            return;
          }
          stream.write(`EXEC_OK:${info.command}\n`);
          stream.exit(0);
          stream.end();
        });

        session.on("sftp", (acceptSftp) => {
          const sftp = acceptSftp() as SFTPWrapper;
          let nextHandleId = 1;
          const openDirs = new Map<number, { absPath: string; done: boolean }>();
          const openFiles = new Map<number, { fd: number }>();

          const makeHandle = (id: number) => {
            const buf = Buffer.alloc(4);
            buf.writeUInt32BE(id, 0);
            return buf;
          };

          sftp.on("REALPATH", (reqId, reqPath) => {
            try {
              const mapped = mapPath(reqPath);
              const resolved = fs.existsSync(mapped) ? fs.realpathSync(mapped) : path.resolve(mapped);
              const st = fs.existsSync(resolved) ? fs.lstatSync(resolved) : fs.lstatSync(rootReal);
              sftp.name(reqId, [{ filename: resolved, longname: resolved, attrs: toAttrs(st) }]);
            } catch {
              sftp.status(reqId, SFTP_STATUS.NO_SUCH_FILE);
            }
          });

          const handleStat = (reqId: number, reqPath: string, useLstat: boolean) => {
            try {
              const abs = mapPath(reqPath);
              const st = useLstat ? fs.lstatSync(abs) : fs.statSync(abs);
              sftp.attrs(reqId, toAttrs(st));
            } catch {
              sftp.status(reqId, SFTP_STATUS.NO_SUCH_FILE);
            }
          };
          sftp.on("LSTAT", (reqId, reqPath) => handleStat(reqId, reqPath, true));
          sftp.on("STAT", (reqId, reqPath) => handleStat(reqId, reqPath, false));

          sftp.on("OPENDIR", (reqId, reqPath) => {
            try {
              const abs = mapPath(reqPath);
              if (!fs.statSync(abs).isDirectory()) {
                sftp.status(reqId, SFTP_STATUS.FAILURE);
                return;
              }
              const id = nextHandleId++;
              openDirs.set(id, { absPath: abs, done: false });
              sftp.handle(reqId, makeHandle(id));
            } catch {
              sftp.status(reqId, SFTP_STATUS.NO_SUCH_FILE);
            }
          });

          sftp.on("READDIR", (reqId, handle) => {
            const id = handle.readUInt32BE(0);
            const entry = openDirs.get(id);
            if (!entry) {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
              return;
            }
            if (entry.done) {
              sftp.status(reqId, SFTP_STATUS.EOF);
              return;
            }
            entry.done = true;
            try {
              const names = fs.readdirSync(entry.absPath);
              const list = names.map((name) => {
                const st = fs.lstatSync(path.join(entry.absPath, name));
                return { filename: name, longname: name, attrs: toAttrs(st) };
              });
              if (list.length === 0) sftp.status(reqId, SFTP_STATUS.EOF);
              else sftp.name(reqId, list);
            } catch {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
            }
          });

          sftp.on("OPEN", (reqId, filename, flags) => {
            try {
              const abs = mapPath(filename);
              const isWrite = (flags & SFTP_OPEN_MODE.WRITE) !== 0;
              const isCreat = (flags & SFTP_OPEN_MODE.CREAT) !== 0;
              const isTrunc = (flags & SFTP_OPEN_MODE.TRUNC) !== 0;
              const modeStr = isWrite ? (isTrunc || isCreat ? "w" : "r+") : "r";
              const fd = fs.openSync(abs, modeStr);
              const id = nextHandleId++;
              openFiles.set(id, { fd });
              sftp.handle(reqId, makeHandle(id));
            } catch {
              sftp.status(reqId, SFTP_STATUS.NO_SUCH_FILE);
            }
          });

          sftp.on("READ", (reqId, handle, offset, length) => {
            const entry = openFiles.get(handle.readUInt32BE(0));
            if (!entry) {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
              return;
            }
            try {
              const buf = Buffer.alloc(Math.min(length, 65536));
              const n = fs.readSync(entry.fd, buf, 0, buf.length, offset);
              if (n === 0) sftp.status(reqId, SFTP_STATUS.EOF);
              else sftp.data(reqId, buf.subarray(0, n));
            } catch {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
            }
          });

          sftp.on("WRITE", (reqId, handle, offset, data) => {
            const entry = openFiles.get(handle.readUInt32BE(0));
            if (!entry) {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
              return;
            }
            try {
              fs.writeSync(entry.fd, data, 0, data.length, offset);
              sftp.status(reqId, SFTP_STATUS.OK);
            } catch {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
            }
          });

          sftp.on("CLOSE", (reqId, handle) => {
            const id = handle.readUInt32BE(0);
            if (openDirs.delete(id)) {
              sftp.status(reqId, SFTP_STATUS.OK);
              return;
            }
            const file = openFiles.get(id);
            if (file) {
              openFiles.delete(id);
              try { fs.closeSync(file.fd); } catch { /* ignore */ }
              sftp.status(reqId, SFTP_STATUS.OK);
              return;
            }
            sftp.status(reqId, SFTP_STATUS.OK);
          });

          sftp.on("MKDIR", (reqId, reqPath) => {
            try {
              fs.mkdirSync(mapPath(reqPath));
              sftp.status(reqId, SFTP_STATUS.OK);
            } catch {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
            }
          });

          sftp.on("REMOVE", (reqId, reqPath) => {
            try {
              fs.unlinkSync(mapPath(reqPath));
              sftp.status(reqId, SFTP_STATUS.OK);
            } catch {
              sftp.status(reqId, SFTP_STATUS.NO_SUCH_FILE);
            }
          });

          sftp.on("RMDIR", (reqId, reqPath) => {
            try {
              fs.rmdirSync(mapPath(reqPath));
              sftp.status(reqId, SFTP_STATUS.OK);
            } catch {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
            }
          });

          sftp.on("RENAME", (reqId, oldPath, newPath) => {
            try {
              fs.renameSync(mapPath(oldPath), mapPath(newPath));
              sftp.status(reqId, SFTP_STATUS.OK);
            } catch {
              sftp.status(reqId, SFTP_STATUS.FAILURE);
            }
          });

          sftp.on("SETSTAT", (reqId, reqPath, attrs) => {
            try {
              if (attrs.mode !== undefined) fs.chmodSync(mapPath(reqPath), attrs.mode & 0o777);
              sftp.status(reqId, SFTP_STATUS.OK);
            } catch {
              sftp.status(reqId, SFTP_STATUS.OK);
            }
          });
        });
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");

  t.after(async () => {
    for (const c of activeClients) {
      try { c.end(); } catch { /* ignore */ }
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return { port: addr.port, rootReal, ptyResizes, server };
}

test("Remote SSH E2E: TOFU host key trust, password & key auth, SFTP CRUD/conflict/guards, /ws/files push, and SSH PTY", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cf-remote-ssh-e2e-"));
  const storeDir = path.join(tmpRoot, "store");
  const localWs = path.join(tmpRoot, "local-ws");
  const remoteRoot = path.join(tmpRoot, "remote-host");
  const remoteProject = path.join(remoteRoot, "srv", "app");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(localWs, { recursive: true });
  fs.mkdirSync(path.join(remoteProject, "src"), { recursive: true });
  fs.writeFileSync(path.join(remoteProject, "src", "index.ts"), "export const remote = 1;\n");
  fs.writeFileSync(path.join(remoteProject, "README.md"), "# Remote App\n");
  fs.writeFileSync(path.join(remoteProject, "blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  if (process.platform !== "win32") {
    fs.symlinkSync("/etc/hosts", path.join(remoteProject, "escape-link"));
  }

  const clientKey = generateSshKeyPair();
  const clientKeyPath = path.join(tmpRoot, "id_test_rsa");
  fs.writeFileSync(clientKeyPath, clientKey.privatePem, { mode: 0o600 });

  const prevSshStore = process.env.CROWNFORGE_SSH_STORE_DIR;
  const prevTeamStore = process.env.TEAM_STORE_ROOT;
  process.env.CROWNFORGE_SSH_STORE_DIR = storeDir;
  process.env.TEAM_STORE_ROOT = storeDir;

  const usersPath = path.join(storeDir, "users.json");
  fs.writeFileSync(
    usersPath,
    JSON.stringify({
      allowedRoots: [tmpRoot],
      users: [{ username: "admin", password: "test-password", defaultWorkspace: localWs, isAdmin: true }],
    }),
  );

  const prevSessionManager = sessionManager;
  const mgr = new SessionManager(usersPath);
  setSessionManagerForTests(mgr);
  const login = mgr.login("admin", "test-password");
  assert.ok(login);
  const activeSession = mgr.getSession(login.token)!;
  assert.ok(activeSession);

  const sshServer = await startMockSshServer(t, {
    remoteRoot,
    username: "deploy",
    password: "s3cr3t-password",
    authorizedPublicKey: clientKey.publicKey,
  });

  const app = express();
  app.use(express.json({ limit: "12mb" }));
  app.use((req, _res, next) => {
    (req as any).userSession = activeSession;
    next();
  });
  app.use("/api/ssh", sshRouter);
  app.use("/api/files", filesRouter);

  const httpServer = createServer(app);
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws) => handleFilesWs(ws, activeSession));
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const httpAddr = httpServer.address();
  assert(httpAddr && typeof httpAddr === "object");
  const base = `http://127.0.0.1:${httpAddr.port}`;

  t.after(async () => {
    shutdownFileWatchStreams();
    sshConnectionPool.disconnectAll();
    setSessionManagerForTests(prevSessionManager);
    if (prevSshStore === undefined) delete process.env.CROWNFORGE_SSH_STORE_DIR;
    else process.env.CROWNFORGE_SSH_STORE_DIR = prevSshStore;
    if (prevTeamStore === undefined) delete process.env.TEAM_STORE_ROOT;
    else process.env.TEAM_STORE_ROOT = prevTeamStore;
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. First connect fails closed with 409 HOST_KEY_UNVERIFIED (TOFU).
  const unverifiedRes = await fetch(`${base}/api/ssh/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Test Linux",
      host: "127.0.0.1",
      port: sshServer.port,
      username: "deploy",
      authType: "password",
      password: "s3cr3t-password",
      saveProfile: true,
    }),
  });
  assert.equal(unverifiedRes.status, 409);
  const unverifiedBody = (await unverifiedRes.json()) as {
    code: string;
    hostKey: { fingerprintSha256: string; algorithm: string; status: string };
  };
  assert.equal(unverifiedBody.code, "HOST_KEY_UNVERIFIED");
  assert.ok(unverifiedBody.hostKey.fingerprintSha256.startsWith("SHA256:"));

  // Verify saved profile does NOT persist password on disk.
  const rawProfiles = fs.readFileSync(path.join(storeDir, "ssh-profiles.json"), "utf8");
  assert.ok(!rawProfiles.includes("s3cr3t-password"), "SSH password must never be persisted to disk");

  // 2. Wrong password returns 401 even with trusted fingerprint.
  const badAuthRes = await fetch(`${base}/api/ssh/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      host: "127.0.0.1",
      port: sshServer.port,
      username: "deploy",
      authType: "password",
      password: "wrong-password",
      trustFingerprint: unverifiedBody.hostKey.fingerprintSha256,
    }),
  });
  assert.equal(badAuthRes.status, 401);

  // 3. Connect with private key succeeds immediately now that host key is trusted.
  const keyConnectRes = await fetch(`${base}/api/ssh/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      host: "127.0.0.1",
      port: sshServer.port,
      username: "deploy",
      authType: "privateKey",
      privateKeyPath: clientKeyPath,
    }),
  });
  assert.equal(keyConnectRes.status, 200);
  const keyConn = (await keyConnectRes.json()) as { connectionId: string; homeDir: string };
  assert.ok(keyConn.connectionId);

  // 4. Browse remote directory and open remote workspace.
  const remoteProjectReal = fs.realpathSync(remoteProject);
  const browseRes = await fetch(
    `${base}/api/ssh/browse?connectionId=${encodeURIComponent(keyConn.connectionId)}&path=${encodeURIComponent(remoteProjectReal)}`,
  );
  assert.equal(browseRes.status, 200);
  const browseBody = (await browseRes.json()) as { path: string; entries: Array<{ name: string }> };
  assert.equal(browseBody.path, remoteProjectReal);
  assert.deepEqual(browseBody.entries.map((e) => e.name), ["src"]);

  const openRes = await fetch(`${base}/api/ssh/workspace/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      connectionId: keyConn.connectionId,
      remotePath: remoteProjectReal,
    }),
  });
  assert.equal(openRes.status, 200);
  const openBody = (await openRes.json()) as { workspaceDir: string; remoteWorkspace: { remotePath: string } };
  assert.notEqual(openBody.workspaceDir, fs.realpathSync(localWs));
  assert.equal(openBody.remoteWorkspace.remotePath, remoteProjectReal);
  // Ensure remote folder stays completely clean (no .history/.crewforge created remotely).
  assert.equal(fs.existsSync(path.join(remoteProjectReal, ".history")), false);

  // 5. Core status, lazy children listing, guards (binary, symlink, traversal).
  const statusRes = await fetch(`${base}/api/files/core-status`);
  const statusBody = (await statusRes.json()) as { mode: string; connected: boolean };
  assert.equal(statusBody.mode, "remote-ssh-sftp");
  assert.equal(statusBody.connected, true);

  const childrenRes = await fetch(`${base}/api/files/children`);
  assert.equal(childrenRes.status, 200);
  const childrenBody = (await childrenRes.json()) as { entries: Array<{ name: string; type: string }> };
  assert.deepEqual(
    childrenBody.entries.map((e) => e.name),
    ["src", "blob.bin", "README.md"],
  );

  const binRes = await fetch(`${base}/api/files/read?path=blob.bin`);
  assert.equal(binRes.status, 415);

  if (process.platform !== "win32") {
    const symRes = await fetch(`${base}/api/files/read?path=escape-link`);
    assert.equal(symRes.status, 403);
  }

  const travRes = await fetch(`${base}/api/files/read?path=../../etc/passwd`);
  assert.equal(travRes.status, 403);

  // 6. Read, optimistic-locked write (409 on stale version, 200 on valid version), and /ws/files live push!
  const wsClient = new WebSocket(`ws://127.0.0.1:${httpAddr.port}/ws/files`);
  const wsFrames: Array<Record<string, unknown>> = [];
  const wsWaiters: Array<(msg: Record<string, unknown>) => void> = [];
  wsClient.on("message", (raw) => {
    const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
    const w = wsWaiters.shift();
    if (w) w(parsed);
    else wsFrames.push(parsed);
  });
  const nextWs = () =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (wsFrames.length > 0) return resolve(wsFrames.shift()!);
      const timer = setTimeout(() => reject(new Error("WS frame timeout")), 4000);
      wsWaiters.push((m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });

  const readyFrame = await nextWs();
  assert.equal(readyFrame.type, "ready");
  assert.equal(readyFrame.watcherActive, true);
  assert.equal(readyFrame.remote, true);

  const readRes = await fetch(`${base}/api/files/read?path=README.md`);
  assert.equal(readRes.status, 200);
  const readBody = (await readRes.json()) as { content: string; version: string };
  assert.equal(readBody.content, "# Remote App\n");

  const staleRes = await fetch(`${base}/api/files/write`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "README.md",
      content: "stale\n",
      expectedVersion: "0000000000000000000000000000000000000000",
    }),
  });
  assert.equal(staleRes.status, 409);

  const writeRes = await fetch(`${base}/api/files/write`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "README.md",
      content: "# Updated Remotely\n",
      expectedVersion: readBody.version,
    }),
  });
  assert.equal(writeRes.status, 200);
  assert.equal(fs.readFileSync(path.join(remoteProjectReal, "README.md"), "utf8"), "# Updated Remotely\n");

  const pushFrame = await nextWs();
  assert.equal(pushFrame.type, "workspace_changes");
  assert.ok(Array.isArray(pushFrame.changedFiles) && pushFrame.changedFiles.includes("README.md"));
  wsClient.close();

  // 7. Create, rename, copy, delete remote entries.
  const createRes = await fetch(`${base}/api/files/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: "src/newFile.ts", is_directory: false }),
  });
  assert.equal(createRes.status, 200);
  assert.equal(fs.existsSync(path.join(remoteProjectReal, "src", "newFile.ts")), true);

  const renameRes = await fetch(`${base}/api/files/rename`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ old_path: "src/newFile.ts", new_path: "src/renamed.ts" }),
  });
  assert.equal(renameRes.status, 200);
  assert.equal(fs.existsSync(path.join(remoteProjectReal, "src", "renamed.ts")), true);

  const delRes = await fetch(`${base}/api/files/delete?path=src/renamed.ts`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal(fs.existsSync(path.join(remoteProjectReal, "src", "renamed.ts")), false);

  // 8. Real SSH PTY terminal (write, resize, receive echo, exit).
  const pty = sshConnectionPool.openPtyShell(keyConn.connectionId, {
    cwd: remoteProjectReal,
    cols: 100,
    rows: 30,
  });
  let ptyOut = "";
  const ptyEchoReady = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`PTY timeout, got: ${ptyOut}`)), 4000);
    pty.onData((chunk) => {
      ptyOut += chunk;
      if (ptyOut.includes("ECHO:hello-remote")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  pty.resize(120, 40);
  pty.write("hello-remote\n");
  await ptyEchoReady;
  assert.ok(ptyOut.includes("MOCK_SSH_SHELL_READY"));
  assert.ok(sshServer.ptyResizes.some((r) => r.cols === 120 && r.rows === 40));
  pty.terminate();

  // 9. Return to local workspace & disconnect SSH cleanly.
  const localRes = await fetch(`${base}/api/ssh/workspace/local`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ disconnect: true }),
  });
  assert.equal(localRes.status, 200);
  const localBody = (await localRes.json()) as { workspaceDir: string; remoteWorkspace: null };
  assert.equal(localBody.workspaceDir, fs.realpathSync(localWs));
  assert.equal(localBody.remoteWorkspace, null);
  assert.equal(sshConnectionPool.isConnected(keyConn.connectionId), false);
});

test("Remote SSH rejects MITM when a previously trusted host rotates its host key", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cf-remote-ssh-mitm-"));
  const prevSshStore = process.env.CROWNFORGE_SSH_STORE_DIR;
  process.env.CROWNFORGE_SSH_STORE_DIR = tmpRoot;
  t.after(() => {
    sshConnectionPool.disconnectAll();
    if (prevSshStore === undefined) delete process.env.CROWNFORGE_SSH_STORE_DIR;
    else process.env.CROWNFORGE_SSH_STORE_DIR = prevSshStore;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const s1 = await startMockSshServer(t, { remoteRoot: tmpRoot, username: "u", password: "p" });
  const port = s1.port;

  let firstFp = "";
  await assert.rejects(
    () =>
      sshConnectionPool.connect("tester", {
        host: "127.0.0.1",
        port,
        username: "u",
        authType: "password",
        password: "p",
      }),
    (err: any) => {
      assert.equal(err.code, "HOST_KEY_UNVERIFIED");
      firstFp = err.hostKey.fingerprintSha256;
      return true;
    },
  );

  // Trust host key from s1.
  const ok = await sshConnectionPool.connect("tester", {
    host: "127.0.0.1",
    port,
    username: "u",
    authType: "password",
    password: "p",
    trustFingerprint: firstFp,
  });
  sshConnectionPool.disconnect(ok.connectionId);
  await new Promise<void>((resolve) => s1.server.close(() => resolve()));

  // Start second server with a DIFFERENT host key on the exact same port -> must reject HOST_KEY_MISMATCH!
  const s2Key = generateSshKeyPair().privatePem;
  const s2 = new SshServer({ hostKeys: [s2Key] }, (client) => {
    client.on("error", () => { /* expected when client rejects mismatched host key */ });
    client.on("authentication", (ctx) => ctx.accept());
  });
  await new Promise<void>((resolve) => s2.listen(port, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => s2.close(() => resolve()));
  });

  await assert.rejects(
    () =>
      sshConnectionPool.connect("tester", {
        host: "127.0.0.1",
        port,
        username: "u",
        authType: "password",
        password: "p",
      }),
    (err: any) => err.code === "HOST_KEY_MISMATCH" && err.hostKey?.expectedFingerprintSha256 === firstFp,
  );
});

test("AI Agent tools operate on remote SSH workspace (list, find, search, read, edit, write, rename, bash, policy)", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cf-remote-agent-"));
  const storeDir = path.join(tmpRoot, "store");
  const shadowDir = path.join(tmpRoot, "shadow");
  const remoteRoot = path.join(tmpRoot, "remote-host");
  const remoteProject = path.join(remoteRoot, "srv", "svc");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(shadowDir, { recursive: true });
  fs.mkdirSync(path.join(remoteProject, "src"), { recursive: true });
  fs.writeFileSync(path.join(remoteProject, "src", "app.ts"), "export function greet() {\n  return 'hello';\n}\n");
  fs.writeFileSync(path.join(remoteProject, ".env"), "SECRET_KEY=do-not-read\n");

  const prevSshStore = process.env.CROWNFORGE_SSH_STORE_DIR;
  process.env.CROWNFORGE_SSH_STORE_DIR = storeDir;
  const sshServer = await startMockSshServer(t, { remoteRoot, username: "dev", password: "pw" });

  let fp = "";
  await assert.rejects(
    () => sshConnectionPool.connect("dev", { host: "127.0.0.1", port: sshServer.port, username: "dev", authType: "password", password: "pw" }),
    (err: any) => { fp = err.hostKey.fingerprintSha256; return err.code === "HOST_KEY_UNVERIFIED"; },
  );
  const conn = await sshConnectionPool.connect("dev", {
    host: "127.0.0.1",
    port: sshServer.port,
    username: "dev",
    authType: "password",
    password: "pw",
    trustFingerprint: fp,
  });

  t.after(() => {
    sshConnectionPool.disconnectAll();
    if (prevSshStore === undefined) delete process.env.CROWNFORGE_SSH_STORE_DIR;
    else process.env.CROWNFORGE_SSH_STORE_DIR = prevSshStore;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const remoteProjectReal = fs.realpathSync(remoteProject);
  const remoteTarget = {
    kind: "ssh" as const,
    profileId: "p-agent",
    connectionId: conn.connectionId,
    host: "127.0.0.1",
    port: sshServer.port,
    username: "dev",
    remotePath: remoteProjectReal,
    label: `dev@127.0.0.1:${remoteProjectReal}`,
    accelerated: false,
  };

  // System prompt clearly marks remote Linux SSH workspace (not local Windows sandbox).
  const prompt = buildSystemPrompt(shadowDir, "", { remoteWorkspace: remoteTarget });
  assert.ok(prompt.includes("Remote SSH Workspace: dev@127.0.0.1"));
  assert.ok(prompt.includes(remoteProjectReal));

  const streamedChunks: string[] = [];
  const ctx: any = {
    workspaceDir: shadowDir,
    remoteWorkspace: remoteTarget,
    vllmApiUrl: "http://127.0.0.1:8000/v1",
    vllmApiKey: "",
    modelName: "test",
    actorName: "dev",
    runId: "run-remote-1",
    requestId: "req-remote-1",
    mode: "code",
    todoManager: new TodoManager(),
    taskManager: {} as any,
    messageBus: {} as any,
    teammateManager: {} as any,
    onToolOutput: (chunk: string) => streamedChunks.push(chunk),
  };

  // list_directory & find_files & search_files exclude .env
  const listed = JSON.parse((await TOOL_DISPATCH.list_directory({ path: "." }, ctx)) as string);
  assert.deepEqual(listed.entries.map((e: any) => e.path), ["src"]);

  const found = JSON.parse((await TOOL_DISPATCH.find_files({ pattern: "**/*.ts" }, ctx)) as string);
  assert.deepEqual(found.results, ["src/app.ts"]);

  const searched = JSON.parse((await TOOL_DISPATCH.search_files({ query: "greet" }, ctx)) as string);
  assert.equal(searched.results[0]?.path, "src/app.ts");

  // .env is blocked by context policy even remotely
  const envRead = (await TOOL_DISPATCH.read_file({ path: ".env" }, ctx)) as string;
  assert.match(envRead, /Error:/);

  // read_file -> edit_file -> writes remotely AND records local shadow mutation for Diff/Undo
  const readOut = JSON.parse((await TOOL_DISPATCH.read_file({ path: "src/app.ts" }, ctx)) as string);
  assert.ok(readOut.content.includes("return 'hello'"));
  assert.ok(readOut.version);

  const editRes = (await TOOL_DISPATCH.edit_file(
    { path: "src/app.ts", old_text: "return 'hello';", new_text: "return 'remote-ok';" },
    ctx,
  )) as { output: string; fileUpdate?: { path: string; content: string } };
  assert.ok(editRes.output.includes("Edited src/app.ts (remote)"));
  assert.ok(fs.readFileSync(path.join(remoteProjectReal, "src", "app.ts"), "utf8").includes("remote-ok"));
  const mutations = listFileMutations(shadowDir);
  assert.ok(mutations.some((m) => m.path === "src/app.ts" && m.source === "assistant_tool"));

  // write_file + rename_file remotely
  const writeRes = (await TOOL_DISPATCH.write_file(
    { path: "src/helper.ts", content: "export const h = 42;\n" },
    ctx,
  )) as { output: string };
  assert.ok(writeRes.output.includes("Wrote"));
  await TOOL_DISPATCH.read_file({ path: "src/helper.ts" }, ctx);
  const renameRes = (await TOOL_DISPATCH.rename_file(
    { source_path: "src/helper.ts", target_path: "src/util.ts" },
    ctx,
  )) as { output: string };
  assert.ok(renameRes.output.includes('"renamed":true'));
  assert.equal(fs.existsSync(path.join(remoteProjectReal, "src", "util.ts")), true);

  // bash runs remotely via SSH exec & streams output, while dangerous commands stay blocked!
  const bashOk = (await TOOL_DISPATCH.bash({ command: "ls -la" }, ctx)) as string;
  assert.ok(bashOk.includes("EXEC_OK:"));
  assert.ok(streamedChunks.join("").includes("EXEC_OK:"));

  const bashBlocked = (await TOOL_DISPATCH.bash({ command: "rm -rf /" }, ctx)) as string;
  assert.match(bashBlocked, /blocked by workspace policy/i);
  sshConnectionPool.disconnect(conn.connectionId);
});

test("Phase 3 remote crownforge-core acceleration runs real Rust daemon over SSH direct-tcpip tunnel and exits cleanly on disconnect", async (t) => {
  const localRustCore = resolveRustCoreBinary();
  assert.ok(localRustCore, "expected host crownforge-core binary to exist");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cf-remote-accel-"));
  const storeDir = path.join(tmpRoot, "store");
  const remoteRoot = path.join(tmpRoot, "remote-host");
  const remoteProject = path.join(remoteRoot, "repo");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(path.join(remoteProject, "src"), { recursive: true });
  fs.writeFileSync(path.join(remoteProject, "src", "engine.ts"), "export const accelerated = true;\n");

  const prevSshStore = process.env.CROWNFORGE_SSH_STORE_DIR;
  const prevRemoteBin = process.env.CROWNFORGE_REMOTE_CORE_BIN_X86_64;
  process.env.CROWNFORGE_SSH_STORE_DIR = storeDir;
  process.env.CROWNFORGE_REMOTE_CORE_BIN_X86_64 = localRustCore;

  const sshServer = await startMockSshServer(t, { remoteRoot, username: "ops", password: "pw" });

  let fp = "";
  await assert.rejects(
    () => sshConnectionPool.connect("ops", { host: "127.0.0.1", port: sshServer.port, username: "ops", authType: "password", password: "pw" }),
    (err: any) => { fp = err.hostKey.fingerprintSha256; return err.code === "HOST_KEY_UNVERIFIED"; },
  );
  const conn = await sshConnectionPool.connect("ops", {
    host: "127.0.0.1",
    port: sshServer.port,
    username: "ops",
    authType: "password",
    password: "pw",
    trustFingerprint: fp,
  });

  t.after(() => {
    remoteCoreTunnelManager.closeAll();
    sshConnectionPool.disconnectAll();
    if (prevSshStore === undefined) delete process.env.CROWNFORGE_SSH_STORE_DIR;
    else process.env.CROWNFORGE_SSH_STORE_DIR = prevSshStore;
    if (prevRemoteBin === undefined) delete process.env.CROWNFORGE_REMOTE_CORE_BIN_X86_64;
    else process.env.CROWNFORGE_REMOTE_CORE_BIN_X86_64 = prevRemoteBin;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const accel = await remoteCoreTunnelManager.ensureAccelerated(conn.connectionId);
  assert.equal(accel.accelerated, true, `expected acceleration, got reason=${accel.reason}`);
  assert.equal(accel.arch, "x86_64");
  assert.ok((accel.remotePort || 0) > 0);

  const coreClient = remoteCoreTunnelManager.getClient(conn.connectionId);
  assert.ok(coreClient);

  const remoteProjectReal = fs.realpathSync(remoteProject);
  const listing = await coreClient.listDir(remoteProjectReal, "");
  assert.deepEqual(listing.entries.map((e) => e.name), ["src"]);

  const search = await coreClient.searchContent(remoteProjectReal, { query: "accelerated" });
  assert.equal(search.results.length, 1);
  assert.equal(search.results[0].path, "src/engine.ts");

  const read = await coreClient.readFile(remoteProjectReal, "src/engine.ts");
  assert.ok(read.content.includes("accelerated = true"));

  // Disconnecting SSH closes the exec channel -> stdin EOF cleanly terminates remote daemon.
  sshConnectionPool.disconnect(conn.connectionId);
  assert.equal(remoteCoreTunnelManager.getClient(conn.connectionId), undefined);
  await new Promise((resolve) => setTimeout(resolve, 250));
});
