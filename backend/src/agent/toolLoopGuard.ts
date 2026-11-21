import { createHash } from "node:crypto";

export type ToolLoopAction = "allow" | "warn" | "block";

export interface ToolLoopDecision {
  action: ToolLoopAction;
  consecutiveCount: number;
  fingerprint: string;
  cycleLength?: number;
  message?: string;
}

const POLLING_TOOL_NAMES = new Set([
  "process_poll",
  "task_list",
  "message_command",
]);

const MAX_HISTORY_WINDOW = 16;

export class ToolLoopGuard {
  private lastFingerprint?: string;
  private consecutiveCount = 0;
  private readonly recentFingerprints: string[] = [];

  constructor(
    private readonly warnAt = 3,
    private readonly blockAt = 4
  ) {
    if (warnAt < 2 || blockAt <= warnAt) {
      throw new Error("Tool loop thresholds must satisfy 2 <= warnAt < blockAt");
    }
  }

  inspect(name: string, input: Record<string, unknown>): ToolLoopDecision {
    const fingerprint = fingerprintToolCall(name, input);
    if (fingerprint === this.lastFingerprint) {
      this.consecutiveCount += 1;
    } else {
      this.lastFingerprint = fingerprint;
      this.consecutiveCount = 1;
    }

    this.recentFingerprints.push(fingerprint);
    if (this.recentFingerprints.length > MAX_HISTORY_WINDOW) {
      this.recentFingerprints.shift();
    }

    const isPollingTool = POLLING_TOOL_NAMES.has(name);
    const effectiveWarnAt = isPollingTool ? Math.max(this.warnAt, 10) : this.warnAt;
    const effectiveBlockAt = isPollingTool ? Math.max(this.blockAt, 15) : this.blockAt;

    if (this.consecutiveCount >= effectiveBlockAt) {
      return {
        action: "block",
        consecutiveCount: this.consecutiveCount,
        fingerprint,
        message: `Blocked identical tool call after ${this.consecutiveCount} consecutive attempts. Change the arguments or choose a different action.`,
      };
    }
    if (this.consecutiveCount >= effectiveWarnAt) {
      return {
        action: "warn",
        consecutiveCount: this.consecutiveCount,
        fingerprint,
        message: `Warning: this is identical tool call ${this.consecutiveCount} in a row. Do not repeat it again without changing the approach.`,
      };
    }

    // Detect 2-step and 3-step oscillation loops (e.g. A -> B -> A -> B -> A -> B)
    // unless the current call is a legitimate polling tool.
    if (!isPollingTool) {
      const cycle = detectRepeatingCycle(this.recentFingerprints);
      if (cycle) {
        if (cycle.repeats >= this.blockAt) {
          return {
            action: "block",
            consecutiveCount: this.consecutiveCount,
            fingerprint,
            cycleLength: cycle.period,
            message: `Blocked repeating ${cycle.period}-step tool call loop after ${cycle.repeats} cycles. Break the cycle by trying a different approach or summarizing the blocker.`,
          };
        }
        if (cycle.repeats >= this.warnAt) {
          return {
            action: "warn",
            consecutiveCount: this.consecutiveCount,
            fingerprint,
            cycleLength: cycle.period,
            message: `Warning: detected a repeating ${cycle.period}-step tool call cycle (${cycle.repeats}x). Change your strategy instead of oscillating between the same calls.`,
          };
        }
      }
    }

    return { action: "allow", consecutiveCount: this.consecutiveCount, fingerprint };
  }
}

function detectRepeatingCycle(
  history: readonly string[]
): { period: number; repeats: number } | null {
  for (const period of [2, 3]) {
    if (history.length < period * 2) continue;
    const tailStart = history.length - period;
    // Ignore degenerate cycles where every element in the period is identical
    // (those are already handled by consecutiveCount).
    let allSame = true;
    for (let offset = 1; offset < period; offset += 1) {
      if (history[tailStart + offset] !== history[tailStart]) {
        allSame = false;
        break;
      }
    }
    if (allSame) continue;

    let repeats = 1;
    for (let cursor = tailStart - period; cursor >= 0; cursor -= period) {
      let matched = true;
      for (let offset = 0; offset < period; offset += 1) {
        if (history[cursor + offset] !== history[tailStart + offset]) {
          matched = false;
          break;
        }
      }
      if (!matched) break;
      repeats += 1;
    }
    if (repeats >= 2) {
      return { period, repeats };
    }
  }
  return null;
}

export function fingerprintToolCall(
  name: string,
  input: Record<string, unknown>
): string {
  return createHash("sha256")
    .update(`${name}\n${stableStringify(input)}`)
    .digest("hex")
    .slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);
  return `{${entries.join(",")}}`;
}
