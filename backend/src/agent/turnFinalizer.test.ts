import assert from "node:assert/strict";
import test from "node:test";
import type { PersistedChatMessage } from "../chat/history.js";
import { TurnFinalizer, type TurnTerminalEvent } from "./turnFinalizer.js";

function assistantMessage(content = "Finished the turn"): PersistedChatMessage {
  return { role: "assistant", content, timestamp: 1 };
}

test("TurnFinalizer emits and flushes once when terminal outcomes race", async () => {
  const message = assistantMessage();
  const terminals: TurnTerminalEvent[] = [];
  const flushed: PersistedChatMessage[] = [];
  const finalizer = new TurnFinalizer({
    requestId: "request-1",
    assistantMessage: message,
    emitTerminal: (event) => { terminals.push(event); },
    flushAssistantTurn: (flushedMessage) => { flushed.push(flushedMessage); },
  });

  await Promise.all([
    finalizer.completed(),
    finalizer.failed("late failure"),
    finalizer.stopped("late stop"),
    finalizer.interrupted(),
  ]);

  assert.equal(finalizer.isFinalized, true);
  assert.equal(finalizer.terminalState, "completed");
  assert.deepEqual(terminals.map((event) => event.state), ["completed"]);
  assert.deepEqual(terminals[0].message, { type: "done", requestId: "request-1" });
  assert.deepEqual(flushed, [message]);
  assert.equal(message.requestId, "request-1");
  assert.deepEqual(message.parts, [{ type: "text", text: "Finished the turn" }]);
});

test("TurnFinalizer shares an explicit assistant flush with finalization", async () => {
  const flushed: string[] = [];
  const finalizer = new TurnFinalizer({
    requestId: "request-2",
    assistantMessage: assistantMessage(),
    emitTerminal: () => {},
    flushAssistantTurn: (_message, requestId) => { flushed.push(requestId); },
  });

  await Promise.all([finalizer.flushAssistantTurn(), finalizer.flushAssistantTurn()]);
  await finalizer.failed("provider failed");

  assert.deepEqual(flushed, ["request-2"]);
  assert.equal(finalizer.isFlushed, true);
  assert.equal(finalizer.terminalState, "failed");
});

test("TurnFinalizer still flushes after a terminal callback failure and never retries it", async () => {
  let terminalCalls = 0;
  let flushCalls = 0;
  const finalizer = new TurnFinalizer({
    requestId: "request-3",
    assistantMessage: assistantMessage(),
    emitTerminal: () => {
      terminalCalls += 1;
      throw new Error("terminal sink failed");
    },
    flushAssistantTurn: () => { flushCalls += 1; },
  });

  await assert.rejects(finalizer.complete(), /terminal sink failed/);
  await assert.rejects(finalizer.interrupt(), /terminal sink failed/);

  assert.equal(terminalCalls, 1);
  assert.equal(flushCalls, 1);
  assert.equal(finalizer.terminalState, "completed");
});

test("TurnFinalizer does not invoke the flush callback for an empty assistant turn", async () => {
  let flushCalls = 0;
  const finalizer = new TurnFinalizer({
    requestId: "request-4",
    assistantMessage: { role: "assistant", content: "", timestamp: 1 },
    emitTerminal: () => {},
    flushAssistantTurn: () => { flushCalls += 1; },
  });

  await finalizer.stopped("Stopped by user");

  assert.equal(flushCalls, 0);
  assert.equal(finalizer.isFlushed, true);
});

test("TurnFinalizer redacts secrets from terminal content", async () => {
  const terminals: TurnTerminalEvent[] = [];
  const finalizer = new TurnFinalizer({
    requestId: "request-redacted",
    assistantMessage: assistantMessage(),
    emitTerminal: (event) => { terminals.push(event); },
  });
  const canary = "sk-test_CANARY_SECRET_123456";

  await finalizer.failed(`provider rejected ${canary}`);

  assert.equal(terminals[0].message.type, "error");
  if (terminals[0].message.type !== "error") assert.fail("expected an error terminal");
  assert.doesNotMatch(terminals[0].message.content, /CANARY_SECRET/);
  assert.match(terminals[0].message.content, /\[REDACTED\]/);
});
