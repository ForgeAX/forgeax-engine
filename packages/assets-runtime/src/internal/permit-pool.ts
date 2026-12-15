/** At most `limit` operations run at once; the rest start in arrival order. */
export class PermitPool {
  private readonly limit: number;
  private active = 0;
  private waiters: (() => void)[] = [];

  constructor(limit = 8) {
    this.limit = Math.max(1, Math.floor(limit));
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) =>
        this.waiters.push(() => {
          // Reserve the released slot before a new operation can enter this queue.
          this.active += 1;
          resolve();
        }),
      );
    } else this.active += 1;
    try {
      return await operation();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }

  /** Start every queued operation; a disposed owner makes each return at once. */
  release(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const start of waiters) start();
  }
}
