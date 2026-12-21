import {
  fetchWithRequestTimeout,
  materializeMessages,
  readSseEvents,
  resolvePositiveTimeoutMs,
  type ChatCompletionOptions,
  type ChatCompletionStreamCallbacks,
  type MaterializedMessage,
  type ProviderContentPart,
} from "./llm.js";
import { ProviderRequestError } from "./providerErrors.js";
import type { OpenAIResponse, OpenAIToolCall } from "./types.js";

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;
const ANTHROPIC_API_VERSION = "2023-06-01";

function parseDataUrl(url: string): { mediaType: string; data: string } | null {
  const match = url.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  return { mediaType: match[1], data: match[2] };
}

function safeParseToolInput(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function toAnthropicContentBlocks(
  content: string | null | ProviderContentPart[]
): Array<Record<string, unknown>> {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text) blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image_url") {
      const parsed = parseDataUrl(part.image_url.url);
      if (parsed) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
        });
      } else {
        blocks.push({
          type: "image",
          source: { type: "url", url: part.image_url.url },
        });
      }
    } else if (part.type === "file") {
      const parsed = parseDataUrl(part.file.file_data);
      if (parsed) {
        blocks.push({
          type: "document",
          source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
        });
      }
    }
  }
  return blocks;
}

interface AnthropicWireMessage {
  role: "user" | "assistant";
  content: Array<Record<string, unknown>>;
}

function buildAnthropicMessages(
  materialized: MaterializedMessage[]
): { extraSystem: string[]; messages: AnthropicWireMessage[] } {
  const extraSystem: string[] = [];
  const messages: AnthropicWireMessage[] = [];

  const pushBlocks = (role: "user" | "assistant", blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  for (const message of materialized) {
    if (message.role === "system") {
      if (typeof message.content === "string" && message.content.trim()) {
        extraSystem.push(message.content.trim());
      }
      continue;
    }

    if (message.role === "tool") {
      const text =
        typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content ?? "");
      pushBlocks("user", [
        {
          type: "tool_result",
          tool_use_id: message.tool_call_id || "tool-call-0",
          content: text,
        },
      ]);
      continue;
    }

    if (message.role === "assistant") {
      const blocks = toAnthropicContentBlocks(message.content);
      for (const tc of message.tool_calls || []) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: safeParseToolInput(tc.function.arguments),
        });
      }
      if (blocks.length > 0) {
        pushBlocks("assistant", blocks);
      }
      continue;
    }

    // user
    const userBlocks = toAnthropicContentBlocks(message.content);
    pushBlocks("user", userBlocks.length > 0 ? userBlocks : [{ type: "text", text: "" }]);
  }

  return { extraSystem, messages };
}

export function buildAnthropicRequestBody(
  options: ChatCompletionOptions
): Record<string, unknown> {
  const materialized = materializeMessages(options);
  const { extraSystem, messages } = buildAnthropicMessages(materialized);
  const systemText = [options.systemPrompt?.trim(), ...extraSystem]
    .filter((entry): entry is string => Boolean(entry))
    .join("\n\n");
  const enableCaching = options.promptCaching !== false;

  const wireMessages: AnthropicWireMessage[] = messages.map((msg) => ({
    role: msg.role,
    content: msg.content.map((block) => ({ ...block })),
  }));

  if (enableCaching) {
    // Mark the last block of the most recent user message (which holds user input
    // or the latest tool_result batch) as an ephemeral cache breakpoint so multi-turn
    // tool loops reuse the cached conversation prefix.
    for (let i = wireMessages.length - 1; i >= 0; i -= 1) {
      const candidate = wireMessages[i];
      if (candidate.role === "user" && candidate.content.length > 0) {
        const lastIdx = candidate.content.length - 1;
        candidate.content[lastIdx] = {
          ...candidate.content[lastIdx],
          cache_control: { type: "ephemeral" },
        };
        break;
      }
    }
  }

  const body: Record<string, unknown> = {
    model: options.model,
    max_tokens: options.maxTokens,
    messages: wireMessages,
  };

  if (systemText) {
    body.system = enableCaching
      ? [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }]
      : systemText;
  }
  if (typeof options.temperature === "number") {
    body.temperature = options.temperature;
  }
  if (typeof options.topP === "number") {
    body.top_p = options.topP;
  }
  if (typeof options.stream === "boolean") {
    body.stream = options.stream;
  }
  if (options.tools?.length) {
    body.tools = options.tools.map((tool, index) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters || { type: "object", properties: {} },
      ...(enableCaching && index === options.tools!.length - 1
        ? { cache_control: { type: "ephemeral" } }
        : {}),
    }));
  }

  return body;
}

export async function callAnthropicMessages(
  options: ChatCompletionOptions
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "anthropic-version": ANTHROPIC_API_VERSION,
  };
  if (options.apiKey) {
    headers["x-api-key"] = options.apiKey;
  }
  const baseUrl = options.apiUrl.replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/messages") ? baseUrl : `${baseUrl}/messages`;
  return fetchWithRequestTimeout(
    endpoint,
    {
      method: "POST",
      headers,
      body: JSON.stringify(buildAnthropicRequestBody(options)),
    },
    { requestTimeoutMs: options.requestTimeoutMs, signal: options.signal }
  );
}

function mapAnthropicStopReason(
  stopReason: unknown,
  hasToolCalls: boolean
): "stop" | "tool_calls" | "length" | null {
  if (stopReason === "tool_use") return "tool_calls";
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "end_turn" || stopReason === "stop_sequence" || stopReason === "refusal") {
    return hasToolCalls ? "tool_calls" : "stop";
  }
  return null;
}

function computeAnthropicPromptTokens(usage: Record<string, unknown> | undefined): number | undefined {
  if (!usage) return undefined;
  const base = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
  const cacheRead = typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
  const cacheCreation = typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
  if (typeof usage.input_tokens !== "number" && cacheRead === 0 && cacheCreation === 0) return undefined;
  return base + cacheRead + cacheCreation;
}

function buildAnthropicUsageObject(
  promptTokens: number | undefined,
  completionTokens: number | undefined,
  cacheReadTokens: number | undefined,
  cacheCreationTokens: number | undefined
): OpenAIResponse["usage"] | undefined {
  if (promptTokens === undefined && completionTokens === undefined) return undefined;
  return {
    ...(promptTokens !== undefined ? { prompt_tokens: promptTokens } : {}),
    ...(completionTokens !== undefined ? { completion_tokens: completionTokens } : {}),
    ...(promptTokens !== undefined && completionTokens !== undefined
      ? { total_tokens: promptTokens + completionTokens }
      : {}),
    ...(typeof cacheReadTokens === "number" && cacheReadTokens > 0
      ? {
          prompt_cache_hit_tokens: cacheReadTokens,
          prompt_tokens_details: { cached_tokens: cacheReadTokens },
        }
      : {}),
    ...(typeof cacheCreationTokens === "number" && cacheCreationTokens > 0
      ? { prompt_cache_creation_tokens: cacheCreationTokens }
      : {}),
  };
}

export async function readAnthropicMessagesResponse(
  response: Response,
  callbacks: ChatCompletionStreamCallbacks = {},
  signal?: AbortSignal
): Promise<OpenAIResponse> {
  signal?.throwIfAborted();
  const contentType = response.headers.get("content-type")?.toLowerCase() || "";
  if (!contentType.includes("text/event-stream")) {
    const payload = (await response.json()) as Record<string, unknown>;
    let content = "";
    let reasoning = "";
    const toolCalls: OpenAIToolCall[] = [];
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    for (const rawBlock of blocks) {
      if (!rawBlock || typeof rawBlock !== "object") continue;
      const block = rawBlock as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") {
        content += block.text;
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        reasoning += block.thinking;
        callbacks.onReasoningDelta?.(block.thinking);
      } else if (block.type === "tool_use") {
        toolCalls.push({
          id: typeof block.id === "string" && block.id ? block.id : `toolu-${toolCalls.length}`,
          type: "function",
          function: {
            name: typeof block.name === "string" ? block.name : "",
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }
    const rawUsage = payload.usage as Record<string, unknown> | undefined;
    const promptTokens = computeAnthropicPromptTokens(rawUsage);
    const completionTokens = typeof rawUsage?.output_tokens === "number" ? rawUsage.output_tokens : undefined;
    const cacheReadTokens = typeof rawUsage?.cache_read_input_tokens === "number" ? rawUsage.cache_read_input_tokens : undefined;
    const cacheCreationTokens = typeof rawUsage?.cache_creation_input_tokens === "number" ? rawUsage.cache_creation_input_tokens : undefined;
    const usage = buildAnthropicUsageObject(promptTokens, completionTokens, cacheReadTokens, cacheCreationTokens);
    const finishReason = mapAnthropicStopReason(payload.stop_reason, toolCalls.length > 0);
    return {
      choices: [
        {
          message: {
            role: "assistant",
            content: content || (reasoning ? `<think>${reasoning}</think>` : null),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finishReason,
        },
      ],
      ...(usage ? { usage } : {}),
    };
  }

  if (!response.body) throw new Error("Streaming response body was empty");

  let content = "";
  let reasoning = "";
  let finishReason: "stop" | "tool_calls" | "length" | null = null;
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheCreationTokens: number | undefined;
  const toolCallsByIndex = new Map<number, OpenAIToolCall>();

  const idleTimeoutMs = resolvePositiveTimeoutMs(
    callbacks.streamIdleTimeoutMs,
    process.env.LLM_STREAM_IDLE_TIMEOUT_MS,
    DEFAULT_STREAM_IDLE_TIMEOUT_MS
  );

  for await (const frame of readSseEvents(response.body, signal, idleTimeoutMs)) {
    if (frame.data === "[DONE]") break;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(frame.data) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `Invalid Anthropic SSE payload: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const eventType = typeof payload.type === "string" ? payload.type : frame.event || "";

    if (eventType === "message_start") {
      const msg = payload.message as Record<string, unknown> | undefined;
      const msgUsage = msg?.usage as Record<string, unknown> | undefined;
      const parsedPrompt = computeAnthropicPromptTokens(msgUsage);
      if (parsedPrompt !== undefined) promptTokens = parsedPrompt;
      if (typeof msgUsage?.output_tokens === "number") completionTokens = msgUsage.output_tokens;
      if (typeof msgUsage?.cache_read_input_tokens === "number") cacheReadTokens = msgUsage.cache_read_input_tokens;
      if (typeof msgUsage?.cache_creation_input_tokens === "number") cacheCreationTokens = msgUsage.cache_creation_input_tokens;
    } else if (eventType === "content_block_start") {
      const index = typeof payload.index === "number" ? payload.index : toolCallsByIndex.size;
      const block = payload.content_block as Record<string, unknown> | undefined;
      if (!block) continue;
      if (block.type === "tool_use") {
        toolCallsByIndex.set(index, {
          id: typeof block.id === "string" && block.id ? block.id : `toolu-${index}`,
          type: "function",
          function: {
            name: typeof block.name === "string" ? block.name : "",
            arguments: "",
          },
        });
      } else if (block.type === "text" && typeof block.text === "string" && block.text) {
        content += block.text;
        callbacks.onContentDelta?.(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
        reasoning += block.thinking;
        callbacks.onReasoningDelta?.(block.thinking);
      }
    } else if (eventType === "content_block_delta") {
      const index = typeof payload.index === "number" ? payload.index : 0;
      const delta = payload.delta as Record<string, unknown> | undefined;
      if (!delta) continue;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        content += delta.text;
        callbacks.onContentDelta?.(delta.text);
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        reasoning += delta.thinking;
        callbacks.onReasoningDelta?.(delta.thinking);
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const existing = toolCallsByIndex.get(index);
        if (existing) {
          existing.function.arguments += delta.partial_json;
          callbacks.onToolCallDelta?.(delta.partial_json, index);
        }
      }
    } else if (eventType === "content_block_stop") {
      const index = typeof payload.index === "number" ? payload.index : -1;
      const existing = toolCallsByIndex.get(index);
      if (existing && !existing.function.arguments.trim()) {
        existing.function.arguments = "{}";
      }
    } else if (eventType === "message_delta") {
      const delta = payload.delta as Record<string, unknown> | undefined;
      const mapped = mapAnthropicStopReason(delta?.stop_reason, toolCallsByIndex.size > 0);
      if (mapped) finishReason = mapped;
      const deltaUsage = payload.usage as Record<string, unknown> | undefined;
      if (typeof deltaUsage?.output_tokens === "number") {
        completionTokens = deltaUsage.output_tokens;
      }
    } else if (eventType === "error") {
      const errObj = payload.error as Record<string, unknown> | undefined;
      const errMsg = typeof errObj?.message === "string" ? errObj.message : "Anthropic Messages stream failed";
      throw new ProviderRequestError({
        code: errObj?.type === "rate_limit_error" ? "rate_limit" : "server_error",
        message: errMsg,
        attempts: 1,
        retryable: true,
        recoverable: true,
      });
    }
  }

  signal?.throwIfAborted();
  const assembledToolCalls = [...toolCallsByIndex.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, call]) => ({
      ...call,
      function: {
        ...call.function,
        arguments: call.function.arguments || "{}",
      },
    }));

  const usage = buildAnthropicUsageObject(promptTokens, completionTokens, cacheReadTokens, cacheCreationTokens);

  return {
    choices: [
      {
        message: {
          role: "assistant",
          content: content || (reasoning ? `<think>${reasoning}</think>` : null),
          ...(assembledToolCalls.length > 0 ? { tool_calls: assembledToolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    ...(usage ? { usage } : {}),
  };
}
