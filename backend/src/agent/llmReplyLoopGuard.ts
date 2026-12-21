export type LLMReplyLoopChannel = "text" | "reasoning" | "tool-call-arguments";

export interface LLMReplyLoopGuardOptions {
  minRepeats?: number;
  minPhraseWords?: number;
  minPhraseCharacters?: number;
  maxHistoryTokens?: number;
}

const DEFAULT_MIN_REPEATS = 3;
const DEFAULT_MIN_PHRASE_WORDS = 3;
const DEFAULT_MIN_PHRASE_CHARACTERS = 12;
const DEFAULT_MAX_HISTORY_TOKENS = 512;
const MAX_PHRASE_TOKENS = 128;
const MAX_TOOL_ARGUMENT_BUFFER = 16_384;
const MAX_TOOL_ARGUMENT_PERIOD = 2_048;
const MIN_TOOL_ARGUMENT_PERIOD = 8;
const MAX_TOOL_ARGUMENT_HISTORY = 16;

export class LLMReplyLoopGuardError extends Error {
  constructor(
    readonly channel: LLMReplyLoopChannel,
    readonly repetitions: number,
    readonly sample: string
  ) {
    super(`Detected a repetitive ${channel} loop after ${repetitions} repetitions: ${sample}`);
    this.name = "LLMReplyLoopGuardError";
  }
}

/** Detects repeated model output without treating ordinary syntax as a loop. */
export class LLMReplyLoopGuard {
  private readonly minRepeats: number;
  private readonly minPhraseWords: number;
  private readonly minPhraseCharacters: number;
  private readonly maxHistoryTokens: number;
  private readonly prose: Record<"text" | "reasoning", { tokens: string[]; filter: FencedCodeFilter }> = {
    text: { tokens: [], filter: new FencedCodeFilter() },
    reasoning: { tokens: [], filter: new FencedCodeFilter() },
  };
  private readonly toolArgumentBuffers = new Map<number, string>();
  private readonly recentToolArguments: string[] = [];
  private failure?: LLMReplyLoopGuardError;

  constructor(options: LLMReplyLoopGuardOptions = {}) {
    this.minRepeats = options.minRepeats ?? DEFAULT_MIN_REPEATS;
    this.minPhraseWords = options.minPhraseWords ?? DEFAULT_MIN_PHRASE_WORDS;
    this.minPhraseCharacters = options.minPhraseCharacters ?? DEFAULT_MIN_PHRASE_CHARACTERS;
    this.maxHistoryTokens = options.maxHistoryTokens ?? DEFAULT_MAX_HISTORY_TOKENS;
    if (!Number.isInteger(this.minRepeats) || this.minRepeats < 2) {
      throw new RangeError("minRepeats must be an integer >= 2");
    }
    if (!Number.isInteger(this.minPhraseWords) || this.minPhraseWords < 2) {
      throw new RangeError("minPhraseWords must be an integer >= 2");
    }
    if (!Number.isInteger(this.minPhraseCharacters) || this.minPhraseCharacters < 1) {
      throw new RangeError("minPhraseCharacters must be an integer >= 1");
    }
    if (!Number.isInteger(this.maxHistoryTokens) || this.maxHistoryTokens < this.minPhraseWords * this.minRepeats) {
      throw new RangeError("maxHistoryTokens must fit the configured repetition window");
    }
  }

  feedText(text: string): void {
    this.feedProse("text", text);
  }

  feedReasoning(reasoning: string): void {
    this.feedProse("reasoning", reasoning);
  }

  feedToolCallArguments(argumentsText: string, index = 0): void {
    this.throwIfFailed();
    if (!argumentsText) return;
    const buffer = ((this.toolArgumentBuffers.get(index) ?? "") + argumentsText).slice(-MAX_TOOL_ARGUMENT_BUFFER);
    this.toolArgumentBuffers.set(index, buffer);
    this.trackCompleteToolArguments(index);
    this.trackRawToolArgumentLoop(index);
  }

  private feedProse(channel: "text" | "reasoning", value: string): void {
    this.throwIfFailed();
    if (!value) return;
    const state = this.prose[channel];
    for (const token of tokenize(state.filter.push(value))) state.tokens.push(token);
    if (state.tokens.length > this.maxHistoryTokens) {
      state.tokens.splice(0, state.tokens.length - this.maxHistoryTokens);
    }
    const loop = findRepeatedTokenTail(
      state.tokens,
      this.minRepeats,
      this.minPhraseWords,
      this.minPhraseCharacters
    );
    if (loop) throw this.fail(channel, loop.repetitions, loop.phrase);
  }

  private trackCompleteToolArguments(index: number): void {
    const value = (this.toolArgumentBuffers.get(index) ?? "").trim();
    if (!value) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return;
    }
    this.toolArgumentBuffers.delete(index);
    if (!parsed || typeof parsed !== "object") return;
    const fingerprint = stableStringify(parsed);
    if (fingerprint === "{}" || fingerprint === "[]") return;
    const repetitions = this.recentToolArguments.filter((entry) => entry === fingerprint).length + 1;
    this.recentToolArguments.push(fingerprint);
    if (this.recentToolArguments.length > MAX_TOOL_ARGUMENT_HISTORY) this.recentToolArguments.shift();
    if (repetitions >= this.minRepeats) {
      throw this.fail("tool-call-arguments", repetitions, fingerprint);
    }
  }

  private trackRawToolArgumentLoop(index: number): void {
    const value = (this.toolArgumentBuffers.get(index) ?? "").trim();
    if (value.length < MIN_TOOL_ARGUMENT_PERIOD * this.minRepeats) return;
    const loop = findRepeatedRawTail(value, this.minRepeats, MIN_TOOL_ARGUMENT_PERIOD);
    if (!loop) return;
    const repeatedJsonPrefix =
      (loop.phrase.trimStart().startsWith("{") || loop.phrase.trimStart().startsWith("[")) &&
      hasUnclosedString(loop.phrase);
    if (!couldBeSingleJsonDocument(value) || repeatedJsonPrefix) {
      throw this.fail("tool-call-arguments", loop.repetitions, loop.phrase);
    }
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }

  private fail(
    channel: LLMReplyLoopChannel,
    repetitions: number,
    sample: string
  ): LLMReplyLoopGuardError {
    const excerpt = sample.length > 160 ? `${sample.slice(0, 157)}...` : sample;
    this.failure = new LLMReplyLoopGuardError(channel, repetitions, excerpt);
    return this.failure;
  }
}

class FencedCodeFilter {
  private inFence = false;
  private pending = "";

  push(value: string): string {
    const input = this.pending + value;
    this.pending = "";
    let output = "";
    let cursor = 0;
    while (cursor < input.length) {
      const marker = input.indexOf("```", cursor);
      if (marker < 0) {
        const retained = this.partialMarkerSuffix(input, cursor);
        if (retained) {
          if (!this.inFence) output += input.slice(cursor, input.length - retained);
          this.pending = input.slice(input.length - retained);
        } else if (!this.inFence) {
          output += input.slice(cursor);
        }
        break;
      }
      if (!this.inFence) output += `${input.slice(cursor, marker)} `;
      else output += " ";
      this.inFence = !this.inFence;
      cursor = marker + 3;
    }
    return output;
  }

  private partialMarkerSuffix(value: string, from: number): number {
    for (let length = 2; length > 0; length -= 1) {
      if (value.length - length >= from && value.endsWith("```".slice(0, length))) return length;
    }
    return 0;
  }
}

function tokenize(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*/gu) ?? [];
}

function findRepeatedTokenTail(
  tokens: readonly string[],
  minRepeats: number,
  minWords: number,
  minCharacters: number
): { repetitions: number; phrase: string } | null {
  const maxPeriod = Math.min(MAX_PHRASE_TOKENS, Math.floor(tokens.length / minRepeats));
  for (let period = minWords; period <= maxPeriod; period += 1) {
    const unit = tokens.slice(tokens.length - period);
    if (!isMeaningfulPhrase(unit, minCharacters)) continue;
    let cursor = tokens.length - period;
    let repetitions = 1;
    while (cursor - period >= 0 && matchesTokens(tokens, cursor - period, unit)) {
      repetitions += 1;
      cursor -= period;
    }
    if (repetitions >= minRepeats) {
      return { repetitions, phrase: unit.join(" ") };
    }
  }
  return null;
}

function matchesTokens(tokens: readonly string[], start: number, unit: readonly string[]): boolean {
  for (let index = 0; index < unit.length; index += 1) {
    if (tokens[start + index] !== unit[index]) return false;
  }
  return true;
}

function isMeaningfulPhrase(unit: readonly string[], minCharacters: number): boolean {
  if (unit.join(" ").length < minCharacters) return false;
  if (new Set(unit).size < Math.min(3, unit.length)) return false;
  return unit.filter((token) => token.length >= 2).length >= Math.min(2, unit.length);
}

function findRepeatedRawTail(
  value: string,
  minRepeats: number,
  minPeriod: number
): { repetitions: number; phrase: string } | null {
  const maxPeriod = Math.min(MAX_TOOL_ARGUMENT_PERIOD, Math.floor(value.length / minRepeats));
  for (let period = minPeriod; period <= maxPeriod; period += 1) {
    const unit = value.slice(value.length - period);
    if ((unit.match(/[\p{L}]/gu)?.length ?? 0) < 2) continue;
    let cursor = value.length - period;
    let repetitions = 1;
    while (cursor - period >= 0 && value.slice(cursor - period, cursor) === unit) {
      repetitions += 1;
      cursor -= period;
    }
    if (repetitions >= minRepeats) return { repetitions, phrase: unit };
  }
  return null;
}

function couldBeSingleJsonDocument(value: string): boolean {
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let rootClosed = false;
  for (const character of trimmed) {
    if (rootClosed) {
      if (!/\s/.test(character)) return false;
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{" || character === "[") depth += 1;
    else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth < 0) return false;
      if (depth === 0) rootClosed = true;
    }
  }
  return true;
}

function hasUnclosedString(value: string): boolean {
  let inString = false;
  let escaped = false;
  for (const character of value) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') {
      inString = true;
    }
  }
  return inString;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);
  return `{${entries.join(",")}}`;
}
