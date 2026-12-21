import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { config } from "../config.js";
import { isAgentTerminalEmitted, runAgentLoop, type AgentLoopControl } from "./loop.js";
import { MessageBus } from "./messageBus.js";
import { TaskManager } from "./taskManager.js";
import { TeammateManager } from "./teammateManager.js";
import { AgentRunRecorder } from "../chat/runHistory.js";
import type { PersistedChatMessage } from "../chat/history.js";
import type { UserSession } from "../auth/sessionManager.js";
import type { OpenAIMessage, WsServerMessage } from "./types.js";
import { TOOL_DISPATCH, type ToolHandler } from "./tools.js";
import { ToolCallJournal } from "./toolCallJournal.js";
import { registerAgentHooks } from "./agentHooks.js";

type LoopControl = NonNullable<AgentLoopControl>;
type PendingTurns = Parameters<typeof runAgentLoop>[7];

interface Fixture {
  root: string;
  session: UserSession;
  events: WsServerMessage[];
  bodies: string[];
  runCounter: number;
  persisted: PersistedChatMessage[];
}

function fixture(t: test.TestContext): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-loop-orchestration-"));
  const previousFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const name of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) {
    fs.writeFileSync(path.join(root, name), name);
  }
  const taskManager = new TaskManager(root);
  const messageBus = new MessageBus(root);
  const session: UserSession = {
    token: "orchestration-token",
    username: "tester",
    workspaceDir: root,
    workspaceRoot: root,
    isAdmin: false,
    isolated: false,
    taskManager,
    messageBus,
    teammateManager: new TeammateManager(root, messageBus, taskManager),
  };
  return { root, session, events: [], bodies: [], runCounter: 0, persisted: [] };
}

function toolMessage(...calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): OpenAIMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: calls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })),
  };
}

function stopMessage(content = "done"): OpenAIMessage {
  return { role: "assistant", content };
}

function mockModel(
  f: Fixture,
  turns: OpenAIMessage[] | ((call: number, body: string, init?: RequestInit) => OpenAIMessage | Promise<OpenAIMessage>),
): () => number {
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/models")) {
      return Response.json({ data: [{ id: "test-model", max_output_tokens: 1024 }] });
    }
    calls += 1;
    const body = String(init?.body || "");
    f.bodies.push(body);
    const message = typeof turns === "function" ? await turns(calls, body, init) : turns[calls - 1] || stopMessage();
    return Response.json({
      choices: [{ finish_reason: message.tool_calls?.length ? "tool_calls" : "stop", message }],
    });
  };
  return () => calls;
}

function overrideTool(t: test.TestContext, name: string, handler: ToolHandler): void {
  const previous = TOOL_DISPATCH[name];
  TOOL_DISPATCH[name] = handler;
  t.after(() => {
    if (previous) TOOL_DISPATCH[name] = previous;
    else delete TOOL_DISPATCH[name];
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function execute(
  f: Fixture,
  options: {
    mode?: "ask" | "code";
    isStopped?: () => boolean;
    createAbortSignal?: () => AbortSignal | undefined;
    consumePendingUserMessages?: PendingTurns;
    subscribeSteering?: LoopControl["subscribeSteering"];
    hasPendingSteering?: LoopControl["hasPendingSteering"];
    requestToolApproval?: LoopControl["requestToolApproval"];
    onAssistantTurnComplete?: (message: PersistedChatMessage, requestId: string) => Promise<void> | void;
  } = {},
) {
  const recorder = new AgentRunRecorder(
    f.root,
    `run-${++f.runCounter}`,
    `conversation-${f.runCounter}`,
    options.mode || "ask",
    undefined,
    undefined,
    undefined,
    "test-model",
  );
  await recorder.start();
  const result = await runAgentLoop(
    { readyState: WebSocket.OPEN, send() {} } as unknown as WebSocket,
    "Run the orchestration fixture",
    "request-1",
    f.session,
    undefined,
    undefined,
    (event) => f.events.push(event),
    options.consumePendingUserMessages,
    undefined,
    async (message, requestId) => {
      f.persisted.push(structuredClone(message));
      await options.onAssistantTurnComplete?.(message, requestId);
    },
    {
      mode: options.mode || "ask",
      modelName: "test-model",
      conversationId: recorder.conversationId,
      runRecorder: recorder,
      isStopped: options.isStopped || (() => false),
      createAbortSignal: options.createAbortSignal || (() => undefined),
      subscribeSteering: options.subscribeSteering,
      hasPendingSteering: options.hasPendingSteering,
      requestToolApproval: options.requestToolApproval || (async () => "allow_once"),
    },
  );
  return { result, recorder };
}

function lifecycle(events: WsServerMessage[]): string[] {
  return events.flatMap((event) => {
    if (event.type === "tool_call") return [`start:${event.toolCallId}`];
    if (event.type === "tool_result") return [`result:${event.toolCallId}`];
    return [];
  });
}

test("parallel tools overlap while starts, results, and history commit in call order", async (t) => {
  const f = fixture(t);
  let active = 0;
  let maxActive = 0;
  const execution: string[] = [];
  overrideTool(t, "read_file", async (args) => {
    const name = String(args.path);
    active += 1;
    maxActive = Math.max(maxActive, active);
    execution.push(`start:${name}`);
    await delay(name === "a.txt" ? 40 : 5);
    execution.push(`end:${name}`);
    active -= 1;
    return `read:${name}`;
  });
  mockModel(f, [
    toolMessage(
      { id: "read-a", name: "read_file", args: { path: "a.txt" } },
      { id: "read-b", name: "read_file", args: { path: "b.txt" } },
    ),
    stopMessage(),
  ]);

  await execute(f);

  assert.equal(maxActive, 2);
  assert.ok(execution.indexOf("end:b.txt") < execution.indexOf("end:a.txt"));
  assert.deepEqual(lifecycle(f.events), ["start:read-a", "start:read-b", "result:read-a", "result:read-b"]);
  const secondRequest = JSON.parse(f.bodies[1]) as { messages: Array<{ role: string; tool_call_id?: string }> };
  assert.deepEqual(
    secondRequest.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id),
    ["read-a", "read-b"],
  );
  assert.deepEqual(
    new ToolCallJournal(f.root).list({ requestId: "request-1" }).map((entry) => entry.state),
    ["completed", "completed"],
  );
});

test("sequential tool definitions form barriers between parallel batches", async (t) => {
  const f = fixture(t);
  const execution: string[] = [];
  let activeReads = 0;
  let maxActiveReads = 0;
  overrideTool(t, "read_file", async (args) => {
    const name = String(args.path);
    activeReads += 1;
    maxActiveReads = Math.max(maxActiveReads, activeReads);
    execution.push(`start:${name}`);
    await delay(name === "a.txt" ? 20 : 5);
    execution.push(`end:${name}`);
    activeReads -= 1;
    return `read:${name}`;
  });
  overrideTool(t, "TodoWrite", async () => {
    execution.push("start:barrier");
    await delay(10);
    execution.push("end:barrier");
    return "todo updated";
  });
  mockModel(f, [
    toolMessage(
      { id: "read-a", name: "read_file", args: { path: "a.txt" } },
      { id: "read-b", name: "read_file", args: { path: "b.txt" } },
      { id: "barrier", name: "TodoWrite", args: { todos: [] } },
      { id: "read-d", name: "read_file", args: { path: "d.txt" } },
      { id: "read-e", name: "read_file", args: { path: "e.txt" } },
    ),
    stopMessage(),
  ]);

  await execute(f);

  assert.equal(maxActiveReads, 2);
  assert.ok(execution.indexOf("start:barrier") > execution.indexOf("end:a.txt"));
  assert.ok(execution.indexOf("start:barrier") > execution.indexOf("end:b.txt"));
  assert.ok(execution.indexOf("start:d.txt") > execution.indexOf("end:barrier"));
  assert.ok(execution.indexOf("start:e.txt") > execution.indexOf("end:barrier"));
  assert.deepEqual(lifecycle(f.events), [
    "start:read-a",
    "start:read-b",
    "result:read-a",
    "result:read-b",
    "start:barrier",
    "result:barrier",
    "start:read-d",
    "start:read-e",
    "result:read-d",
    "result:read-e",
  ]);
});

test("steering aborts only the active model request and resubmits the queued instruction", async (t) => {
  const f = fixture(t);
  const pending: Array<{ requestId: string; message: string }> = [];
  let notifySteering: (() => void) | undefined;
  let markFirstRequestStarted!: () => void;
  const firstRequestStarted = new Promise<void>((resolve) => { markFirstRequestStarted = resolve; });
  let completionRequests = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/models")) {
      return Response.json({ data: [{ id: "test-model", max_output_tokens: 1024 }] });
    }
    completionRequests += 1;
    f.bodies.push(String(init?.body || ""));
    if (completionRequests > 1) {
      return Response.json({ choices: [{ finish_reason: "stop", message: stopMessage("redirected") }] });
    }
    markFirstRequestStarted();
    return await new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(new DOMException("Model request preempted", "AbortError"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };

  const run = execute(f, {
    consumePendingUserMessages: () => pending.splice(0),
    subscribeSteering: (listener) => {
      notifySteering = listener;
      return () => { notifySteering = undefined; };
    },
    hasPendingSteering: () => pending.length > 0,
  });
  await firstRequestStarted;
  pending.push({ requestId: "request-2", message: "Use the corrected approach instead." });
  notifySteering?.();
  await run;

  assert.equal(completionRequests, 2);
  const secondRequest = JSON.parse(f.bodies[1]) as { messages: Array<{ role: string; content: unknown }> };
  assert.ok(secondRequest.messages.some((message) =>
    message.role === "user" && String(message.content).includes("corrected approach")
  ));
  assert.deepEqual(
    f.events.filter((event) => event.type === "done").map((event) => [event.requestId, event.interrupted]),
    [["request-1", true], ["request-2", undefined]],
  );
});

test("steering during a running tool waits for completion without aborting the tool", async (t) => {
  const f = fixture(t);
  const pending: Array<{ requestId: string; message: string }> = [];
  let notifySteering: (() => void) | undefined;
  let markToolStarted!: () => void;
  const toolStarted = new Promise<void>((resolve) => { markToolStarted = resolve; });
  let releaseTool!: () => void;
  const toolGate = new Promise<void>((resolve) => { releaseTool = resolve; });
  let toolSignal: AbortSignal | null | undefined;
  overrideTool(t, "read_file", async (_args, context) => {
    toolSignal = context.signal;
    markToolStarted();
    await toolGate;
    return "tool completed normally";
  });
  mockModel(f, [
    toolMessage({ id: "read-during-steering", name: "read_file", args: { path: "a.txt" } }),
    stopMessage("continued after steering"),
  ]);
  const controller = new AbortController();

  const run = execute(f, {
    createAbortSignal: () => controller.signal,
    consumePendingUserMessages: () => pending.splice(0),
    subscribeSteering: (listener) => {
      notifySteering = listener;
      return () => { notifySteering = undefined; };
    },
    hasPendingSteering: () => pending.length > 0,
  });
  await toolStarted;
  pending.push({ requestId: "request-2", message: "Take the new direction after this read." });
  notifySteering?.();
  releaseTool();
  await run;

  assert.equal(toolSignal?.aborted, false);
  assert.equal(controller.signal.aborted, false);
  assert.equal(f.bodies.length, 2);
  assert.equal(new ToolCallJournal(f.root).list({ requestId: "request-1" })[0]?.state, "completed");
  assert.ok(f.events.some((event) => event.type === "tool_result" && event.toolCallId === "read-during-steering" && !event.isError));
  assert.ok(f.events.some((event) => event.type === "done" && event.requestId === "request-1" && event.interrupted));
  assert.ok(f.events.some((event) => event.type === "done" && event.requestId === "request-2" && !event.interrupted));
});

test("a reject response decision clears tool intent before dispatch", async (t) => {
  const f = fixture(t);
  let dispatches = 0;
  overrideTool(t, "read_file", async () => {
    dispatches += 1;
    return "must not run";
  });
  const unregister = registerAgentHooks({
    name: "reject-orchestration-tool-call",
    handlers: {
      afterModelResponse: () => ({ modelResponseDecision: { type: "reject", reason: "blocked by policy" } }),
    },
  });
  t.after(unregister);
  mockModel(f, [toolMessage({ id: "rejected-read", name: "read_file", args: { path: "a.txt" } }), stopMessage()]);

  await assert.rejects(execute(f), /blocked by policy/);

  assert.equal(dispatches, 0);
  assert.equal(f.bodies.length, 1);
  assert.equal(f.events.some((event) => event.type === "tool_call"), false);
  assert.deepEqual(new ToolCallJournal(f.root).list({ requestId: "request-1" }), []);
  const errors = f.events.filter((event) => event.type === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].content, /blocked by policy/);
});

test("a follow-up decision preserves tool calls and appends the follow-up after their results", async (t) => {
  const f = fixture(t);
  let dispatches = 0;
  let decisions = 0;
  overrideTool(t, "read_file", async () => {
    dispatches += 1;
    return "read result";
  });
  const unregister = registerAgentHooks({
    name: "follow-up-orchestration-tool-call",
    handlers: {
      afterModelResponse: () => {
        decisions += 1;
        return decisions === 1
          ? { modelResponseDecision: { type: "follow_up", text: "Now compare this result with the other file." } }
          : undefined;
      },
    },
  });
  t.after(unregister);
  mockModel(f, [
    toolMessage({ id: "follow-up-read", name: "read_file", args: { path: "a.txt" } }),
    stopMessage("comparison complete"),
  ]);

  await execute(f);

  assert.equal(dispatches, 1);
  assert.equal(f.bodies.length, 2);
  const secondRequest = JSON.parse(f.bodies[1]) as { messages: Array<{ role: string; content: unknown }> };
  assert.ok(secondRequest.messages.some((message) =>
    message.role === "user" && String(message.content).includes("compare this result")
  ));
  assert.ok(secondRequest.messages.some((message) => message.role === "tool" && String(message.content).includes("read result")));
});

test("an aborted running tool is journaled as interrupted_unknown", async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  let markToolStarted!: () => void;
  const toolStarted = new Promise<void>((resolve) => { markToolStarted = resolve; });
  overrideTool(t, "read_file", async (_args, context) => {
    markToolStarted();
    await new Promise<void>((_resolve, reject) => {
      const abort = () => reject(new DOMException("Tool cancelled", "AbortError"));
      if (context.signal?.aborted) abort();
      else context.signal?.addEventListener("abort", abort, { once: true });
    });
    return "unreachable";
  });
  mockModel(f, [toolMessage({ id: "interrupted-read", name: "read_file", args: { path: "a.txt" } }), stopMessage()]);

  const run = execute(f, {
    createAbortSignal: () => controller.signal,
    isStopped: () => controller.signal.aborted,
  });
  await toolStarted;
  controller.abort(new DOMException("Stop requested", "AbortError"));
  await run;

  const entry = new ToolCallJournal(f.root).list({ requestId: "request-1" })[0];
  assert.equal(entry?.state, "interrupted_unknown");
  assert.match(entry?.error || "", /cancelled|interrupted/i);
  assert.ok(f.events.some((event) => event.type === "stopped"));
  assert.ok(f.events.some((event) => event.type === "done" && event.interrupted));
});

test("streaming repetitive prose is terminated before the output budget and finalized once", async (t) => {
  const f = fixture(t);
  const encoder = new TextEncoder();
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/models")) {
      return Response.json({ data: [{ id: "test-model", max_output_tokens: 1024 }] });
    }
    f.bodies.push("{}");
    const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "Now... Writing... OK. " } }] })}\n\n`;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(frame.repeat(3)));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
  };

  await assert.rejects(execute(f), /repetitive text loop/i);

  assert.equal(f.bodies.length, 1);
  assert.equal(f.events.filter((event) => event.type === "error").length, 1);
  assert.equal(f.events.some((event) => event.type === "done"), false);
});

test("unexpected turn failures emit exactly one failed terminal", async (t) => {
  const f = fixture(t);
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/models")) {
      return Response.json({ data: [{ id: "test-model", max_output_tokens: 1024 }] });
    }
    f.bodies.push("{}");
    return Response.json({ error: { message: "invalid fixture request" } }, { status: 400 });
  };

  await assert.rejects(execute(f), /HTTP 400/);

  assert.equal(f.bodies.length, 1);
  assert.equal(f.events.filter((event) => event.type === "error").length, 1);
  assert.equal(f.events.some((event) => event.type === "done"), false);
});

test("journal preparation failure preserves the tool error and history without executing", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, ".history", "tool-calls", "tool-call-journal.jsonl"), { recursive: true });
  let dispatches = 0;
  overrideTool(t, "read_file", async () => {
    dispatches += 1;
    return "must not run";
  });
  mockModel(f, [
    toolMessage({ id: "journal-blocked", name: "read_file", args: { path: "a.txt" } }),
    stopMessage("handled journal failure"),
  ]);

  await execute(f);

  assert.equal(dispatches, 0);
  const result = f.events.find((event) => event.type === "tool_result" && event.toolCallId === "journal-blocked");
  if (result?.type !== "tool_result") assert.fail("journal-blocked tool result was not emitted");
  assert.equal(result.isError, true);
  assert.match(result.result || "", /journal unavailable/i);
  const secondRequest = JSON.parse(f.bodies[1]) as { messages: Array<{ role: string; tool_call_id?: string }> };
  assert.ok(secondRequest.messages.some((message) => message.role === "tool" && message.tool_call_id === "journal-blocked"));
  assert.ok(f.events.some((event) => event.type === "done" && !event.interrupted));
});

test("steering trims tool calls that never executed before the next model request", async (t) => {
  const f = fixture(t);
  const pending: Array<{ requestId: string; message: string }> = [];
  let notifySteering: (() => void) | undefined;
  let steered = false;
  const unregister = registerAgentHooks({
    name: "steer-after-first-parallel-result",
    handlers: {
      afterToolExecute: (context) => {
        if (steered || context.toolCallId !== "read-a") return;
        steered = true;
        pending.push({ requestId: "request-2", message: "Skip the remaining tools." });
        notifySteering?.();
      },
    },
  });
  t.after(unregister);
  overrideTool(t, "read_file", async (args) => `read:${String(args.path)}`);
  mockModel(f, [
    toolMessage(
      { id: "read-a", name: "read_file", args: { path: "a.txt" } },
      { id: "read-b", name: "read_file", args: { path: "b.txt" } },
      { id: "barrier", name: "TodoWrite", args: { todos: [] } },
      { id: "read-d", name: "read_file", args: { path: "d.txt" } },
    ),
    stopMessage("continued with corrected scope"),
  ]);

  await execute(f, {
    consumePendingUserMessages: () => pending.splice(0),
    subscribeSteering: (listener) => {
      notifySteering = listener;
      return () => { notifySteering = undefined; };
    },
  });

  const secondRequest = JSON.parse(f.bodies[1]) as { messages: Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }> };
  const assistantToolCalls = secondRequest.messages.filter((message) => message.role === "assistant" && message.tool_calls?.length);
  assert.deepEqual(assistantToolCalls.at(-1)?.tool_calls?.map((call) => call.id), ["read-a", "read-b"]);
  assert.deepEqual(
    secondRequest.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id),
    ["read-a", "read-b"],
  );
  assert.equal(f.events.some((event) => event.type === "tool_call" && ["barrier", "read-d"].includes(event.toolCallId)), false);
});

test("parallel tool journal completion is persisted before ordered finalization", async (t) => {
  const f = fixture(t);
  let markFinalizationStarted!: () => void;
  const finalizationStarted = new Promise<void>((resolve) => { markFinalizationStarted = resolve; });
  let releaseFinalization!: () => void;
  const finalizationGate = new Promise<void>((resolve) => { releaseFinalization = resolve; });
  overrideTool(t, "read_file", async () => "read result");
  const unregister = registerAgentHooks({
    name: "hold-parallel-finalization",
    handlers: {
      afterToolExecute: async () => {
        markFinalizationStarted();
        await finalizationGate;
      },
    },
  });
  t.after(unregister);
  mockModel(f, [
    toolMessage(
      { id: "journal-a", name: "read_file", args: { path: "a.txt" } },
      { id: "journal-b", name: "read_file", args: { path: "b.txt" } },
    ),
    stopMessage(),
  ]);

  const run = execute(f);
  await finalizationStarted;
  assert.deepEqual(
    new ToolCallJournal(f.root).list({ requestId: "request-1" }).map((entry) => entry.state),
    ["completed", "completed"],
  );
  releaseFinalization();
  await run;
});

test("a duplicate completed tool id becomes a tool error without failing the turn", async (t) => {
  const f = fixture(t);
  let dispatches = 0;
  overrideTool(t, "read_file", async () => {
    dispatches += 1;
    return "read result";
  });
  mockModel(f, [
    toolMessage(
      { id: "duplicate-id", name: "read_file", args: { path: "a.txt" } },
      { id: "duplicate-id", name: "read_file", args: { path: "a.txt" } },
    ),
    stopMessage("handled duplicate id"),
  ]);

  await execute(f);

  assert.equal(dispatches, 1);
  assert.equal(new ToolCallJournal(f.root).list({ requestId: "request-1" })[0]?.state, "completed");
  assert.ok(f.events.some((event) => event.type === "done" && !event.interrupted));
});

test("final-only JSON provider payloads are checked by the reply loop guard", async (t) => {
  const f = fixture(t);
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/models")) {
      return Response.json({ data: [{ id: "test-model", max_output_tokens: 1024 }] });
    }
    f.bodies.push("{}");
    return Response.json({
      choices: [{
        finish_reason: "stop",
        message: { role: "assistant", content: "Now... Writing... OK. ".repeat(3) },
      }],
    });
  };

  await assert.rejects(execute(f), /repetitive text loop/i);
  assert.equal(f.bodies.length, 1);
});

test("retry decisions roll back streamed assistant content before persistence", async (t) => {
  const f = fixture(t);
  let decisions = 0;
  const unregister = registerAgentHooks({
    name: "retry-streamed-attempt",
    handlers: {
      afterModelResponse: () => {
        decisions += 1;
        return decisions === 1 ? { modelResponseDecision: { type: "retry", reason: "try again" } } : undefined;
      },
    },
  });
  t.after(unregister);
  const encoder = new TextEncoder();
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/models")) {
      return Response.json({ data: [{ id: "test-model", max_output_tokens: 1024 }] });
    }
    f.bodies.push("{}");
    if (f.bodies.length === 1) {
      const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "discarded attempt" }, finish_reason: "stop" }] })}\n\n`;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${frame}data: [DONE]\n\n`));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ choices: [{ finish_reason: "stop", message: stopMessage("final answer") }] });
  };

  await execute(f);

  assert.equal(f.bodies.length, 2);
  assert.equal(f.persisted.length, 1);
  assert.equal(f.persisted[0].content, "final answer");
  assert.doesNotMatch(f.persisted[0].content, /discarded attempt/);
});

test("normal completion clears a steering preemption latch before handing off the next turn", async (t) => {
  const f = fixture(t);
  const previousProfiles = config.agentProfiles;
  config.agentProfiles = { ask: { budget: { maxSteps: 1 } } };
  t.after(() => { config.agentProfiles = previousProfiles; });
  const pending: Array<{ requestId: string; message: string }> = [];
  let notifySteering: (() => void) | undefined;
  let queued = false;
  const unregister = registerAgentHooks({
    name: "queue-steering-at-completion",
    handlers: {
      repositoryQuality: () => {
        if (queued) return;
        queued = true;
        pending.push({ requestId: "request-2", message: "Use the next direction." });
        notifySteering?.();
      },
    },
  });
  t.after(unregister);
  mockModel(f, [stopMessage("first turn"), stopMessage("second turn")]);

  await execute(f, {
    consumePendingUserMessages: () => pending.splice(0),
    subscribeSteering: (listener) => {
      notifySteering = listener;
      return () => { notifySteering = undefined; };
    },
  });

  assert.equal(f.bodies.length, 2);
  assert.ok(f.events.some((event) => event.type === "done" && event.requestId === "request-1"));
  assert.ok(f.events.some((event) => event.type === "done" && event.requestId === "request-2"));
  assert.equal(f.events.some((event) => event.type === "error"), false);
});

test("replace_text removes rejected streamed content from the persisted assistant turn", async (t) => {
  const f = fixture(t);
  let decisions = 0;
  const unregister = registerAgentHooks({
    name: "replace-streamed-attempt",
    handlers: {
      afterModelResponse: () => {
        decisions += 1;
        return decisions === 1
          ? { modelResponseDecision: { type: "replace_text", text: "replacement answer" } }
          : undefined;
      },
    },
  });
  t.after(unregister);
  const encoder = new TextEncoder();
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/models")) {
      return Response.json({ data: [{ id: "test-model", max_output_tokens: 1024 }] });
    }
    f.bodies.push("{}");
    if (f.bodies.length === 1) {
      const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "original streamed answer" }, finish_reason: "stop" }] })}\n\n`;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${frame}data: [DONE]\n\n`));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ choices: [{ finish_reason: "stop", message: stopMessage("done") }] });
  };

  await execute(f);

  assert.equal(f.persisted.length, 1);
  assert.match(f.persisted[0].content, /replacement answer/);
  assert.doesNotMatch(f.persisted[0].content, /original streamed answer/);
});

test("tool journal records returned error strings as failed", async (t) => {
  const f = fixture(t);
  overrideTool(t, "read_file", async () => "Error: synthetic handler failure");
  mockModel(f, [
    toolMessage({ id: "returned-error", name: "read_file", args: { path: "a.txt" } }),
    stopMessage("handled tool error"),
  ]);

  await execute(f);

  assert.equal(new ToolCallJournal(f.root).list({ requestId: "request-1" })[0]?.state, "failed");
  const result = f.events.find((event) => event.type === "tool_result" && event.toolCallId === "returned-error");
  if (result?.type !== "tool_result") assert.fail("tool result was not emitted");
  assert.equal(result.isError, true);
});

test("assistant flush failures preserve the terminal-emitted marker", async (t) => {
  const f = fixture(t);
  mockModel(f, [stopMessage("finished")]);

  await assert.rejects(
    execute(f, { onAssistantTurnComplete: async () => { throw new Error("flush failed"); } }),
    (error: unknown) => isAgentTerminalEmitted(error),
  );

  assert.equal(f.events.filter((event) => event.type === "done").length, 1);
});
