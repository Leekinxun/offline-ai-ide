import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { BoundedOutputBuffer, truncateHeadTail } from "./outputTruncation.js";
import { callChatCompletion, readChatCompletionResponse } from "./llm.js";
import { ProviderRequestError } from "./providerErrors.js";
import { ToolLoopGuard } from "./toolLoopGuard.js";
import {
  __windowsNativeSandboxForTests,
  ensureWindowsNativeSandboxReady,
  prepareLegacyWindowsCompatProcess,
  prepareWindowsNativeProcess,
  probeWindowsNativeSandbox,
  setWindowsNativeSandboxTestHooks,
} from "./windowsNativeSandbox.js";
import { windowsInspectionInvocation } from "./windowsShell.js";
import { runAgentLoop } from "./loop.js";
import type { UserSession } from "../auth/sessionManager.js";
import { TaskManager } from "./taskManager.js";
import { MessageBus } from "./messageBus.js";
import { TeammateManager } from "./teammateManager.js";
import { getContextIndexAdapter, registerContextIndexAdapter } from "./contextManifestIndex.js";
import { updateContextPreferences } from "./contextManifestStore.js";
import type { CodexSandboxRpcClient } from "./codexSandboxClient.js";

function createTestSession(workspaceDir: string): UserSession {
  const taskManager = new TaskManager(workspaceDir);
  const messageBus = new MessageBus(workspaceDir);
  return {
    token: `opt-test-${Math.random()}`,
    username: "opt-tester",
    workspaceDir,
    workspaceRoot: workspaceDir,
    isAdmin: true,
    isolated: false,
    taskManager,
    messageBus,
    teammateManager: new TeammateManager(workspaceDir, messageBus, taskManager),
  };
}

test("BoundedOutputBuffer and truncateHeadTail preserve both head and trailing error summary", () => {
  const text = `HEADER_START\n${"x".repeat(5000)}\nFINAL_ERROR: Assertion failed at line 42`;
  const truncated = truncateHeadTail(text, 400);
  assert.ok(truncated.length <= 400);
  assert.match(truncated, /^HEADER_START/);
  assert.match(truncated, /FINAL_ERROR: Assertion failed at line 42$/);
  assert.match(truncated, /truncated \d+ chars/);

  const buf = new BoundedOutputBuffer(400);
  buf.append(Buffer.from("BUILD_START\n"));
  for (let i = 0; i < 40; i += 1) {
    buf.append(Buffer.from(`noise line ${i}: ${"a".repeat(80)}\n`));
  }
  buf.append(Buffer.from("TAIL_STACK_TRACE: TypeError at index.ts:99\n"));
  const rendered = buf.toString();
  assert.ok(rendered.length <= 400);
  assert.match(rendered, /^BUILD_START/);
  assert.match(rendered, /TAIL_STACK_TRACE: TypeError at index\.ts:99/);
});

test("SSE reader preserves earlier terminal finish_reason when trailing usage chunk emits null", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n'));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":null}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}\n\n'));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  const response = new Response(stream, { headers: { "content-type": "text/event-stream" } });
  const result = await readChatCompletionResponse(response);
  assert.equal(result.choices[0].finish_reason, "stop");
  assert.equal(result.usage?.total_tokens, 14);
});

test("SSE reader aborts stalled streams with ProviderRequestError(timeout)", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never enqueue or close to simulate a hung upstream stream.
    },
  });
  const response = new Response(stream, { headers: { "content-type": "text/event-stream" } });
  await assert.rejects(
    () => readChatCompletionResponse(response, { streamIdleTimeoutMs: 40 }),
    (error: unknown) => error instanceof ProviderRequestError && error.code === "timeout" && error.retryable === true
  );
});

test("callChatCompletion includes stream_options.include_usage when requested", async (t) => {
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    return Response.json({ choices: [] });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  await callChatCompletion({
    apiUrl: "http://provider.test/v1",
    model: "test-model",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 128,
    stream: true,
    includeUsage: true,
  });
  assert.deepEqual(capturedBody.stream_options, { include_usage: true });
});

test("ToolLoopGuard detects 2-step oscillation cycles and allows legitimate process_poll streaks", () => {
  const guard = new ToolLoopGuard(3, 4);
  const actions: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    actions.push(guard.inspect("edit_file", { path: "a.ts", old_text: "x", new_text: "y" }).action);
    actions.push(guard.inspect("read_file", { path: "a.ts" }).action);
  }
  assert.deepEqual(actions, ["allow", "allow", "allow", "allow", "allow", "warn", "warn", "block"]);

  const pollGuard = new ToolLoopGuard(3, 4);
  for (let i = 0; i < 8; i += 1) {
    assert.equal(pollGuard.inspect("process_poll", { session_id: "proc-1" }).action, "allow");
  }
});

test("Windows 7 legacy detection reports unsupported sandbox, emits PS 2.0 syntax, and supports explicit compat executor", async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-win7-opt-")));
  const powershell = path.join(root, "powershell.exe");
  fs.writeFileSync(powershell, "ps2-fixture");
  setWindowsNativeSandboxTestHooks({
    platform: "win32",
    arch: "x64",
    osRelease: "6.1.7601",
    powershellExecutable: powershell,
    env: {
      CREWFORGE_DESKTOP: "1",
      CROWNFORGE_WINDOWS_WIN7_COMPAT_SHELL: "1",
      SYSTEMROOT: "C:\\Windows",
      OPENAI_API_KEY: "must-not-leak",
      CROWNFORGE_DESKTOP_BOOTSTRAP_TOKEN: "must-not-leak",
    },
  });
  t.after(() => {
    setWindowsNativeSandboxTestHooks(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cap = await probeWindowsNativeSandbox();
  assert.equal(cap.available, false);
  assert.equal(cap.status, "unsupported");
  assert.equal(cap.reasonCode, "legacy_windows_unsupported");

  const psSource = __windowsNativeSandboxForTests.scriptSource("Write-Output 'ok'");
  assert.match(psSource, /New-Object System\.Text\.UTF8Encoding\(\$false\)/);
  assert.doesNotMatch(psSource, /::new\(/);

  const catCmd = windowsInspectionInvocation("cat", ["note.txt"], root);
  assert.match(catCmd.args.at(-1)!, /Out-String/);
  assert.doesNotMatch(catCmd.args.at(-1)!, /-Raw/);

  const tailCmd = windowsInspectionInvocation("tail", ["-n", "5", "note.txt"], root);
  assert.match(tailCmd.args.at(-1)!, /Select-Object -Last 5/);
  assert.doesNotMatch(tailCmd.args.at(-1)!, /-Tail/);

  const prepared = prepareLegacyWindowsCompatProcess({
    executable: powershell,
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "Write-Output 'win7'"],
    cwd: root,
    filesystem: { workspaceDir: root, readPaths: ["."], writePaths: ["."] },
  });
  try {
    assert.equal(prepared.executable, powershell);
    assert.equal(prepared.args.at(-2), "-File");
    const scriptFile = prepared.args.at(-1)!;
    assert.ok(fs.existsSync(scriptFile));
    assert.match(fs.readFileSync(scriptFile, "utf8"), /New-Object System\.Text\.UTF8Encoding\(\$false\)/);
    assert.equal(prepared.env.OPENAI_API_KEY, undefined);
    assert.equal(prepared.env.CROWNFORGE_DESKTOP_BOOTSTRAP_TOKEN, undefined);
  } finally {
    prepared.cleanup();
  }
});

test("ensureWindowsNativeSandboxReady reuses verified readiness without respawning RPC and tolerates deep node_modules", async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-win-cache-")));
  const workspace = path.join(root, "workspace");
  const backendRoot = path.join(root, "app", "backend");
  const runtimeRoot = path.join(backendRoot, "vendor", "codex", "win-x64");
  const stateHome = path.join(root, "private", "codex-native-sandbox");
  const powershell = path.join(root, "Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const privateFile = path.join(root, "private", "private-config.json");
  fs.mkdirSync(path.join(workspace, "node_modules", "pkg-a", "nested", "deep"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "node_modules", ".env"), "SECRET=1");
  fs.mkdirSync(path.dirname(privateFile), { recursive: true });
  fs.writeFileSync(privateFile, "fixture");
  fs.mkdirSync(path.dirname(powershell), { recursive: true });
  fs.writeFileSync(powershell, "fixture");
  const files: Record<string, string> = {};
  for (const relative of __windowsNativeSandboxForTests.REQUIRED_FILES) {
    const file = path.join(runtimeRoot, ...relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `fixture:${relative}`);
    files[relative] = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  fs.writeFileSync(
    path.join(runtimeRoot, __windowsNativeSandboxForTests.MANIFEST_NAME),
    JSON.stringify({ schemaVersion: 1, runtimeVersion: "0.160.0", platform: "win32", arch: "x64", files })
  );
  fs.mkdirSync(stateHome, { recursive: true });
  fs.writeFileSync(path.join(stateHome, "config.toml"), __windowsNativeSandboxForTests.baseConfig("elevated"));

  let rpcSpawns = 0;
  setWindowsNativeSandboxTestHooks({
    platform: "win32",
    arch: "x64",
    osRelease: "10.0.22631",
    backendRoot,
    runtimeRoot,
    stateHome,
    privateFiles: [privateFile],
    powershellExecutable: powershell,
    sandboxMode: "elevated",
    env: { SystemRoot: path.join(root, "Windows"), USERPROFILE: path.join(root, "user"), PATH: path.dirname(powershell) },
    clientFactory: () => {
      rpcSpawns += 1;
      return {
        initialize: async () => {},
        call: async () => ({ status: "ready" }),
        waitForNotification: async () => ({ mode: "elevated", success: true }),
        close: () => {},
      } satisfies CodexSandboxRpcClient;
    },
  });
  t.after(() => {
    setWindowsNativeSandboxTestHooks(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.equal((await ensureWindowsNativeSandboxReady()).available, true);
  assert.equal((await ensureWindowsNativeSandboxReady()).available, true);
  assert.equal(rpcSpawns, 1, "second execution readiness check should reuse verified state without respawning codex RPC");

  const prepared = prepareWindowsNativeProcess({
    executable: powershell,
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "Write-Output 'ok'"],
    cwd: workspace,
    networkMode: "deny",
    filesystem: { workspaceDir: workspace, readPaths: ["."], writePaths: ["."] },
  });
  try {
    const profileName = prepared.args[prepared.args.indexOf("-p") + 1];
    const profileText = fs.readFileSync(path.join(stateHome, `${profileName}.config.toml`), "utf8");
    assert.ok(profileText.includes(".env"), "top-level secret inside node_modules is still denied");
  } finally {
    prepared.cleanup();
  }
});

test("loop keeps static systemPrompt across turns, caches retrieval, runs read tools in parallel, and preserves streamed text", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-loop-opt-"));
  fs.writeFileSync(path.join(root, "a.txt"), "ALPHA_CONTENT\n", "utf8");
  fs.writeFileSync(path.join(root, "b.txt"), "BETA_CONTENT\n", "utf8");
  fs.writeFileSync(path.join(root, "pinned.txt"), "PINNED_CONTENT\n", "utf8");
  updateContextPreferences(root, "conv-opt", {
    expectedVersion: 0,
    pins: [{ path: "pinned.txt" }],
  });

  const actualAdapter = getContextIndexAdapter();
  let retrieveCalls = 0;
  const restoreAdapter = registerContextIndexAdapter({
    ...actualAdapter,
    retrieve: async (workspaceDir, input) => {
      retrieveCalls += 1;
      return actualAdapter.retrieve(workspaceDir, input);
    },
  });

  const capturedRequests: Array<{ messages: Array<{ role: string; content?: string | null; tool_call_id?: string }> }> = [];
  const originalFetch = globalThis.fetch;
  let turn = 0;
  const encoder = new TextEncoder();
  globalThis.fetch = async (_url, init) => {
    capturedRequests.push(JSON.parse(String(init?.body || "{}")));
    turn += 1;
    if (turn === 1) {
      const sse = [
        'data: {"choices":[{"delta":{"content":"Inspecting files..."},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}},{"index":1,"id":"c2","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"b.txt\\"}"}},{"index":2,"id":"c3","type":"function","function":{"name":"TodoWrite","arguments":"{\\"items\\":[{\\"content\\":\\"Inspect files\\",\\"status\\":\\"in_progress\\",\\"activeForm\\":\\"Inspecting files\\"}]}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        "data: [DONE]\n\n",
      ].join("");
      return new Response(new ReadableStream({ start(c) { c.enqueue(encoder.encode(sse)); c.close(); } }), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    const sse = [
      'data: {"choices":[{"delta":{"content":" All checked!"},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    return new Response(new ReadableStream({ start(c) { c.enqueue(encoder.encode(sse)); c.close(); } }), {
      headers: { "content-type": "text/event-stream" },
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    restoreAdapter();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const persisted = await runAgentLoop(
    { readyState: WebSocket.OPEN, send() {} } as unknown as WebSocket,
    "Check a.txt and b.txt",
    "req-opt-1",
    createTestSession(root),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      isStopped: () => false,
      createAbortSignal: () => undefined,
      mode: "code",
      modelName: "test-model",
      conversationId: "conv-opt",
    }
  );

  assert.equal(capturedRequests.length, 2);
  // 1. Static systemPrompt prefix stays identical across turns even after TodoWrite mutated todo state!
  assert.equal(capturedRequests[0].messages[0].role, "system");
  assert.equal(capturedRequests[1].messages[0].role, "system");
  assert.equal(capturedRequests[0].messages[0].content, capturedRequests[1].messages[0].content);
  // 2. Dynamic todo state was delivered via <runtime_state>, NOT mutated into systemPrompt.
  assert.ok(capturedRequests[1].messages.some((m) => typeof m.content === "string" && m.content.includes("<runtime_state") && m.content.includes("Inspect files")));
  // 3. Retrieval was cached across consecutive tool-only turns when nothing changed.
  assert.equal(retrieveCalls, 1);
  // 4. Repository context was NOT appended after role:"tool".
  assert.equal(capturedRequests[1].messages.at(-1)?.role, "tool");
  // 5. Parallel read_file calls preserved deterministic tool_call_id order (c1, c2, c3).
  const toolIds = capturedRequests[1].messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  assert.deepEqual(toolIds, ["c1", "c2", "c3"]);
  // 6. Streamed content from turn 1 and turn 2 was preserved rather than overwritten.
  assert.equal(persisted[0].content, "Inspecting files... All checked!");
});

test("loop flushes in-progress assistant turn cleanly when WebSocket closes mid-run", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-loop-wsclose-"));
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n", "utf8");
  const originalFetch = globalThis.fetch;
  const ws = { readyState: WebSocket.OPEN as number, send() {} };
  let flushedContent = "";
  globalThis.fetch = async () => {
    // Simulate WebSocket dropping after the first tool-call turn completes.
    ws.readyState = WebSocket.CLOSED;
    return Response.json({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "Working on it",
          tool_calls: [{ id: "tc-ws", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
        },
      }],
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });
  await runAgentLoop(
    ws as unknown as WebSocket,
    "hello",
    "req-ws-closed",
    createTestSession(root),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async (msg) => { flushedContent = msg.content; },
    {
      isStopped: () => false,
      createAbortSignal: () => undefined,
      mode: "ask",
      modelName: "test-model",
    }
  );
  assert.equal(flushedContent, "Working on it");
});
