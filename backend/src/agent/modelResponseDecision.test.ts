import assert from "node:assert/strict";
import test from "node:test";
import { applyModelResponseDecision, combineModelResponseDecisions, ModelResponseDecisionError, validateModelResponseDecision, type ModelResponseDecision } from "./modelResponseDecision.js";
import type { OpenAIResponse } from "./types.js";

const toolCall = {
  id: "call-1",
  type: "function" as const,
  function: { name: "read_file", arguments: '{"path":"README.md"}' },
};

function response(): OpenAIResponse {
  return {
    choices: [{
      message: { role: "assistant", content: "original", tool_calls: [toolCall] },
      finish_reason: "tool_calls",
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

test("model response decisions validate and discard undeclared fields", () => {
  const decisions: Array<[unknown, ModelResponseDecision]> = [
    [{ type: "allow" }, { type: "allow" }],
    [{ type: "replace_text", text: "replacement" }, { type: "replace_text", text: "replacement" }],
    [{ type: "retry" }, { type: "retry" }],
    [{ type: "retry", reason: "again", extra: true }, { type: "retry", reason: "again" }],
    [{ type: "follow_up", text: "continue" }, { type: "follow_up", text: "continue" }],
    [{ type: "reject", reason: "unsafe" }, { type: "reject", reason: "unsafe" }],
  ];
  for (const [input, expected] of decisions) {
    assert.deepEqual(validateModelResponseDecision(input), expected);
  }
  for (const invalid of [null, [], {}, { type: "unknown" }, { type: "replace_text" }, { type: "follow_up", text: 1 }, { type: "retry", reason: 1 }, { type: "reject", reason: null }]) {
    assert.throws(() => validateModelResponseDecision(invalid));
  }
});

test("allow and follow_up preserve the response while replace_text only replaces content", () => {
  const original = response();
  assert.equal(applyModelResponseDecision(original, { type: "allow" }), original);
  assert.equal(applyModelResponseDecision(original, { type: "follow_up", text: "continue" }), original);
  const replaced = applyModelResponseDecision(original, { type: "replace_text", text: "replacement" });
  assert.equal(replaced.choices[0].message.content, "replacement");
  assert.deepEqual(replaced.choices[0].message.tool_calls, [toolCall]);
  assert.equal(original.choices[0].message.content, "original");
});

test("retry and reject strip tool calls before dispatch without mutating the response", () => {
  for (const decision of [{ type: "retry" }, { type: "reject" }] as const) {
    const original = response();
    const applied = applyModelResponseDecision(original, decision);
    assert.equal(Object.hasOwn(applied.choices[0].message, "tool_calls"), false);
    assert.equal(applied.choices[0].finish_reason, "stop");
    assert.equal(applied.choices[0].message.content, "original");
    assert.deepEqual(applied.usage, original.usage);
    assert.deepEqual(original.choices[0].message.tool_calls, [toolCall]);
    assert.equal(original.choices[0].finish_reason, "tool_calls");
  }
});

test("multiple hook decisions use fail-closed precedence", () => {
  assert.equal(combineModelResponseDecisions([]), undefined);
  assert.deepEqual(
    combineModelResponseDecisions([{ type: "allow" }, { type: "retry" }, { type: "reject", reason: "blocked" }]),
    { type: "reject", reason: "blocked" },
  );
  assert.deepEqual(
    combineModelResponseDecisions([{ type: "allow" }, { type: "follow_up", text: "continue" }]),
    { type: "follow_up", text: "continue" },
  );
});

test("invalid decisions use a non-retryable typed error", () => {
  assert.throws(() => validateModelResponseDecision({ type: "replace_text" }), ModelResponseDecisionError);
});
