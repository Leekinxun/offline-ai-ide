import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { redactSecrets } from "./secretRedaction.js";

export const TOOL_CALL_JOURNAL_SCHEMA_VERSION = 2;
export const TOOL_CALL_JOURNAL_FILE_NAME = "tool-call-journal.jsonl";

export type ToolCallState =
  | "prepared"
  | "running"
  | "completed"
  | "interrupted_unknown"
  | "failed"
  | "denied";

export interface ToolCallJournalEntry {
  schemaVersion: number;
  sequence: number;
  runId?: string;
  conversationId?: string;
  requestId: string;
  toolCallId: string;
  name: string;
  input: Record<string, unknown>;
  state: ToolCallState;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  endedAt?: number;
  result?: string;
  error?: string;
}

export interface PrepareToolCallInput {
  runId?: string;
  conversationId?: string;
  requestId: string;
  toolCallId: string;
  name: string;
  input?: Record<string, unknown>;
}

export interface ToolCallTransitionInput {
  runId?: string;
  conversationId?: string;
  requestId: string;
  toolCallId: string;
}

export interface ToolCallJournalFilter {
  runId?: string;
  conversationId?: string;
  requestId?: string;
  toolCallId?: string;
  state?: ToolCallState;
}

export interface ToolCallJournalOptions {
  runId?: string;
  conversationId?: string;
  now?: () => number;
}

const STATES = new Set<ToolCallState>([
  "prepared",
  "running",
  "completed",
  "interrupted_unknown",
  "failed",
  "denied",
]);

function requiredText(value: unknown, label: string, maxLength = 200): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new Error(`${label} is too long`);
  return normalized;
}

function optionalText(value: unknown, label: string, maxLength = 2_000): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return redactSecrets(value).slice(0, maxLength);
}

function optionalIdentifier(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function callKey(runId: string | undefined, requestId: string, toolCallId: string): string {
  return JSON.stringify([runId ?? null, requestId, toolCallId]);
}

function normalizeEntry(raw: unknown): ToolCallJournalEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Partial<ToolCallJournalEntry>;
  if (
    (value.schemaVersion !== 1 && value.schemaVersion !== TOOL_CALL_JOURNAL_SCHEMA_VERSION) ||
    typeof value.sequence !== "number" ||
    !Number.isSafeInteger(value.sequence) ||
    value.sequence < 1 ||
    typeof value.requestId !== "string" ||
    !value.requestId.trim() ||
    typeof value.toolCallId !== "string" ||
    !value.toolCallId.trim() ||
    typeof value.name !== "string" ||
    !value.name.trim() ||
    !STATES.has(value.state as ToolCallState) ||
    typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt) ||
    typeof value.updatedAt !== "number" ||
    !Number.isFinite(value.updatedAt) ||
    !value.input ||
    typeof value.input !== "object" ||
    Array.isArray(value.input)
  ) {
    return null;
  }
  if (value.runId !== undefined && (typeof value.runId !== "string" || !value.runId.trim())) return null;
  if (value.conversationId !== undefined && (typeof value.conversationId !== "string" || !value.conversationId.trim())) return null;
  return {
    schemaVersion: value.schemaVersion,
    sequence: value.sequence,
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    ...(typeof value.conversationId === "string" ? { conversationId: value.conversationId } : {}),
    requestId: value.requestId,
    toolCallId: value.toolCallId,
    name: value.name.slice(0, 160),
    input: redactSecrets(value.input),
    state: value.state as ToolCallState,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(typeof value.startedAt === "number" && Number.isFinite(value.startedAt) ? { startedAt: value.startedAt } : {}),
    ...(typeof value.endedAt === "number" && Number.isFinite(value.endedAt) ? { endedAt: value.endedAt } : {}),
    ...(typeof value.result === "string" ? { result: redactSecrets(value.result).slice(0, 2_000) } : {}),
    ...(typeof value.error === "string" ? { error: redactSecrets(value.error).slice(0, 2_000) } : {}),
  };
}

/** Append-only JSONL journal. Reads fold transitions into the latest call state. */
export class ToolCallJournal {
  readonly workspaceDir: string;
  readonly filePath: string;
  private readonly now: () => number;
  private readonly runId?: string;
  private readonly conversationId?: string;

  constructor(workspaceDir: string, options: ToolCallJournalOptions = {}) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.filePath = path.join(this.workspaceDir, ".history", "tool-calls", TOOL_CALL_JOURNAL_FILE_NAME);
    this.now = options.now ?? Date.now;
    this.runId = optionalIdentifier(options.runId, "runId");
    this.conversationId = optionalIdentifier(options.conversationId, "conversationId");
  }

  prepare(input: PrepareToolCallInput): ToolCallJournalEntry {
    const runId = optionalIdentifier(input.runId ?? this.runId, "runId");
    const conversationId = optionalIdentifier(input.conversationId ?? this.conversationId, "conversationId");
    const requestId = requiredText(input.requestId, "requestId");
    const toolCallId = requiredText(input.toolCallId, "toolCallId");
    const name = requiredText(input.name, "name", 160);
    const toolInput = redactSecrets(input.input ?? {});
    const records = this.readRecords();
    const existing = this.latest(records, runId, requestId, toolCallId);
    if (existing) {
      if (existing.name !== name || !isDeepStrictEqual(existing.input, toolInput)) {
        throw new Error(`Tool call ${toolCallId} was already prepared with different data`);
      }
      if (conversationId && existing.conversationId && conversationId !== existing.conversationId) {
        throw new Error(`Tool call ${toolCallId} does not belong to conversation ${conversationId}`);
      }
      return existing;
    }
    const timestamp = this.now();
    return this.append({
      schemaVersion: TOOL_CALL_JOURNAL_SCHEMA_VERSION,
      sequence: this.nextSequence(records),
      ...(runId ? { runId } : {}),
      ...(conversationId ? { conversationId } : {}),
      requestId,
      toolCallId,
      name,
      input: toolInput,
      state: "prepared",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  start(input: ToolCallTransitionInput): ToolCallJournalEntry {
    return this.transition(input, "running", ["prepared"], (entry, timestamp) => {
      entry.startedAt ??= timestamp;
    });
  }

  complete(input: ToolCallTransitionInput & { result?: string }, result?: string): ToolCallJournalEntry {
    const text = optionalText(result ?? input.result, "result");
    return this.transition(input, "completed", ["running"], (entry, timestamp) => {
      entry.endedAt = timestamp;
      if (text !== undefined) entry.result = text;
    });
  }

  fail(input: ToolCallTransitionInput & { error?: string }, error?: string): ToolCallJournalEntry {
    const text = optionalText(error ?? input.error, "error") ?? "Tool call failed";
    return this.transition(input, "failed", ["prepared", "running"], (entry, timestamp) => {
      entry.endedAt = timestamp;
      entry.error = text;
    });
  }

  deny(input: ToolCallTransitionInput & { reason?: string }, reason?: string): ToolCallJournalEntry {
    const text = optionalText(reason ?? input.reason, "reason") ?? "Tool call denied";
    return this.transition(input, "denied", ["prepared", "running"], (entry, timestamp) => {
      entry.endedAt = timestamp;
      entry.error = text;
    });
  }

  markInterruptedUnknown(
    input: ToolCallTransitionInput & { reason?: string },
    reason?: string
  ): ToolCallJournalEntry {
    const text = optionalText(reason ?? input.reason, "reason") ??
      "Tool execution was interrupted before a terminal result was recorded";
    return this.transition(input, "interrupted_unknown", ["prepared", "running"], (entry, timestamp) => {
      entry.updatedAt = timestamp;
      entry.endedAt = timestamp;
      entry.error = text;
    });
  }

  list(filter: ToolCallJournalFilter = {}): ToolCallJournalEntry[] {
    const runId = filter.runId ?? this.runId;
    const conversationId = filter.conversationId ?? this.conversationId;
    const latest = new Map<string, ToolCallJournalEntry>();
    for (const entry of this.readRecords()) {
      const key = callKey(entry.runId, entry.requestId, entry.toolCallId);
      const current = latest.get(key);
      if (!current || entry.sequence > current.sequence) latest.set(key, entry);
    }
    return [...latest.values()].filter((entry) =>
      (runId === undefined || entry.runId === runId) &&
      (conversationId === undefined || entry.conversationId === conversationId) &&
      (filter.requestId === undefined || entry.requestId === filter.requestId) &&
      (filter.toolCallId === undefined || entry.toolCallId === filter.toolCallId) &&
      (filter.state === undefined || entry.state === filter.state)
    );
  }

  recoverInterrupted(filter: Pick<ToolCallJournalFilter, "runId" | "conversationId" | "requestId"> = {}): ToolCallJournalEntry[] {
    const runId = requiredText(filter.runId ?? this.runId, "runId");
    const conversationId = optionalIdentifier(filter.conversationId ?? this.conversationId, "conversationId");
    const interrupted = this.list({
      runId,
      ...(conversationId ? { conversationId } : {}),
      ...(filter.requestId !== undefined ? { requestId: filter.requestId } : {}),
    }).filter((entry) => entry.state === "prepared" || entry.state === "running");
    return interrupted.map((entry) => this.markInterruptedUnknown({
      runId: entry.runId,
      conversationId: entry.conversationId,
      requestId: entry.requestId,
      toolCallId: entry.toolCallId,
    }));
  }

  private transition(
    input: ToolCallTransitionInput,
    state: ToolCallState,
    allowedFrom: ToolCallState[],
    update: (entry: ToolCallJournalEntry, timestamp: number) => void
  ): ToolCallJournalEntry {
    const runId = optionalIdentifier(input.runId ?? this.runId, "runId");
    const conversationId = optionalIdentifier(input.conversationId ?? this.conversationId, "conversationId");
    const requestId = requiredText(input.requestId, "requestId");
    const toolCallId = requiredText(input.toolCallId, "toolCallId");
    const records = this.readRecords();
    const current = this.latest(records, runId, requestId, toolCallId);
    if (!current) throw new Error(`Tool call ${toolCallId} has not been prepared`);
    if (conversationId && current.conversationId && conversationId !== current.conversationId) {
      throw new Error(`Tool call ${toolCallId} does not belong to conversation ${conversationId}`);
    }
    if (current.state === state) return current;
    if (!allowedFrom.includes(current.state)) {
      throw new Error(`Tool call ${toolCallId} cannot transition from ${current.state} to ${state}`);
    }
    const timestamp = this.now();
    const entry: ToolCallJournalEntry = {
      ...current,
      sequence: this.nextSequence(records),
      state,
      updatedAt: timestamp,
    };
    update(entry, timestamp);
    return this.append(entry);
  }

  private latest(
    records: ToolCallJournalEntry[],
    runId: string | undefined,
    requestId: string,
    toolCallId: string
  ): ToolCallJournalEntry | undefined {
    let latest: ToolCallJournalEntry | undefined;
    for (const entry of records) {
      if (entry.runId !== runId) continue;
      if (entry.requestId !== requestId || entry.toolCallId !== toolCallId) continue;
      if (!latest || entry.sequence > latest.sequence) latest = entry;
    }
    return latest;
  }

  private nextSequence(records: ToolCallJournalEntry[]): number {
    return records.reduce((maximum, entry) => Math.max(maximum, entry.sequence), 0) + 1;
  }

  private readRecords(): ToolCallJournalEntry[] {
    this.assertSafeParentDirectories(false);
    let existing: fs.Stats;
    try {
      existing = fs.lstatSync(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    if (existing.isSymbolicLink()) throw new Error("Tool call journal cannot be a symlink");
    if (!existing.isFile()) throw new Error("Tool call journal must be a regular file");
    let contents: string;
    try {
      contents = fs.readFileSync(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records: ToolCallJournalEntry[] = [];
    for (const line of contents.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = normalizeEntry(JSON.parse(line));
        if (entry) records.push(entry);
      } catch {
        // A malformed or truncated line must not hide the valid journal prefix.
      }
    }
    return records;
  }

  private append(entry: ToolCallJournalEntry): ToolCallJournalEntry {
    this.assertSafeParentDirectories(true);
    const directory = path.dirname(this.filePath);
    let existing: fs.Stats | undefined;
    try {
      existing = fs.lstatSync(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (existing?.isSymbolicLink()) throw new Error("Tool call journal cannot be a symlink");
    if (existing && !existing.isFile()) throw new Error("Tool call journal must be a regular file");
    let separator = "";
    if (existing && existing.size > 0) {
      const descriptor = fs.openSync(this.filePath, "r");
      try {
        const lastByte = Buffer.alloc(1);
        fs.readSync(descriptor, lastByte, 0, 1, existing.size - 1);
        if (lastByte[0] !== 0x0a) separator = "\n";
      } finally {
        fs.closeSync(descriptor);
      }
    }
    fs.appendFileSync(this.filePath, `${separator}${JSON.stringify(entry)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return entry;
  }

  private assertSafeParentDirectories(create: boolean): void {
    let current = this.workspaceDir;
    for (const name of [".history", "tool-calls"]) {
      current = path.join(current, name);
      try {
        const stat = fs.lstatSync(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw new Error("Tool call journal directory cannot be a symlink or non-directory");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!create) continue;
        fs.mkdirSync(current, { mode: 0o700 });
        const stat = fs.lstatSync(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw new Error("Tool call journal directory cannot be a symlink or non-directory");
        }
      }
    }
  }
}
