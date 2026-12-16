import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { RustCoreClient, RustCoreError, resolveRustCoreBinary, rustCoreClient } from "./rustCoreClient.js";
import { filesRouter } from "../routes/files.js";
import { handleFilesWs, shutdownFileWatchStreams } from "../ws/files.js";

function makeTempWorkspace(t: TestContext, tag: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cf-rust-core-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function serveFiles(workspaceDir: string) {
  const app = express();
  app.use(express.json({ limit: "12mb" }));
  app.use((req, _res, next) => {
    (req as any).userSession = {
      workspaceDir,
      username: "tester",
      token: "test-token",
      isolated: false,
    };
    next();
  });
  app.use(filesRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return {
    base: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

test("RustCoreClient spawns crownforge-core, serves lazy listDir/read/write/quickOpen/watch, and shuts down cleanly", async (t) => {
  const bin = resolveRustCoreBinary();
  assert.ok(bin, "expected crownforge-core binary to be built before running backend tests");

  const ws = makeTempWorkspace(t, "client");
  fs.mkdirSync(path.join(ws, "src", "components"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules", "huge-pkg"), { recursive: true });
  fs.writeFileSync(path.join(ws, "src", "components", "FileTree.tsx"), "export const Tree = 1;\n");
  fs.writeFileSync(path.join(ws, "node_modules", "huge-pkg", "index.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(ws, "README.md"), "# CrownForge\n");
  fs.writeFileSync(path.join(ws, "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  if (process.platform !== "win32") {
    fs.symlinkSync(ws, path.join(ws, "loop-link"));
  }

  const client = new RustCoreClient();
  t.after(async () => {
    await client.shutdown();
  });

  const health = await client.health();
  assert.ok(health);
  assert.equal(health.status, "ok");
  assert.equal(health.protocolVersion, 1);

  // Single-level lazy listing skips symlink cycles and keeps dirs sorted first.
  const rootListing = await client.listDir({ workspaceDir: ws, path: "" });
  assert.ok(rootListing);
  assert.deepEqual(
    rootListing.entries.map((e) => e.name),
    ["node_modules", "src", "binary.bin", "README.md"],
  );
  assert.equal(rootListing.entries[1].hasChildren, true);

  // Quick Open finds nested source files and ignores node_modules.
  const qo = await client.quickOpen({ workspaceDir: ws, query: "ftx", limit: 10 });
  assert.ok(qo);
  assert.equal(qo.entries.length, 1);
  assert.equal(qo.entries[0].path, "src/components/FileTree.tsx");

  // Binary file guard returns 415 BINARY_FILE.
  await assert.rejects(
    () => client.readFile({ workspaceDir: ws, path: "binary.bin" }),
    (err: unknown) => err instanceof RustCoreError && err.status === 415 && err.code === "BINARY_FILE",
  );

  // Size guard returns 413 FILE_TOO_LARGE.
  await assert.rejects(
    () => client.readFile({ workspaceDir: ws, path: "README.md", maxBytes: 4 }),
    (err: unknown) => err instanceof RustCoreError && err.status === 413 && err.code === "FILE_TOO_LARGE",
  );

  // Optimistic locking on writeFile.
  const read1 = await client.readFile({ workspaceDir: ws, path: "README.md" });
  assert.ok(read1);
  await assert.rejects(
    () =>
      client.writeFile({
        workspaceDir: ws,
        path: "README.md",
        content: "stale write\n",
        expectedVersion: "0000000000000000000000000000000000000000",
      }),
    (err: unknown) => err instanceof RustCoreError && err.status === 409 && err.code === "VERSION_CONFLICT",
  );

  const sub = await client.watchSubscribe(ws);
  assert.ok(sub);
  const w2 = await client.writeFile({
    workspaceDir: ws,
    path: "README.md",
    content: "# Updated\n",
    expectedVersion: read1.version,
  });
  assert.ok(w2);
  assert.equal(w2.created, false);

  const polled = await client.watchPoll(ws, sub.seq);
  assert.ok(polled);
  assert.equal(polled.changed, true);
  assert.ok(polled.changedFiles.includes("README.md"));

  // Stat batch checks existence without loading full tree.
  const stats = await client.statBatch(ws, ["README.md", "does-not-exist.ts", "src/components/FileTree.tsx"]);
  assert.ok(stats);
  assert.deepEqual(
    stats.entries.map((e) => [e.path, e.exists]),
    [
      ["README.md", true],
      ["does-not-exist.ts", false],
      ["src/components/FileTree.tsx", true],
    ],
  );
});

test("filesRouter /children, /quick-open, /stat-batch, /changes, /read, /write integrate with Rust core", async (t) => {
  const ws = makeTempWorkspace(t, "routes");
  fs.mkdirSync(path.join(ws, "app", "pages"), { recursive: true });
  fs.writeFileSync(path.join(ws, "app", "pages", "Home.tsx"), "export const Home = 1;\n");
  fs.writeFileSync(path.join(ws, "notes.txt"), "initial\n");
  fs.writeFileSync(path.join(ws, "bin.dat"), Buffer.from([1, 2, 0, 4]));

  const server = await serveFiles(ws);
  t.after(async () => {
    await server.close();
    await rustCoreClient.watchUnsubscribe(ws).catch(() => undefined);
  });

  const statusRes = await fetch(`${server.base}/core-status`);
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as { mode: string };
  assert.equal(statusBody.mode, "rust-sidecar");

  const childrenRes = await fetch(`${server.base}/children?path=app`);
  assert.equal(childrenRes.status, 200);
  const childrenBody = (await childrenRes.json()) as { entries: Array<{ name: string; path: string; hasChildren?: boolean }> };
  assert.equal(childrenBody.entries.length, 1);
  assert.equal(childrenBody.entries[0].path, "app/pages");
  assert.equal(childrenBody.entries[0].hasChildren, true);

  const qoRes = await fetch(`${server.base}/quick-open?q=Home`);
  assert.equal(qoRes.status, 200);
  const qoBody = (await qoRes.json()) as { entries: Array<{ path: string }> };
  assert.equal(qoBody.entries[0]?.path, "app/pages/Home.tsx");

  const statRes = await fetch(`${server.base}/stat-batch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ paths: ["notes.txt", "missing.txt"] }),
  });
  assert.equal(statRes.status, 200);
  const statBody = (await statRes.json()) as { entries: Array<{ path: string; exists: boolean }> };
  assert.deepEqual(
    statBody.entries.map((e) => [e.path, e.exists]),
    [
      ["notes.txt", true],
      ["missing.txt", false],
    ],
  );

  const binRes = await fetch(`${server.base}/read?path=bin.dat`);
  assert.equal(binRes.status, 415);

  const readRes = await fetch(`${server.base}/read?path=notes.txt`);
  assert.equal(readRes.status, 200);
  const readBody = (await readRes.json()) as { content: string; version: string };
  assert.equal(readBody.content, "initial\n");

  const poll0Res = await fetch(`${server.base}/changes?sinceSeq=0`);
  assert.equal(poll0Res.status, 200);
  const poll0 = (await poll0Res.json()) as { latestSeq: number; watcherActive: boolean };
  assert.equal(poll0.watcherActive, true);

  const writeRes = await fetch(`${server.base}/write`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "notes.txt",
      content: "updated via rust\n",
      expectedVersion: readBody.version,
    }),
  });
  assert.equal(writeRes.status, 200);

  const poll1Res = await fetch(`${server.base}/changes?sinceSeq=${poll0.latestSeq}`);
  assert.equal(poll1Res.status, 200);
  const poll1 = (await poll1Res.json()) as { changed: boolean; changedFiles: string[] };
  assert.equal(poll1.changed, true);
  assert.ok(poll1.changedFiles.includes("notes.txt"));
});

test("stress: 10,000+ file directory (with node_modules & symlink cycle) + 50 consecutive writes stay fast and bounded", async (t) => {
  const ws = makeTempWorkspace(t, "stress");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(path.join(ws, "node_modules", "massive"), { recursive: true });
  // Create 10,000 files inside node_modules to simulate a heavy workspace.
  for (let i = 0; i < 10_000; i += 1) {
    fs.writeFileSync(path.join(ws, "node_modules", "massive", `f${i}.js`), "0");
  }
  if (process.platform !== "win32") {
    fs.symlinkSync(ws, path.join(ws, "src", "self-loop"));
  }
  fs.writeFileSync(path.join(ws, "src", "entry.ts"), "export const v = 0;\n");

  const t0 = Date.now();
  const rootListing = await rustCoreClient.listDir({ workspaceDir: ws, path: "" });
  const listMs = Date.now() - t0;
  assert.ok(rootListing);
  assert.deepEqual(rootListing.entries.map((e) => e.name), ["node_modules", "src"]);
  assert.ok(listMs < 500, `Expected lazy root listDir to be fast, took ${listMs}ms`);

  const sub = await rustCoreClient.watchSubscribe(ws);
  assert.ok(sub);
  t.after(async () => {
    await rustCoreClient.watchUnsubscribe(ws).catch(() => undefined);
  });

  const writeStart = Date.now();
  for (let i = 0; i < 50; i += 1) {
    const res = await rustCoreClient.writeFile({
      workspaceDir: ws,
      path: `src/gen-${i}.ts`,
      content: `export const generated = ${i};\n`,
      force: true,
    });
    assert.ok(res);
  }
  const writeTotalMs = Date.now() - writeStart;
  assert.ok(writeTotalMs < 5000, `Expected 50 atomic writes < 5000ms, took ${writeTotalMs}ms`);

  const pollStart = Date.now();
  const poll = await rustCoreClient.watchPoll(ws, sub.seq);
  const pollMs = Date.now() - pollStart;
  assert.ok(poll);
  assert.equal(poll.changed, true);
  assert.ok(poll.dirtyDirs.includes("src"));
  assert.ok(pollMs < 200, `Expected O(1) watchPoll < 200ms, took ${pollMs}ms`);
});

test("Win7 PE import checker validates subsystem version and blocks Win10-only DLL/symbol imports", async (t) => {
  const checkerPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../core-rs/scripts/check-win7-imports.mjs",
  );
  const mod = (await import(pathToFileURL(checkerPath).href)) as {
    assertWin7CompatiblePe: (filePath: string) => {
      majorSubsystemVersion: number;
      minorSubsystemVersion: number;
      dllCount: number;
    };
  };
  const { assertWin7CompatiblePe } = mod;
  const dir = makeTempWorkspace(t, "pe-check");

  // Build minimal synthetic PE32+ image with one import descriptor.
  const makeSyntheticPe = (majorSub: number, minorSub: number, dllName: string, symName: string) => {
    const buf = Buffer.alloc(0x600);
    // DOS header
    buf.writeUInt16LE(0x5a4d, 0);
    buf.writeUInt32LE(0x80, 0x3c);
    // PE header at 0x80
    buf.writeUInt32LE(0x00004550, 0x80);
    buf.writeUInt16LE(1, 0x80 + 6); // 1 section
    buf.writeUInt16LE(0xf0, 0x80 + 20); // optional header size
    // Optional header (PE32+) at 0x98
    const opt = 0x98;
    buf.writeUInt16LE(0x20b, opt);
    buf.writeUInt16LE(majorSub, opt + 48);
    buf.writeUInt16LE(minorSub, opt + 50);
    // Data directory[1] = Import Table (RVA 0x2000, size 0x40)
    buf.writeUInt32LE(0x2000, opt + 112 + 8);
    buf.writeUInt32LE(0x40, opt + 112 + 12);
    // Section header at 0x98 + 0xf0 = 0x188: RVA 0x2000 -> file offset 0x200
    const sec = opt + 0xf0;
    buf.writeUInt32LE(0x400, sec + 8);
    buf.writeUInt32LE(0x2000, sec + 12);
    buf.writeUInt32LE(0x400, sec + 16);
    buf.writeUInt32LE(0x200, sec + 20);
    // Import descriptor at file offset 0x200 (RVA 0x2000)
    buf.writeUInt32LE(0x2040, 0x200); // OriginalFirstThunk -> RVA 0x2040
    buf.writeUInt32LE(0x2080, 0x200 + 12); // Name -> RVA 0x2080
    buf.writeUInt32LE(0x2040, 0x200 + 16); // FirstThunk
    // Thunk entry at 0x240 -> Hint/Name at RVA 0x20c0
    buf.writeBigUInt64LE(0x20c0n, 0x240);
    // DLL name at 0x280
    buf.write(`${dllName}\0`, 0x280, "ascii");
    // Hint/Name at 0x2c0
    buf.writeUInt16LE(0, 0x2c0);
    buf.write(`${symName}\0`, 0x2c2, "ascii");
    return buf;
  };

  const okPe = path.join(dir, "win7-ok.exe");
  fs.writeFileSync(okPe, makeSyntheticPe(6, 1, "KERNEL32.dll", "CreateFileW"));
  const info = assertWin7CompatiblePe(okPe);
  assert.equal(info.majorSubsystemVersion, 6);
  assert.equal(info.minorSubsystemVersion, 1);

  const badDllPe = path.join(dir, "win10-dll.exe");
  fs.writeFileSync(badDllPe, makeSyntheticPe(6, 1, "bcryptprimitives.dll", "ProcessPrng"));
  assert.throws(() => assertWin7CompatiblePe(badDllPe), /bcryptprimitives\.dll/);

  const badSubPe = path.join(dir, "win10-sub.exe");
  fs.writeFileSync(badSubPe, makeSyntheticPe(10, 0, "KERNEL32.dll", "GetSystemTimePreciseAsFileTime"));
  assert.throws(() => assertWin7CompatiblePe(badSubPe), /GetSystemTimePreciseAsFileTime/);
});

test("/ws/files pushes real-time workspace_changes to connected clients via Rust watch/wait", async (t) => {
  const wsDir = makeTempWorkspace(t, "ws-push");
  fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(wsDir, "src", "hello.ts"), "export const v = 1;\n");

  const httpServer = createServer();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (socket) => {
    handleFilesWs(socket, {
      workspaceDir: wsDir,
      username: "tester",
      token: "ws-test-token",
      isolated: false,
    } as any);
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  assert(addr && typeof addr === "object");

  const openClients: WebSocket[] = [];
  t.after(async () => {
    for (const c of openClients) {
      try { c.terminate(); } catch { /* ignore */ }
    }
    shutdownFileWatchStreams();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await rustCoreClient.watchUnsubscribe(wsDir).catch(() => undefined);
  });

  const connectClient = () => {
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];
    const client = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/files`);
    openClients.push(client);
    client.on("message", (raw) => {
      const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
      const next = waiters.shift();
      if (next) next(parsed);
      else queue.push(parsed);
    });
    const nextMessage = (timeoutMs = 5000) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        if (queue.length > 0) {
          resolve(queue.shift()!);
          return;
        }
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS frame")), timeoutMs);
        waiters.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    return { client, nextMessage };
  };

  const c1 = connectClient();
  const c2 = connectClient();

  const [ready1, ready2] = await Promise.all([c1.nextMessage(), c2.nextMessage()]);
  assert.equal(ready1.type, "ready");
  assert.equal(ready1.watcherActive, true);
  assert.equal(ready2.type, "ready");
  assert.equal(ready2.watcherActive, true);

  // Trigger a file write via Rust core; both subscribers should receive a push frame.
  const writeRes = await rustCoreClient.writeFile({
    workspaceDir: wsDir,
    path: "src/hello.ts",
    content: "export const v = 2;\n",
    force: true,
  });
  assert.ok(writeRes);

  const [push1, push2] = await Promise.all([c1.nextMessage(), c2.nextMessage()]);
  assert.equal(push1.type, "workspace_changes");
  assert.equal(push1.changed, true);
  assert.equal(push1.watcherActive, true);
  assert.ok(Array.isArray(push1.changedFiles) && push1.changedFiles.includes("src/hello.ts"));
  assert.ok(Array.isArray(push1.dirtyDirs) && push1.dirtyDirs.includes("src"));
  assert.equal(push2.type, "workspace_changes");
  assert.ok(Array.isArray(push2.changedFiles) && push2.changedFiles.includes("src/hello.ts"));

  c1.client.close();
  c2.client.close();
});

test.after(async () => {
  shutdownFileWatchStreams();
  await rustCoreClient.shutdown();
});
