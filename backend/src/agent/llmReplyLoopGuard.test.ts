import assert from "node:assert/strict";
import test from "node:test";
import { LLMReplyLoopGuard, LLMReplyLoopGuardError } from "./llmReplyLoopGuard.js";

test("detects repeated text across arbitrary chunk boundaries", () => {
  const guard = new LLMReplyLoopGuard();
  const phrase = "I will inspect the same file again without changing the approach";
  const chunks = [phrase.slice(0, 7), phrase.slice(7, 19), phrase.slice(19)];
  assert.throws(
    () => {
      for (let repeat = 0; repeat < 3; repeat += 1) {
        for (const chunk of chunks) guard.feedText(chunk);
      }
    },
    (error: unknown) => error instanceof LLMReplyLoopGuardError
      && error.channel === "text"
      && error.repetitions >= 3
      && error.sample.includes("same file")
  );
});

test("normalizes case and whitespace when detecting prose repetition", () => {
  const guard = new LLMReplyLoopGuard();
  assert.throws(
    () => {
      guard.feedText("Let me reconsider the same approach again. ");
      guard.feedText("LET ME reconsider the same approach again. ");
      guard.feedText("Let me  reconsider the same approach again.");
    },
    LLMReplyLoopGuardError
  );
});

test("detects short status loops such as Now Writing OK across chunk boundaries", () => {
  const guard = new LLMReplyLoopGuard();
  assert.throws(
    () => {
      for (let repeat = 0; repeat < 3; repeat += 1) {
        guard.feedText("Now... ");
        guard.feedText("Writing... ");
        guard.feedText("OK. ");
      }
    },
    (error: unknown) => error instanceof LLMReplyLoopGuardError
      && error.channel === "text"
      && error.sample.includes("now writing ok")
  );
});

test("tracks reasoning independently from text and detects reasoning loops", () => {
  const guard = new LLMReplyLoopGuard();
  const reasoning = "I need to recheck the implementation before making another change";
  guard.feedReasoning(reasoning);
  guard.feedText("A unique explanation with different details.");
  guard.feedReasoning(reasoning);
  assert.throws(
    () => guard.feedReasoning(reasoning),
    (error: unknown) => error instanceof LLMReplyLoopGuardError
      && error.channel === "reasoning"
  );
});

test("detects semantically identical tool arguments despite JSON formatting and key order", () => {
  const guard = new LLMReplyLoopGuard();
  const variants = [
    '{"path":"src/a.ts","options":{"limit":10}}',
    '{ "options": { "limit": 10 }, "path": "src/a.ts" }',
    '{"options":{"limit":10},"path":"src/a.ts"}',
  ];
  assert.throws(
    () => {
      for (const variant of variants) guard.feedToolCallArguments(variant);
    },
    (error: unknown) => error instanceof LLMReplyLoopGuardError
      && error.channel === "tool-call-arguments"
      && error.repetitions === 3
  );
});

test("detects tool arguments streamed one character at a time", () => {
  const guard = new LLMReplyLoopGuard();
  const argumentsText = '{"path":"src/a.ts","content":"hello"}';
  assert.throws(
    () => {
      for (let repeat = 0; repeat < 3; repeat += 1) {
        for (const character of argumentsText) guard.feedToolCallArguments(character);
      }
    },
    LLMReplyLoopGuardError
  );
});

test("tracks interleaved tool argument streams independently by index", () => {
  const guard = new LLMReplyLoopGuard();
  const first = '{"path":"src/a.ts","content":"alpha"}';
  const second = '{"path":"src/b.ts","content":"beta"}';
  const feedPair = () => {
    for (let offset = 0; offset < Math.max(first.length, second.length); offset += 1) {
      if (offset < first.length) guard.feedToolCallArguments(first[offset], 0);
      if (offset < second.length) guard.feedToolCallArguments(second[offset], 1);
    }
  };
  assert.throws(
    () => {
      feedPair();
      feedPair();
      feedPair();
    },
    (error: unknown) => error instanceof LLMReplyLoopGuardError
      && error.channel === "tool-call-arguments"
      && error.repetitions === 3
  );
});

test("detects concatenated repeated tool argument payloads in one delta", () => {
  const guard = new LLMReplyLoopGuard();
  const argumentsText = '{"path":"src/a.ts","content":"hello"}';
  assert.throws(() => guard.feedToolCallArguments(argumentsText.repeat(3)), LLMReplyLoopGuardError);
});

test("detects repeated incomplete JSON prefixes", () => {
  const guard = new LLMReplyLoopGuard();
  assert.throws(() => guard.feedToolCallArguments('{"path":"'.repeat(3)), LLMReplyLoopGuardError);
});

test("does not flag ordinary fenced code, JSON syntax, or punctuation as loops", () => {
  const guard = new LLMReplyLoopGuard();
  const codeChunks = ["```ts\n", "  if (value) {\n", "    continue;\n", "  }\n", "```\n"];
  for (let repeat = 0; repeat < 20; repeat += 1) {
    for (const chunk of codeChunks) guard.feedText(chunk);
  }
  guard.feedText('{"items":[{"name":"alpha","type":"string"},{"name":"beta","type":"string"},{"name":"gamma","type":"string"}]}');
  guard.feedText("!!! ... /// *** ".repeat(100));
  guard.feedToolCallArguments(JSON.stringify([{ path: "a" }, { path: "a" }, { path: "a" }]));
});

test("does not flag nested JSON prefixes streamed one character at a time", () => {
  const guard = new LLMReplyLoopGuard();
  const argumentsText = '{"items":[{"items":[{"items":[{"name":"leaf","type":"object"}]}]}]}';
  for (const character of argumentsText) guard.feedToolCallArguments(character);
});

test("allows varied prose and distinct tool argument payloads", () => {
  const guard = new LLMReplyLoopGuard();
  for (let index = 0; index < 40; index += 1) {
    guard.feedText(`Step ${index}: inspect the relevant module and record a distinct observation.`);
    guard.feedToolCallArguments(JSON.stringify({ path: `src/file-${index}.ts` }));
  }
});
