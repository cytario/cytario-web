type Waiter = () => void;

export const UPLOAD_CONCURRENCY = 6;

/**
 * Module-singleton FIFO semaphore bounding the browser-direct upload data
 * plane: at most UPLOAD_CONCURRENCY part PUTs in flight across every batch,
 * so one large folder cannot monopolize the browser's connections.
 */
class Semaphore {
  private permits: number;
  private readonly maxPermits: number;
  private readonly queue: Waiter[] = [];

  constructor(permits: number) {
    this.permits = permits;
    this.maxPermits = permits;
  }

  acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
      return;
    }
    this.permits = Math.min(this.permits + 1, this.maxPermits);
  }

  async withPermit<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

export const uploadSemaphore = new Semaphore(UPLOAD_CONCURRENCY);

/** Test-only: a fresh semaphore with a fresh queue. */
export function __createSemaphoreForTest(permits: number): Semaphore {
  return new Semaphore(permits);
}
