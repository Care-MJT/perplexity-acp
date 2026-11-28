export type QueuePriority = 0 | 1 | 2;

interface QueueTask<T> {
  priority: QueuePriority;
  seq: number;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

/**
 * Priority FIFO queue ensuring interactive T3 turns (priority 1) always preempt
 * passive probes/refreshes (priority 2), while keeping browser mutations strictly
 * serialized (concurrency = 1) for account safety and tab consistency.
 */
export class PriorityQueue {
  private readonly items: Array<QueueTask<unknown>> = [];
  private running = false;
  private seq = 0;

  get size(): number {
    return this.items.length;
  }

  get isBusy(): boolean {
    return this.running;
  }

  get activeCount(): number {
    return (this.running ? 1 : 0) + this.items.length;
  }

  enqueue<T>(priority: QueuePriority, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task: QueueTask<T> = {
        priority,
        seq: this.seq++,
        run,
        resolve,
        reject,
      };
      this.items.push(task as QueueTask<unknown>);
      this.items.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    const next = this.items.shift();
    if (!next) return;
    this.running = true;
    try {
      const res = await next.run();
      next.resolve(res);
    } catch (err) {
      next.reject(err);
    } finally {
      this.running = false;
      if (this.items.length > 0) {
        void this.drain();
      }
    }
  }
}
