export type SteeringQueueListener = () => void;

/** In-memory FIFO queue for corrections delivered while an agent run is active. */
export class SteeringQueue<T> {
  private items: T[] = [];
  private readonly listeners = new Set<SteeringQueueListener>();

  enqueue(item: T): void {
    this.items.push(item);
    this.notify();
  }

  drain(): T[] {
    if (this.items.length === 0) return [];
    const drained = this.items;
    this.items = [];
    this.notify();
    return drained;
  }

  drainOne(): T | undefined {
    if (this.items.length === 0) return undefined;
    const [next] = this.items.splice(0, 1);
    this.notify();
    return next;
  }

  hasPending(): boolean {
    return this.items.length > 0;
  }

  get length(): number {
    return this.items.length;
  }

  subscribe(listener: SteeringQueueListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* subscriber isolation */ }
    }
  }
}
