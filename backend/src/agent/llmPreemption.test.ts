import assert from "node:assert/strict";
import test from "node:test";
import { LlmCallPreemption } from "./llmPreemption.js";

test("LlmCallPreemption tracks only one active model controller", () => {
  const preemption = new LlmCallPreemption();
  const first = preemption.startCall();
  assert.equal(first.signal.aborted, false);
  assert.throws(() => preemption.startCall(), /already active/);
  preemption.finishCall(first);
  const second = preemption.startCall();
  assert.notEqual(second, first);
  preemption.finishCall(second);
  preemption.dispose();
});

test("preemption aborts the model call without aborting parent-run tools", () => {
  const parent = new AbortController();
  const tool = new AbortController();
  const preemption = new LlmCallPreemption(parent.signal);
  const model = preemption.startCall();
  let modelAborts = 0;
  model.signal.addEventListener("abort", () => { modelAborts += 1; });
  preemption.requestPreemption();
  assert.equal(model.signal.aborted, true);
  assert.equal(model.signal.reason instanceof DOMException, true);
  assert.equal(model.signal.reason.name, "AbortError");
  assert.equal(modelAborts, 1);
  assert.equal(parent.signal.aborted, false);
  assert.equal(tool.signal.aborted, false);
  assert.equal(preemption.isPreemptionRequested(), true);
  assert.equal(preemption.consumePreemption(), true);
  assert.equal(preemption.isPreemptionRequested(), false);
  assert.equal(preemption.consumePreemption(), false);
  preemption.finishCall(model);
  preemption.dispose();
});

test("preemption requested between calls latches until consumed", () => {
  const preemption = new LlmCallPreemption();
  preemption.requestPreemption();
  const preempted = preemption.startCall();
  assert.equal(preempted.signal.aborted, true);
  assert.equal(preemption.consumePreemption(), true);
  preemption.finishCall(preempted);
  const next = preemption.startCall();
  assert.equal(next.signal.aborted, false);
  preemption.finishCall(next);
  preemption.dispose();
});

test("parent run cancellation aborts the active model call with its reason", () => {
  const parent = new AbortController();
  const preemption = new LlmCallPreemption(parent.signal);
  const model = preemption.startCall();
  const reason = new Error("run cancelled");
  parent.abort(reason);
  assert.equal(model.signal.aborted, true);
  assert.equal(model.signal.reason, reason);
  assert.equal(preemption.isPreemptionRequested(), false);
  preemption.finishCall(model);
  preemption.dispose();
});

test("an already-cancelled parent aborts new model calls", () => {
  const parent = new AbortController();
  const reason = new Error("already cancelled");
  parent.abort(reason);
  const preemption = new LlmCallPreemption(parent.signal);
  const model = preemption.startCall();
  assert.equal(model.signal.aborted, true);
  assert.equal(model.signal.reason, reason);
  preemption.finishCall(model);
  preemption.dispose();
});

test("dispose aborts the active model call and prevents new calls", () => {
  const preemption = new LlmCallPreemption();
  const active = preemption.startCall();
  preemption.dispose();
  assert.equal(active.signal.aborted, true);
  assert.equal(active.signal.reason.name, "AbortError");
  assert.throws(() => preemption.startCall(), /disposed/);
});
