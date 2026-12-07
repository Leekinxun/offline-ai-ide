import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../config.js";
import { ContextTokenCalibrator, estimateMessageTokens } from "./context.js";
import { getSubprocessPoolSnapshot, runWorkspaceProcess } from "./processSandbox.js";
import {
  createActiveRun,
  getConcurrencySnapshot,
  RunQuotaExceededError,
} from "../chat/runCoordinator.js";
import { AgentRunRecorder } from "../chat/runHistory.js";
import { LiveTranscript } from "../chat/liveTranscript.js";
import { TaskManager } from "./taskManager.js";
import { MessageBus } from "./messageBus.js";
import { TeammateManager } from "./teammateManager.js";
import type { UserSession } from "../auth/sessionManager.js";
import type { OpenAIMessage } from "./types.js";

function makeFakeSession(workspaceDir: string, username: string, token: string): UserSession {
  const taskManager = new TaskManager(workspaceDir);
  const messageBus = new MessageBus(workspaceDir);
  const teammateManager = new TeammateManager(workspaceDir, messageBus, taskManager);
  return {
    token,
    username,
    workspaceDir,
    workspaceRoot: workspaceDir,
    isAdmin: false,
    isolated: false,
    taskManager,
    messageBus,
    teammateManager,
  };
}

test("runCoordinator enforces per-user and global concurrency quotas and releases on finish", (t) => {
  const ws1 = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-quota-1-"));
  const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-quota-2-"));
  const ws3 = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-quota-3-"));
  const prevGlobal = config.maxConcurrentRunsGlobal;
  const prevPerUser = config.maxConcurrentRunsPerUser;
  config.maxConcurrentRunsGlobal = 2;
  config.maxConcurrentRunsPerUser = 1;

  const activeRuns: Array<{ finish: () => void }> = [];
  t.after(() => {
    for (const run of activeRuns) run.finish();
    config.maxConcurrentRunsGlobal = prevGlobal;
    config.maxConcurrentRunsPerUser = prevPerUser;
    fs.rmSync(ws1, { recursive: true, force: true });
    fs.rmSync(ws2, { recursive: true, force: true });
    fs.rmSync(ws3, { recursive: true, force: true });
  });

  const alice1 = makeFakeSession(ws1, "alice", "tok-a1");
  const alice2 = makeFakeSession(ws2, "alice", "tok-a2");
  const bob1 = makeFakeSession(ws2, "bob", "tok-b1");
  const carol1 = makeFakeSession(ws3, "carol", "tok-c1");

  const r1 = createActiveRun({
    session: alice1,
    recorder: new AgentRunRecorder(ws1, "run-1", "conv-1", "ask"),
    queueSteering: async () => ({ ok: true, code: "accepted" }),
  });
  activeRuns.push(r1);

  assert.throws(
    () =>
      createActiveRun({
        session: alice2,
        recorder: new AgentRunRecorder(ws2, "run-2", "conv-2", "ask"),
        queueSteering: async () => ({ ok: true, code: "accepted" }),
      }),
    (error: unknown) =>
      error instanceof RunQuotaExceededError &&
      error.scope === "user" &&
      error.activeCount === 1 &&
      error.limit === 1
  );

  const r2 = createActiveRun({
    session: bob1,
    recorder: new AgentRunRecorder(ws2, "run-3", "conv-3", "ask"),
    queueSteering: async () => ({ ok: true, code: "accepted" }),
  });
  activeRuns.push(r2);
  assert.equal(getConcurrencySnapshot().activeRunsGlobal, 2);

  assert.throws(
    () =>
      createActiveRun({
        session: carol1,
        recorder: new AgentRunRecorder(ws3, "run-4", "conv-4", "ask"),
        queueSteering: async () => ({ ok: true, code: "accepted" }),
      }),
    (error: unknown) =>
      error instanceof RunQuotaExceededError &&
      error.scope === "global" &&
      error.activeCount === 2 &&
      error.limit === 2
  );

  r1.finish();
  const r3 = createActiveRun({
    session: carol1,
    recorder: new AgentRunRecorder(ws3, "run-5", "conv-5", "ask"),
    queueSteering: async () => ({ ok: true, code: "accepted" }),
  });
  activeRuns.push(r3);
  assert.equal(getConcurrencySnapshot().activeRunsGlobal, 2);
});

test("processSandbox semaphore bounds concurrent subprocesses and aborts queued waiters cleanly", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-sem-"));
  const prevLimit = config.maxConcurrentSubprocesses;
  config.maxConcurrentSubprocesses = 1;
  t.after(() => {
    config.maxConcurrentSubprocesses = prevLimit;
    fs.rmSync(ws, { recursive: true, force: true });
  });

  const p1 = runWorkspaceProcess({
    executable: process.execPath,
    args: ["-e", "setTimeout(() => console.log('first'), 180)"],
    cwd: ws,
    networkMode: "inherit",
  });

  const abortController = new AbortController();
  const pAborted = runWorkspaceProcess({
    executable: process.execPath,
    args: ["-e", "console.log('should-not-run')"],
    cwd: ws,
    signal: abortController.signal,
    networkMode: "inherit",
  });

  const p2 = runWorkspaceProcess({
    executable: process.execPath,
    args: ["-e", "console.log('second')"],
    cwd: ws,
    networkMode: "inherit",
  });

  assert.equal(getSubprocessPoolSnapshot().active, 1);
  assert.equal(getSubprocessPoolSnapshot().queued, 2);

  abortController.abort();
  const abortedResult = await pAborted;
  assert.match(abortedResult, /Stopped during process execution/);

  const [out1, out2] = await Promise.all([p1, p2]);
  assert.equal(out1, "first");
  assert.equal(out2, "second");
  assert.deepEqual(getSubprocessPoolSnapshot(), { active: 0, queued: 0, limit: 1 });
});

test("ContextTokenCalibrator calibrates Chinese and dense-code conversations and resets anchor after compaction", () => {
  const calibrator = new ContextTokenCalibrator();
  const baseMessages: OpenAIMessage[] = [
    { role: "user", content: "请帮我分析整个项目的架构设计和性能瓶颈".repeat(40) },
    { role: "assistant", content: "好的，我先检查核心模块和配置信息".repeat(40) },
  ];

  // Before provider observation, falls back to heuristic.
  const initial = calibrator.estimateHistoryTokens(baseMessages);
  assert.equal(initial.source, "heuristic");
  assert.equal(initial.tokens, estimateMessageTokens(baseMessages));

  // Simulate Chinese-heavy prompt where provider reports 60% of byte-based heuristic.
  const heuristicHistory = estimateMessageTokens(baseMessages);
  const staticOverhead = 500;
  const heuristicTotal = heuristicHistory + staticOverhead;
  const actualPrompt = Math.round(heuristicTotal * 0.6);
  calibrator.observe({
    actualPromptTokens: actualPrompt,
    heuristicTotalInputTokens: heuristicTotal,
    heuristicHistoryTokens: heuristicHistory,
    messageCount: baseMessages.length,
  });

  const calibratedSame = calibrator.estimateHistoryTokens(baseMessages);
  assert.equal(calibratedSame.source, "provider_calibrated");
  assert.ok(calibratedSame.tokens < heuristicHistory, `expected ${calibratedSame.tokens} < ${heuristicHistory}`);

  // Appending new message applies calibrated ratio to the delta.
  const nextMessages: OpenAIMessage[] = [
    ...baseMessages,
    { role: "user", content: "补充一条新的测试要求".repeat(20) },
  ];
  const calibratedNext = calibrator.estimateHistoryTokens(nextMessages);
  assert.equal(calibratedNext.source, "provider_calibrated");
  assert.ok(calibratedNext.tokens > calibratedSame.tokens);
  assert.ok(calibratedNext.tokens < estimateMessageTokens(nextMessages));

  // After compaction, invalidateAnchor clears message anchor while keeping learned ratio.
  calibrator.invalidateAnchor();
  const compacted: OpenAIMessage[] = [{ role: "user", content: "Summary" }];
  const afterCompact = calibrator.estimateHistoryTokens(compacted);
  assert.equal(afterCompact.source, "provider_calibrated");
  assert.ok(afterCompact.tokens <= estimateMessageTokens(compacted));
});

test("runWorkspaceProcess streams secret-redacted chunks and LiveTranscript bounds & clears streamingOutput", async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-stream-"));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const chunks: string[] = [];
  const finalOut = await runWorkspaceProcess({
    executable: process.execPath,
    args: [
      "-e",
      "console.log('step-1'); console.log('Authorization: Bearer sk-1234567890abcdefghijklmnop'); setTimeout(() => console.log('step-2'), 180);",
    ],
    cwd: ws,
    networkMode: "inherit",
    onOutputChunk: (chunk) => chunks.push(chunk),
  });

  assert.match(finalOut, /step-1/);
  assert.match(finalOut, /step-2/);
  const joined = chunks.join("");
  assert.match(joined, /step-1/);
  assert.match(joined, /step-2/);
  assert.doesNotMatch(joined, /sk-1234567890abcdefghijklmnop/);

  const transcript = new LiveTranscript();
  transcript.accept({
    type: "tool_call",
    requestId: "req-1",
    toolCallId: "tc-1",
    name: "bash",
    input: { command: "npm test" },
  });
  transcript.accept({
    type: "tool_output",
    requestId: "req-1",
    toolCallId: "tc-1",
    name: "bash",
    content: "A".repeat(12_000),
  });
  transcript.accept({
    type: "tool_output",
    requestId: "req-1",
    toolCallId: "tc-1",
    name: "bash",
    content: "B".repeat(12_000),
  });
  const liveMid = transcript.snapshot([]);
  const midStep = liveMid.messages[0].toolCalls?.[0];
  assert.ok(midStep?.streamingOutput);
  assert.equal(midStep!.streamingOutput!.length, 16_384);
  assert.ok(midStep!.streamingOutput!.endsWith("BBBB"));

  transcript.accept({
    type: "tool_result",
    requestId: "req-1",
    toolCallId: "tc-1",
    name: "bash",
    result: "all tests passed",
  });
  const liveDone = transcript.snapshot([]);
  const doneStep = liveDone.messages[0].toolCalls?.[0];
  assert.equal(doneStep?.result, "all tests passed");
  assert.equal(doneStep?.streamingOutput, undefined);
});
