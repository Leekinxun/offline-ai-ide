import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildResponsesRequestBody,
  callOpenAIResponses,
  readOpenAIResponsesResponse,
} from "./llmResponses.js";
import {
  buildAnthropicRequestBody,
  callAnthropicMessages,
  readAnthropicMessagesResponse,
} from "./llmAnthropic.js";
import { getProviderAdapter, listProviderAdapters } from "./providerAdapter.js";
import { processModelTurn } from "./modelProcessor.js";
import {
  config,
  getLlmSettings,
  resolveEffectiveProviderId,
  resolveModelEndpoint,
  resolveModelReasoning,
  updateLlmSettings,
} from "../config.js";

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
}

test("registers openai-compatible, openai-responses, and anthropic-messages adapters", () => {
  const adapters = listProviderAdapters();
  assert.ok(adapters.includes("openai-compatible"));
  assert.ok(adapters.includes("openai-responses"));
  assert.ok(adapters.includes("anthropic-messages"));
  assert.equal(getProviderAdapter("openai-responses").id, "openai-responses");
  assert.equal(getProviderAdapter("anthropic-messages").id, "anthropic-messages");
});

test("OpenAI Responses API builds instructions, flat tools, function_call/output items, and parses SSE stream", async () => {
  const body = buildResponsesRequestBody({
    apiUrl: "https://api.openai.com/v1",
    model: "gpt-5",
    systemPrompt: "Be concise.",
    maxTokens: 1024,
    temperature: 0.2,
    stream: true,
    messages: [
      { role: "user", content: "Read a.ts" },
      {
        role: "assistant",
        content: "Checking...",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "export const x = 1;" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a workspace file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      },
    ],
  });

  assert.equal(body.instructions, "Be concise.");
  assert.equal(body.max_output_tokens, 1024);
  assert.equal((body.tools as Array<Record<string, unknown>>)[0].name, "read_file");
  const input = body.input as Array<Record<string, unknown>>;
  assert.equal(input[0].type, "message");
  assert.equal(input[2].type, "function_call");
  assert.equal(input[2].call_id, "call_1");
  assert.equal(input[3].type, "function_call_output");
  assert.equal(input[3].call_id, "call_1");

  const deltas: string[] = [];
  const reasoning: string[] = [];
  const response = sseResponse([
    'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"thinking..."}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Checking "}\n\n',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_42","name":"read_file","arguments":""}}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\\"path\\":"}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"\\"b.ts\\"}"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":8,"total_tokens":20}}}\n\n',
  ]);
  const parsed = await readOpenAIResponsesResponse(response, {
    onContentDelta: (d) => deltas.push(d),
    onReasoningDelta: (d) => reasoning.push(d),
  });
  assert.deepEqual(deltas, ["Checking "]);
  assert.deepEqual(reasoning, ["thinking..."]);
  assert.equal(parsed.choices[0].finish_reason, "tool_calls");
  assert.deepEqual(parsed.choices[0].message.tool_calls?.[0], {
    id: "call_42",
    type: "function",
    function: { name: "read_file", arguments: '{"path":"b.ts"}' },
  });
  assert.deepEqual(parsed.usage, { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 });
});

test("OpenAI Responses API posts to /responses with Bearer auth", async (t) => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = (init?.headers || {}) as Record<string, string>;
    return Response.json({
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const resp = await callOpenAIResponses({
    apiUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
    model: "gpt-5",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 128,
  });
  assert.equal(capturedUrl, "https://api.openai.com/v1/responses");
  assert.equal(capturedHeaders.Authorization, "Bearer sk-test");
  const parsed = await readOpenAIResponsesResponse(resp);
  assert.equal(parsed.choices[0].message.content, "ok");
  assert.equal(parsed.choices[0].finish_reason, "stop");
});

test("Anthropic Messages API builds alternating messages, tool_use/tool_result blocks, and parses SSE stream", async () => {
  const body = buildAnthropicRequestBody({
    apiUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-5",
    systemPrompt: "System rule.",
    maxTokens: 2048,
    temperature: 0.1,
    stream: true,
    messages: [
      { role: "user", content: "First user note" },
      { role: "user", content: "Second user note" },
      {
        role: "assistant",
        content: "Reading file",
        tool_calls: [{ id: "toolu_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
      },
      { role: "tool", tool_call_id: "toolu_1", content: "file content" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ],
  });

  assert.deepEqual(body.system, [
    { type: "text", text: "System rule.", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(body.max_tokens, 2048);
  assert.equal((body.tools as Array<Record<string, unknown>>)[0].name, "read_file");
  assert.ok((body.tools as Array<Record<string, unknown>>)[0].input_schema);
  assert.deepEqual((body.tools as Array<Record<string, unknown>>)[0].cache_control, { type: "ephemeral" });
  const msgs = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  // Consecutive user messages merged to satisfy Anthropic strict alternation.
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[0].content.length, 2);
  assert.equal(msgs[1].role, "assistant");
  assert.equal(msgs[1].content[1].type, "tool_use");
  assert.equal(msgs[2].role, "user");
  assert.equal(msgs[2].content[0].type, "tool_result");
  assert.deepEqual(msgs[2].content[0].cache_control, { type: "ephemeral" });

  // Disabling promptCaching emits plain system string without cache_control breakpoints.
  const uncachedBody = buildAnthropicRequestBody({
    apiUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-5",
    systemPrompt: "System rule.",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ],
    maxTokens: 512,
    promptCaching: false,
  });
  assert.equal(uncachedBody.system, "System rule.");
  assert.equal((uncachedBody.tools as Array<Record<string, unknown>>)[0].cache_control, undefined);
  assert.equal(((uncachedBody.messages as Array<{ content: Array<Record<string, unknown>> }>)[0].content[0]).cache_control, undefined);

  const deltas: string[] = [];
  const reasoning: string[] = [];
  const response = sseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":5,"output_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"deep thought"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_99","name":"read_file","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"c.ts\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":14}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]);

  const parsed = await readAnthropicMessagesResponse(response, {
    onContentDelta: (d) => deltas.push(d),
    onReasoningDelta: (d) => reasoning.push(d),
  });
  assert.deepEqual(deltas, ["Hello"]);
  assert.deepEqual(reasoning, ["deep thought"]);
  assert.equal(parsed.choices[0].finish_reason, "tool_calls");
  assert.deepEqual(parsed.choices[0].message.tool_calls?.[0], {
    id: "toolu_99",
    type: "function",
    function: { name: "read_file", arguments: '{"path":"c.ts"}' },
  });
  assert.deepEqual(parsed.usage, {
    prompt_tokens: 15,
    completion_tokens: 14,
    total_tokens: 29,
    prompt_cache_hit_tokens: 5,
    prompt_tokens_details: { cached_tokens: 5 },
  });
});

test("Anthropic Messages API posts to /messages with x-api-key and anthropic-version headers", async (t) => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = (init?.headers || {}) as Record<string, string>;
    return Response.json({
      content: [{ type: "text", text: "claude reply" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 2 },
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const resp = await callAnthropicMessages({
    apiUrl: "https://api.anthropic.com/v1",
    apiKey: "sk-ant-test",
    model: "claude-sonnet-4-5",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 128,
  });
  assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(capturedHeaders["x-api-key"], "sk-ant-test");
  assert.equal(capturedHeaders["anthropic-version"], "2023-06-01");
  assert.equal(capturedHeaders.Authorization, undefined);
  const parsed = await readAnthropicMessagesResponse(resp);
  assert.equal(parsed.choices[0].message.content, "claude reply");
  assert.equal(parsed.choices[0].finish_reason, "stop");
});

test("processModelTurn routes to openai-responses and anthropic-messages via providerId and config persists apiProtocol", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-protocols-"));
  const originalFetch = globalThis.fetch;
  const previous = getLlmSettings();
  const previousSettingsPath = config.appSettingsPath;
  config.appSettingsPath = path.join(workspace, "app-settings.json");

  const calledUrls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calledUrls.push(url);
    if (url.endsWith("/responses")) {
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "from responses" }] }],
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      });
    }
    if (url.endsWith("/messages")) {
      return Response.json({
        content: [{ type: "text", text: "from anthropic" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 6, output_tokens: 3 },
      });
    }
    return new Response("not found", { status: 404 });
  };

  t.after(() => {
    globalThis.fetch = originalFetch;
    updateLlmSettings({
      vllmApiUrl: previous.vllmApiUrl,
      vllmApiKey: previous.vllmApiKey,
      apiProtocol: previous.apiProtocol,
      modelName: previous.modelName,
      models: previous.models,
      maxTokens: previous.maxTokens,
      maxAgentIterations: previous.maxAgentIterations,
      systemPrompt: previous.systemPrompt,
    });
    config.appSettingsPath = previousSettingsPath;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const saved = updateLlmSettings({
    vllmApiUrl: "https://api.openai.com/v1",
    vllmApiKey: "sk-oai",
    apiProtocol: "openai-responses",
    modelName: "gpt-5",
    models: [
      {
        modelName: "claude-sonnet-4-5",
        apiUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant",
        apiProtocol: "anthropic-messages",
      },
    ],
    maxTokens: 1024,
    maxAgentIterations: 10,
  });

  assert.equal(saved.apiProtocol, "openai-responses");
  assert.equal(resolveModelEndpoint("gpt-5").apiProtocol, "openai-responses");
  assert.equal(resolveModelEndpoint("claude-sonnet-4-5").apiProtocol, "anthropic-messages");
  assert.equal(resolveEffectiveProviderId("openai-responses"), "openai-responses");
  assert.equal(resolveEffectiveProviderId("anthropic-messages"), "anthropic-messages");
  assert.equal(resolveEffectiveProviderId("openai-completions"), "openai-compatible");

  const r1 = await processModelTurn({
    apiUrl: resolveModelEndpoint("gpt-5").apiUrl,
    apiKey: resolveModelEndpoint("gpt-5").apiKey,
    model: "gpt-5",
    providerId: resolveEffectiveProviderId(resolveModelEndpoint("gpt-5").apiProtocol),
    messages: [{ role: "user", content: "hello" }],
    fallbackMaxOutputTokens: 256,
    maxOutputTokens: 256,
    contextAudit: { storeWorkspaceDir: workspace, scope: { kind: "workspace", scopeId: "workspace" }, purpose: "agent_turn", agentId: "code" },
  });
  assert.equal(r1.response.choices[0].message.content, "from responses");

  const r2 = await processModelTurn({
    apiUrl: resolveModelEndpoint("claude-sonnet-4-5").apiUrl,
    apiKey: resolveModelEndpoint("claude-sonnet-4-5").apiKey,
    model: "claude-sonnet-4-5",
    providerId: resolveEffectiveProviderId(resolveModelEndpoint("claude-sonnet-4-5").apiProtocol),
    messages: [{ role: "user", content: "hello" }],
    fallbackMaxOutputTokens: 256,
    maxOutputTokens: 256,
    contextAudit: { storeWorkspaceDir: workspace, scope: { kind: "workspace", scopeId: "workspace" }, purpose: "agent_turn", agentId: "code" },
  });
  assert.equal(r2.response.choices[0].message.content, "from anthropic");
  assert.deepEqual(calledUrls, [
    "https://api.openai.com/v1/responses",
    "https://api.anthropic.com/v1/messages",
  ]);
});

test("OpenAI Responses API sends prompt_cache_key & reasoning, parses cached/reasoning tokens, and downgrades on 400", async (t) => {
  const body = buildResponsesRequestBody({
    apiUrl: "https://api.openai.com/v1",
    model: "gpt-5",
    systemPrompt: "Be concise.",
    messages: [{ role: "user", content: "Solve it" }],
    maxTokens: 1024,
    promptCacheKey: "ws-conv-hash-123",
    reasoning: { effort: "high", summary: "concise" },
  });
  assert.equal(body.prompt_cache_key, "ws-conv-hash-123");
  assert.deepEqual(body.reasoning, { effort: "high", summary: "concise" });

  const jsonResp = Response.json({
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
    usage: {
      input_tokens: 120,
      output_tokens: 40,
      total_tokens: 160,
      input_tokens_details: { cached_tokens: 80 },
      output_tokens_details: { reasoning_tokens: 25 },
    },
  });
  const parsed = await readOpenAIResponsesResponse(jsonResp);
  assert.deepEqual(parsed.usage, {
    prompt_tokens: 120,
    completion_tokens: 40,
    total_tokens: 160,
    prompt_cache_hit_tokens: 80,
    prompt_tokens_details: { cached_tokens: 80 },
    completion_tokens_details: { reasoning_tokens: 25 },
  });

  // Verify 400 downgrade for proxies that reject prompt_cache_key or cache_control.
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "crewforge-downgrade-"));
  const originalFetch = globalThis.fetch;
  const capturedBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const reqBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    capturedBodies.push(reqBody);
    if (url.endsWith("/responses") && "prompt_cache_key" in reqBody) {
      return new Response('{"error":"Unknown parameter: prompt_cache_key"}', { status: 400 });
    }
    if (url.endsWith("/responses")) {
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok-responses" }] }],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      });
    }
    if (url.endsWith("/messages") && Array.isArray(reqBody.system)) {
      return new Response('{"error":"Unsupported field: cache_control"}', { status: 400 });
    }
    return Response.json({
      content: [{ type: "text", text: "ok-anthropic" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 2 },
    });
  };
  const previous = getLlmSettings();
  const previousSettingsPath = config.appSettingsPath;
  config.appSettingsPath = path.join(workspace, "app-settings.json");
  t.after(() => {
    globalThis.fetch = originalFetch;
    updateLlmSettings({
      vllmApiUrl: previous.vllmApiUrl,
      vllmApiKey: previous.vllmApiKey,
      apiProtocol: previous.apiProtocol,
      modelName: previous.modelName,
      models: previous.models,
      maxTokens: previous.maxTokens,
      maxAgentIterations: previous.maxAgentIterations,
      systemPrompt: previous.systemPrompt,
      reasoningEffort: previous.reasoningEffort ?? null,
      reasoningSummary: previous.reasoningSummary ?? null,
    });
    config.appSettingsPath = previousSettingsPath;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const rResp = await processModelTurn({
    apiUrl: "https://proxy.example/v1",
    apiKey: "sk-test",
    model: "gpt-5",
    providerId: "openai-responses",
    promptCacheKey: "key-abc",
    reasoning: { effort: "medium", summary: "auto" },
    messages: [{ role: "user", content: "hi" }],
    fallbackMaxOutputTokens: 256,
    maxOutputTokens: 256,
    contextAudit: { storeWorkspaceDir: workspace, scope: { kind: "workspace", scopeId: "workspace" }, purpose: "agent_turn", agentId: "code" },
  });
  assert.equal(rResp.response.choices[0].message.content, "ok-responses");
  assert.equal(capturedBodies[0].prompt_cache_key, "key-abc");
  assert.equal(capturedBodies[1].prompt_cache_key, undefined);
  assert.deepEqual(capturedBodies[1].reasoning, { effort: "medium", summary: "auto" });

  const rAnt = await processModelTurn({
    apiUrl: "https://proxy.example/v1",
    apiKey: "sk-ant",
    model: "claude-sonnet-4-5",
    providerId: "anthropic-messages",
    systemPrompt: "Sys",
    messages: [{ role: "user", content: "hi" }],
    fallbackMaxOutputTokens: 256,
    maxOutputTokens: 256,
    contextAudit: { storeWorkspaceDir: workspace, scope: { kind: "workspace", scopeId: "workspace" }, purpose: "agent_turn", agentId: "code" },
  });
  assert.equal(rAnt.response.choices[0].message.content, "ok-anthropic");
  assert.ok(Array.isArray(capturedBodies[2].system));
  assert.equal(capturedBodies[3].system, "Sys");

  // Config persists reasoningEffort & reasoningSummary per default & additional models.
  updateLlmSettings({
    vllmApiUrl: "https://api.openai.com/v1",
    vllmApiKey: "sk-oai",
    apiProtocol: "openai-responses",
    modelName: "gpt-5",
    reasoningEffort: "high",
    reasoningSummary: "concise",
    models: [
      {
        modelName: "o4-mini",
        apiUrl: "https://api.openai.com/v1",
        apiKey: "sk-oai",
        apiProtocol: "openai-responses",
        reasoningEffort: "low",
      },
    ],
    maxTokens: 1024,
    maxAgentIterations: 10,
  });
  assert.deepEqual(resolveModelReasoning("gpt-5"), { effort: "high", summary: "concise" });
  assert.deepEqual(resolveModelReasoning("o4-mini"), { effort: "low" });
});
