import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveToolExecutionMode,
  scheduleToolCalls,
  type ToolExecutionMode,
} from "./toolScheduler.js";

test("scheduleToolCalls groups contiguous parallel calls around sequential barriers", () => {
  const calls = [
    { id: "a", executionMode: "parallel" },
    { id: "b", executionMode: "parallel" },
    { id: "c", executionMode: "sequential" },
    { id: "d", executionMode: "parallel" },
    { id: "e", executionMode: "sequential" },
  ] satisfies Array<{ id: string; executionMode: ToolExecutionMode }>;

  const groups = scheduleToolCalls(calls);
  assert.deepEqual(groups.map((group) => group.mode), [
    "parallel",
    "sequential",
    "parallel",
    "sequential",
  ]);
  assert.deepEqual(groups.map((group) => group.calls.map((call) => call.id)), [
    ["a", "b"],
    ["c"],
    ["d"],
    ["e"],
  ]);
  assert.deepEqual(calls.map((call) => call.id), ["a", "b", "c", "d", "e"]);
});

test("scheduleToolCalls keeps each contiguous sequential call as its own barrier", () => {
  const groups = scheduleToolCalls([
    { executionMode: "sequential" },
    { executionMode: "sequential" },
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((group) => group.calls.length), [1, 1]);
});

test("scheduleToolCalls supports generic calls through a mode resolver", () => {
  const groups = scheduleToolCalls([1, 2, 3, 4, 5], (call) =>
    call === 2 || call === 3 || call === 5 ? "parallel" : "sequential"
  );
  assert.deepEqual(groups, [
    { mode: "sequential", calls: [1] },
    { mode: "parallel", calls: [2, 3] },
    { mode: "sequential", calls: [4] },
    { mode: "parallel", calls: [5] },
  ]);
  assert.deepEqual(scheduleToolCalls([]), []);
});

test("resolveToolExecutionMode fails closed when metadata is missing or invalid", () => {
  assert.equal(resolveToolExecutionMode(undefined), "sequential");
  assert.equal(resolveToolExecutionMode(null), "sequential");
  assert.equal(resolveToolExecutionMode({}), "sequential");
  assert.equal(resolveToolExecutionMode({ executionMode: "parallel" }), "parallel");
  assert.equal(resolveToolExecutionMode({ executionMode: "sequential" }), "sequential");
  assert.equal(
    resolveToolExecutionMode({ executionMode: "invalid" as ToolExecutionMode }),
    "sequential"
  );
});
