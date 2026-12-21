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

function toResponsesInputParts(
  content: string | null | ProviderContentPart[],
  role: "user" | "assistant"
): Array<Record<string, unknown>> {
  const textType = role === "assistant" ? "output_text" : "input_text";
  if (typeof content === "string") {
    return content ? [{ type: textType, text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const parts: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (part.type === "text") {
      parts.push({ type: textType, text: part.text });
    } else if (part.type === "image_url") {
      parts.push({ type: "input_image", image_url: part.image_url.url });
    } else if (part.type === "file") {
      parts.push({
        type: "input_file",
        filename: part.file.filename,
        file_data: part.file.file_data,
      });
    }
  }
  return parts;
}

function buildResponsesInput(
  materialized: MaterializedMessage[]
): { extraInstructions: string[]; input: Array<Record<string, unknown>> } {
  const extraInstructions: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const message of materialized) {
    if (message.role === "system") {
      if (typeof message.content === "string" && message.content.trim()) {
        extraInstructions.push(message.content.trim());
      }
      continue;
    }

    if (message.role === "tool") {
      const output =
        typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content ?? "");
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id || "tool-call-0",
        output,
      });
      continue;
    }

    if (message.role === "assistant") {
      const textParts = toResponsesInputParts(message.content, "assistant");
      if (textParts.length > 0) {
        input.push({
          type: "message",
          role: "assistant",
          content: textParts,
        });
      }
      for (const tc of message.tool_calls || []) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments || "{}",
        });
      }
      continue;
    }

    // user
    const userParts = toResponsesInputParts(message.content, "user");
    input.push({
      type: "message",
      role: "user",
      content: userParts.length > 0 ? userParts : [{ type: "input_text", text: "" }],
    });
  }

  return { extraInstructions, input };
}

export function buildResponsesRequestBody(
  options: ChatCompletionOptions
): Record<string, unknown> {
  const materialized = materializeMessages(options);
  const { extraInstructions, input } = buildResponsesInput(materialized);
  const instructions = [options.systemPrompt?.trim(), ...extraInstructions]
    .filter((entry): entry is string => Boolean(entry))
    .join("\n\n");

  const body: Record<string, unknown> = {
    model: options.model,
    input,
    max_output_tokens: options.maxTokens,
  };

  if (instructions) {
    body.instructions = instructions;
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
  if (options.promptCacheKey && options.promptCacheKey.trim()) {
    body.prompt_cache_key = options.promptCacheKey.trim();
  }
  if (options.reasoning) {
    const reasoning: Record<string, unknown> = {};
    if (options.reasoning.effort) reasoning.effort = options.reasoning.effort;
    if (options.reasoning.summary) reasoning.summary = options.reasoning.summary;
    if (Object.keys(reasoning).length > 0) {
      body.reasoning = reasoning;
    }
  }
  if (options.tools?.length) {
    body.tools = options.tools.map((tool) => ({
      type: "function",
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    }));
  }

  return body;
}

export async function callOpenAIResponses(
  options: ChatCompletionOptions
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (options.apiKey) {
    headers.Authorization = `Bearer ${options.apiKey}`;
  }
  const baseUrl = options.apiUrl.replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/responses") ? baseUrl : `${baseUrl}/responses`;
  return fetchWithRequestTimeout(
    endpoint,
    {
      method: "POST",
      headers,
      body: JSON.stringify(buildResponsesRequestBody(options)),
    },
    { requestTimeoutMs: options.requestTimeoutMs, signal: options.signal }
  );
}

function mapResponsesUsage(raw: unknown): OpenAIResponse["usage"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const input = typeof u.input_tokens === "number" ? u.input_tokens : undefined;
  const output = typeof u.output_tokens === "number" ? u.output_tokens : undefined;
  const total = typeof u.total_tokens === "number" ? u.total_tokens : undefined;
  if (input === undefined && output === undefined && total === undefined) return undefined;
  const inputDetails = u.input_tokens_details as Record<string, unknown> | undefined;
  const cachedTokens = typeof inputDetails?.cached_tokens === "number" ? inputDetails.cached_tokens : undefined;
  const outputDetails = u.output_tokens_details as Record<string, unknown> | undefined;
  const reasoningTokens = typeof outputDetails?.reasoning_tokens === "number" ? outputDetails.reasoning_tokens : undefined;
  return {
    ...(input !== undefined ? { prompt_tokens: input } : {}),
    ...(output !== undefined ? { completion_tokens: output } : {}),
    ...(total !== undefined
      ? { total_tokens: total }
      : input !== undefined && output !== undefined
        ? { total_tokens: input + output }
        : {}),
    ...(typeof cachedTokens === "number" && cachedTokens > 0
      ? {
          prompt_cache_hit_tokens: cachedTokens,
          prompt_tokens_details: { cached_tokens: cachedTokens },
        }
      : {}),
    ...(typeof reasoningTokens === "number" && reasoningTokens > 0
      ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } }
      : {}),
  };
}

function resolveResponsesFinishReason(
  status: unknown,
  incompleteReason: unknown,
  hasToolCalls: boolean
): "stop" | "tool_calls" | "length" | null {
  if (status === "incomplete" && incompleteReason === "max_output_tokens") {
    return "length";
  }
  if (hasToolCalls) return "tool_calls";
  if (status === "completed" || status === "incomplete") return "stop";
  return null;
}

export async function readOpenAIResponsesResponse(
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
    const outputItems = Array.isArray(payload.output) ? payload.output : [];
    for (const rawItem of outputItems) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part && typeof part === "object") {
            const p = part as Record<string, unknown>;
            if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
              content += p.text;
            }
          }
        }
      } else if (item.type === "reasoning" && Array.isArray(item.summary)) {
        for (const summary of item.summary) {
          if (summary && typeof summary === "object" && typeof (summary as Record<string, unknown>).text === "string") {
            const text = (summary as Record<string, unknown>).text as string;
            reasoning += text;
            callbacks.onReasoningDelta?.(text);
          }
        }
      } else if (item.type === "function_call") {
        toolCalls.push({
          id: typeof item.call_id === "string" && item.call_id
            ? item.call_id
            : typeof item.id === "string" && item.id
              ? item.id
              : `call-${toolCalls.length}`,
          type: "function",
          function: {
            name: typeof item.name === "string" ? item.name : "",
            arguments: typeof item.arguments === "string" ? item.arguments : "{}",
          },
        });
      }
    }
    if (!content && typeof payload.output_text === "string") {
      content = payload.output_text;
    }
    const usage = mapResponsesUsage(payload.usage);
    const incompleteDetails = payload.incomplete_details as Record<string, unknown> | undefined;
    const finishReason = resolveResponsesFinishReason(
      payload.status || "completed",
      incompleteDetails?.reason,
      toolCalls.length > 0
    );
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
  let usage: OpenAIResponse["usage"];
  const toolCallsByIndex = new Map<number, OpenAIToolCall>();
  const toolIndexByItemId = new Map<string, number>();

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
        `Invalid Responses API SSE payload: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const eventType = typeof payload.type === "string" ? payload.type : frame.event || "";

    if (eventType === "response.output_text.delta" && typeof payload.delta === "string") {
      content += payload.delta;
      callbacks.onContentDelta?.(payload.delta);
    } else if (
      (eventType === "response.reasoning_summary_text.delta" || eventType === "response.reasoning_text.delta") &&
      typeof payload.delta === "string"
    ) {
      reasoning += payload.delta;
      callbacks.onReasoningDelta?.(payload.delta);
    } else if (eventType === "response.output_item.added") {
      const item = payload.item as Record<string, unknown> | undefined;
      const outputIndex = typeof payload.output_index === "number" ? payload.output_index : toolCallsByIndex.size;
      if (item && item.type === "function_call") {
        const callId =
          typeof item.call_id === "string" && item.call_id
            ? item.call_id
            : typeof item.id === "string" && item.id
              ? item.id
              : `call-${outputIndex}`;
        toolCallsByIndex.set(outputIndex, {
          id: callId,
          type: "function",
          function: {
            name: typeof item.name === "string" ? item.name : "",
            arguments: typeof item.arguments === "string" ? item.arguments : "",
          },
        });
        if (typeof item.id === "string" && item.id) {
          toolIndexByItemId.set(item.id, outputIndex);
        }
      }
    } else if (eventType === "response.function_call_arguments.delta") {
      const outputIndex =
        typeof payload.output_index === "number"
          ? payload.output_index
          : typeof payload.item_id === "string" && toolIndexByItemId.has(payload.item_id)
            ? toolIndexByItemId.get(payload.item_id)!
            : 0;
      const existing = toolCallsByIndex.get(outputIndex) || {
        id: typeof payload.call_id === "string" ? payload.call_id : `call-${outputIndex}`,
        type: "function" as const,
        function: { name: typeof payload.name === "string" ? payload.name : "", arguments: "" },
      };
      if (typeof payload.delta === "string") {
        existing.function.arguments += payload.delta;
        callbacks.onToolCallDelta?.(payload.delta, outputIndex);
      }
      toolCallsByIndex.set(outputIndex, existing);
    } else if (eventType === "response.function_call_arguments.done") {
      const outputIndex =
        typeof payload.output_index === "number"
          ? payload.output_index
          : typeof payload.item_id === "string" && toolIndexByItemId.has(payload.item_id)
            ? toolIndexByItemId.get(payload.item_id)!
            : 0;
      const existing = toolCallsByIndex.get(outputIndex);
      if (existing) {
        if (!existing.function.name && typeof payload.name === "string") {
          existing.function.name = payload.name;
        }
        if (!existing.function.arguments && typeof payload.arguments === "string") {
          existing.function.arguments = payload.arguments;
        }
      }
    } else if (eventType === "response.output_item.done") {
      const item = payload.item as Record<string, unknown> | undefined;
      const outputIndex = typeof payload.output_index === "number" ? payload.output_index : toolCallsByIndex.size;
      if (item && item.type === "function_call") {
        const existing = toolCallsByIndex.get(outputIndex);
        const callId =
          typeof item.call_id === "string" && item.call_id
            ? item.call_id
            : existing?.id || (typeof item.id === "string" ? item.id : `call-${outputIndex}`);
        toolCallsByIndex.set(outputIndex, {
          id: callId,
          type: "function",
          function: {
            name: typeof item.name === "string" && item.name ? item.name : existing?.function.name || "",
            arguments:
              typeof item.arguments === "string" && item.arguments
                ? item.arguments
                : existing?.function.arguments || "{}",
          },
        });
      }
    } else if (eventType === "response.completed" || eventType === "response.incomplete") {
      const resp = payload.response as Record<string, unknown> | undefined;
      if (resp?.usage) usage = mapResponsesUsage(resp.usage);
      const incompleteDetails = resp?.incomplete_details as Record<string, unknown> | undefined;
      const status = typeof resp?.status === "string" ? resp.status : eventType === "response.incomplete" ? "incomplete" : "completed";
      finishReason = resolveResponsesFinishReason(status, incompleteDetails?.reason, toolCallsByIndex.size > 0);
    } else if (eventType === "response.failed" || eventType === "error") {
      const resp = payload.response as Record<string, unknown> | undefined;
      const errObj = (resp?.error || payload.error) as Record<string, unknown> | undefined;
      const errMsg = typeof errObj?.message === "string" ? errObj.message : "Responses API stream failed";
      throw new ProviderRequestError({
        code: "server_error",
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
    .map(([, call]) => call);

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
