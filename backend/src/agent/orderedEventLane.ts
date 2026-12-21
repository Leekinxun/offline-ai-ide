/** Serializes asynchronous work while preserving enqueue order. */
export class OrderedEventLane<T = unknown> {
  private tail: Promise<void> = Promise.resolve();

  enqueue(operation: () => T | PromiseLike<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Waits for all work queued before or during the drain. */
  async drain(): Promise<void> {
    let pending: Promise<void>;
    do {
      pending = this.tail;
      await pending;
    } while (pending !== this.tail);
  }
}
