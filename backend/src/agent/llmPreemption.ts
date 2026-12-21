/** Owns cancellation for the active model call without owning tool cancellation. */
export class LlmCallPreemption {
  private activeController: AbortController | undefined;
  private preemptionRequested = false;
  private disposed = false;
  private readonly parentSignal: AbortSignal | undefined;
  private readonly detachParent: () => void;

  constructor(parentSignal?: AbortSignal) {
    this.parentSignal = parentSignal;
    this.detachParent = () => {};
    if (parentSignal && !parentSignal.aborted) {
      const onAbort = () => { this.activeController?.abort(parentSignal.reason); };
      parentSignal.addEventListener("abort", onAbort, { once: true });
      this.detachParent = () => { parentSignal.removeEventListener("abort", onAbort); };
    }
  }

  startCall(): AbortController {
    if (this.disposed) throw new Error("LLM call preemption has been disposed");
    if (this.activeController) throw new Error("An LLM call is already active");
    const controller = new AbortController();
    this.activeController = controller;
    if (this.parentSignal?.aborted) {
      controller.abort(this.parentSignal.reason);
    } else if (this.preemptionRequested) {
      controller.abort(new DOMException("LLM call preempted by steering", "AbortError"));
    }
    return controller;
  }

  finishCall(controller?: AbortController): void {
    if (controller && controller !== this.activeController) return;
    this.activeController = undefined;
  }

  requestPreemption(): void {
    if (this.disposed) throw new Error("LLM call preemption has been disposed");
    this.preemptionRequested = true;
    this.activeController?.abort(new DOMException("LLM call preempted by steering", "AbortError"));
  }

  isPreemptionRequested(): boolean {
    return this.preemptionRequested;
  }

  consumePreemption(): boolean {
    const requested = this.preemptionRequested;
    this.preemptionRequested = false;
    return requested;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachParent();
    this.activeController?.abort(new DOMException("LLM call preemption disposed", "AbortError"));
    this.activeController = undefined;
  }
}
