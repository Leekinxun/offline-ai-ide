import type { OpenAIResponse } from "./types.js";

export type ModelResponseDecision =
  | { type: "allow" }
  | { type: "replace_text"; text: string }
  | { type: "retry"; reason?: string }
  | { type: "follow_up"; text: string }
  | { type: "reject"; reason?: string };

export class ModelResponseDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelResponseDecisionError";
  }
}

const DECISION_PRIORITY: Record<ModelResponseDecision["type"], number> = {
  allow: 1,
  replace_text: 2,
  follow_up: 3,
  retry: 4,
  reject: 5,
};

/** Resolve multiple hook decisions with deterministic fail-closed precedence. */
export function combineModelResponseDecisions(
  decisions: readonly ModelResponseDecision[]
): ModelResponseDecision | undefined {
  if (decisions.length === 0) return undefined;
  return decisions.reduce((selected, candidate) =>
    DECISION_PRIORITY[candidate.type] > DECISION_PRIORITY[selected.type] ? candidate : selected
  );
}

/** Validate an untrusted decision and return only its declared fields. */
export function validateModelResponseDecision(value: unknown): ModelResponseDecision {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new ModelResponseDecisionError("Model response decision must be an object with a type");
  }
  switch (value.type) {
    case "allow":
      return { type: "allow" };
    case "replace_text":
      if (typeof value.text !== "string") throw new ModelResponseDecisionError("replace_text decision requires text");
      return { type: "replace_text", text: value.text };
    case "retry":
      if (value.reason !== undefined && typeof value.reason !== "string") throw new ModelResponseDecisionError("retry reason must be a string");
      return value.reason === undefined ? { type: "retry" } : { type: "retry", reason: value.reason };
    case "follow_up":
      if (typeof value.text !== "string") throw new ModelResponseDecisionError("follow_up decision requires text");
      return { type: "follow_up", text: value.text };
    case "reject":
      if (value.reason !== undefined && typeof value.reason !== "string") throw new ModelResponseDecisionError("reject reason must be a string");
      return value.reason === undefined ? { type: "reject" } : { type: "reject", reason: value.reason };
    default:
      throw new ModelResponseDecisionError(`Unsupported model response decision: ${value.type}`);
  }
}

/** Apply a decision without mutating the provider response. */
export function applyModelResponseDecision(response: OpenAIResponse, decision: ModelResponseDecision): OpenAIResponse {
  const validated = validateModelResponseDecision(decision);
  if (validated.type === "allow" || validated.type === "follow_up") return response;
  if (validated.type === "replace_text") {
    return {
      ...response,
      choices: response.choices.map((choice) => ({
        ...choice,
        message: { ...choice.message, content: validated.text },
      })),
    };
  }
  return {
    ...response,
    choices: response.choices.map((choice) => {
      const { tool_calls: _toolCalls, ...message } = choice.message;
      return {
        ...choice,
        message,
        ...(choice.finish_reason === "tool_calls" ? { finish_reason: "stop" as const } : {}),
      };
    }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
