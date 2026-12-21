import type { ToolExecutionMode } from "./types.js";

export type { ToolExecutionMode } from "./types.js";

export interface ToolCallGroup<T> {
  mode: ToolExecutionMode;
  calls: T[];
}

type ToolWithExecutionMode = { executionMode?: ToolExecutionMode };

/** Missing or unrecognized host metadata fails closed to sequential execution. */
export function resolveToolExecutionMode(
  tool: ToolWithExecutionMode | null | undefined
): ToolExecutionMode {
  return tool?.executionMode === "parallel" ? "parallel" : "sequential";
}

export function scheduleToolCalls<T extends ToolWithExecutionMode>(
  calls: readonly T[]
): ToolCallGroup<T>[];
export function scheduleToolCalls<T>(
  calls: readonly T[],
  resolveMode: (call: T) => ToolExecutionMode
): ToolCallGroup<T>[];
export function scheduleToolCalls<T>(
  calls: readonly T[],
  resolveMode?: (call: T) => ToolExecutionMode
): ToolCallGroup<T>[] {
  const groups: ToolCallGroup<T>[] = [];
  for (const call of calls) {
    const resolvedMode = resolveMode ? resolveMode(call) : defaultExecutionMode(call);
    const mode: ToolExecutionMode = resolvedMode === "parallel" ? "parallel" : "sequential";
    const previous = groups[groups.length - 1];
    if (mode === "parallel" && previous?.mode === "parallel") {
      previous.calls.push(call);
    } else {
      groups.push({ mode, calls: [call] });
    }
  }
  return groups;
}

function defaultExecutionMode<T>(call: T): ToolExecutionMode {
  if (call && typeof call === "object" && "executionMode" in call) {
    return resolveToolExecutionMode(call as ToolWithExecutionMode);
  }
  return "sequential";
}
