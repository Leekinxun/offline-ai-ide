import { withStructuredParts, type PersistedChatMessage } from "../chat/history.js";
import type { WsServerMessage } from "./types.js";
import { redactSecrets } from "./secretRedaction.js";

export type TurnTerminalState = "completed" | "failed" | "stopped" | "interrupted";

export interface TurnTerminalEvent {
  state: TurnTerminalState;
  requestId: string;
  content?: string;
  message: WsServerMessage;
}

export interface TurnFinalizerOptions {
  requestId: string;
  assistantMessage: PersistedChatMessage;
  emitTerminal: (event: TurnTerminalEvent) => Promise<void> | void;
  flushAssistantTurn?: (
    message: PersistedChatMessage,
    requestId: string
  ) => Promise<void> | void;
}

function terminalMessage(
  state: TurnTerminalState,
  requestId: string,
  content?: string
): WsServerMessage {
  const safeContent = content === undefined ? undefined : redactSecrets(content);
  switch (state) {
    case "completed":
      return { type: "done", requestId };
    case "failed":
    return { type: "error", requestId, content: safeContent ?? "Agent turn failed" };
    case "stopped":
    return { type: "stopped", requestId, ...(safeContent !== undefined ? { content: safeContent } : {}) };
    case "interrupted":
      return { type: "done", requestId, interrupted: true };
  }
}

/** Owns the single terminal transition and assistant flush for one turn. */
export class TurnFinalizer {
  private terminal: TurnTerminalState | null = null;
  private finalization: Promise<void> | null = null;
  private assistantFlush: Promise<void> | null = null;
  private flushed = false;

  constructor(private readonly options: TurnFinalizerOptions) {
    if (!options.requestId.trim()) throw new Error("TurnFinalizer requires a request id");
  }

  get terminalState(): TurnTerminalState | null {
    return this.terminal;
  }

  get isFinalized(): boolean {
    return this.terminal !== null;
  }

  get isFlushed(): boolean {
    return this.flushed;
  }

  finalize(state: TurnTerminalState, content?: string): Promise<void> {
    if (this.finalization) return this.finalization;
    const event: TurnTerminalEvent = {
      state,
      requestId: this.options.requestId,
      ...(content !== undefined ? { content } : {}),
      message: terminalMessage(state, this.options.requestId, content),
    };
    this.terminal = state;
    this.finalization = Promise.resolve().then(() => this.finalizeOnce(event));
    return this.finalization;
  }

  completed(): Promise<void> {
    return this.finalize("completed");
  }

  failed(content: string): Promise<void> {
    return this.finalize("failed", content);
  }

  stopped(content?: string): Promise<void> {
    return this.finalize("stopped", content);
  }

  interrupted(): Promise<void> {
    return this.finalize("interrupted");
  }

  complete(): Promise<void> {
    return this.completed();
  }

  fail(content: string): Promise<void> {
    return this.failed(content);
  }

  stop(content?: string): Promise<void> {
    return this.stopped(content);
  }

  interrupt(): Promise<void> {
    return this.interrupted();
  }

  flushAssistantTurn(): Promise<void> {
    if (this.assistantFlush) return this.assistantFlush;
    this.assistantFlush = Promise.resolve().then(async () => {
      const message = this.options.assistantMessage;
      if (
        !message.content &&
        !message.thinking &&
        (!message.toolCalls || message.toolCalls.length === 0)
      ) {
        this.flushed = true;
        return;
      }
      Object.assign(message, withStructuredParts(message));
      message.requestId = this.options.requestId;
      await this.options.flushAssistantTurn?.(message, this.options.requestId);
      this.flushed = true;
    });
    return this.assistantFlush;
  }

  private async finalizeOnce(event: TurnTerminalEvent): Promise<void> {
    let failed = false;
    let failure: unknown;
    try {
      await this.options.emitTerminal(event);
    } catch (error) {
      failed = true;
      failure = error;
    }
    try {
      await this.flushAssistantTurn();
    } catch (error) {
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
    if (failed) throw failure;
  }
}
