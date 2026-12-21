import assert from "node:assert/strict";
import test from "node:test";
import { callChatCompletion, readChatCompletionResponse } from "./llm.js";
import { readOpenAIResponsesResponse } from "./llmResponses.js";
import { readAnthropicMessagesResponse } from "./llmAnthropic.js";

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

test("OpenAI-compatible requests strip host executionMode from tool schemas", async () => {
  const previousFetch = globalThis.fetch;
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] });
  };
  try {
    await callChatCompletion({
      apiUrl: "https://provider.test/v1",
      model: "test-model",
      maxTokens: 32,
      messages: [{ role: "user", content: "hi" }],
      tools: [{
        type: "function",
        executionMode: "parallel",
        function: { name: "read_file", description: "Read", parameters: { type: "object", properties: {} } },
      }],
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
  assert.deepEqual(body?.tools, [{
    type: "function",
    function: { name: "read_file", description: "Read", parameters: { type: "object", properties: {} } },
  }]);
});

test("all streaming adapters expose tool-call argument deltas", async () => {
  const openAi = await readChatCompletionResponse(sseResponse([
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    "data: [DONE]\n\n",
  ]), { onToolCallDelta: (delta, index) => assert.equal(index, 0) });
  assert.equal(openAi.choices[0].message.tool_calls?.[0].function.arguments, '{"path":"a.ts"}');

  const responses = await readOpenAIResponsesResponse(sseResponse([
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc-1","call_id":"call-1","name":"read_file","arguments":""}}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"path\\":"}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"\\"a.ts\\"}"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
  ]), { onToolCallDelta: (_delta, index) => assert.equal(index, 0) });
  assert.equal(responses.choices[0].message.tool_calls?.[0].function.arguments, '{"path":"a.ts"}');

  const anthropic = await readAnthropicMessagesResponse(sseResponse([
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu-1","name":"read_file","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"a.ts\\"}"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
  ]), { onToolCallDelta: (_delta, index) => assert.equal(index, 0) });
  assert.equal(anthropic.choices[0].message.tool_calls?.[0].function.arguments, '{"path":"a.ts"}');
});
