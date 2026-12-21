import { WorkerPool, type WorkerTaskData } from "../workerPool";

/**
 * A stub worker whose completions the test controls: posted tasks park until
 * released, so the pool's queue logic runs under test without real workers.
 */
class StubWorker {
  static parked: { worker: StubWorker; taskId: string }[] = [];
  /** Every constructed instance, oldest first. */
  static instances: StubWorker[] = [];
  /** When true, the stub never posts ready — a worker that never starts. */
  static neverReady = false;
  /** Test hook: fire `onerror` on the next worker instead of announcing ready. */
  static failNext = false;
  /** Test hook: every worker fires `onerror` on construction. */
  static failAll = false;
  /** Test hook: the next N constructed workers fire `onerror` on construction. */
  static failNextConstructions = 0;
  /** Test hook: park posted tasks forever — a worker that never replies. */
  static stallTasks = false;

  terminated = false;

  private listeners = new Map<string, ((event: never) => void)[]>();

  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      (listener as unknown as (e: unknown) => void)(event);
    }
  }

  constructor() {
    StubWorker.instances.push(this);
    if (StubWorker.failNextConstructions > 0) {
      StubWorker.failNextConstructions -= 1;
      queueMicrotask(() => this.dispatch("error", new Error("worker failed to load")));
      return;
    }
    if (StubWorker.failNext || StubWorker.failAll) {
      StubWorker.failNext = false;
      queueMicrotask(() => this.dispatch("error", new Error("worker failed to load")));
      return;
    }
    if (!StubWorker.neverReady) {
      queueMicrotask(() => this.dispatch("message", { data: { ready: true } }));
    }
  }

  postMessage(message: { taskId: string } & WorkerTaskData): void {
    if (StubWorker.stallTasks) return;
    StubWorker.parked.push({ worker: this, taskId: message.taskId });
  }

  terminate(): void {
    this.terminated = true;
    StubWorker.parked = StubWorker.parked.filter((entry) => entry.worker !== this);
  }

  /** Test hook: complete parked tasks, oldest first. */
  static release(count = Number.POSITIVE_INFINITY): void {
    let remaining = count;
    while (StubWorker.parked.length > 0 && remaining > 0) {
      const [entry] = StubWorker.parked.splice(0, 1);
      entry.worker.dispatch("message", {
        data: { taskId: entry.taskId, result: new ArrayBuffer(8), error: null },
      });
      remaining -= 1;
    }
  }

  /** Test hook: keep completing tasks until the queue is drained. */
  static async drain(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
    while (StubWorker.parked.length > 0) {
      StubWorker.release(1);
    }
  }
}

vi.stubGlobal("Worker", StubWorker);

const taskData = (bytes: number): WorkerTaskData => ({
  buffer: new ArrayBuffer(bytes),
  maxUncompressedSize: bytes * 2,
  decoderId: "test-decoder",
});

const MEGABYTE = 1024 * 1024;

const makePool = () => new WorkerPool("stub-worker", 2);

beforeEach(() => {
  StubWorker.parked = [];
  StubWorker.instances = [];
  StubWorker.neverReady = false;
  StubWorker.failNext = false;
  StubWorker.failAll = false;
  StubWorker.failNextConstructions = 0;
  StubWorker.stallTasks = false;
});

describe("WorkerPool queue bounds", () => {
  test("starts one worker and grows to its ceiling only as tasks queue", async () => {
    const pool = makePool();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(StubWorker.instances.length).toBe(1);

    const tasks = Array.from({ length: 2 }, () => pool.runTask(taskData(1024)));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(StubWorker.instances.length).toBe(2);

    await StubWorker.drain();
    await Promise.all(tasks);
    pool.terminate();
  });

  test("2,000 strip-sized tasks submitted synchronously are all accepted", async () => {
    const pool = makePool();
    // A 1,080-row level is ~1,000 strips of ~370 bytes: the whole warm
    // level (~800 KB) decodes without one rejection.
    const tasks = Array.from({ length: 2_000 }, () =>
      pool.runTask(taskData(400)).catch((error: Error) => error),
    );
    await StubWorker.drain();
    const outcomes = await Promise.all(tasks);
    expect(outcomes.every((outcome) => !(outcome instanceof Error))).toBe(true);
    pool.terminate();
  });

  test("rejects new tasks once queued bytes pass the limit", async () => {
    const pool = makePool();
    // 31 tasks of 1 MB fill the queue to its exact 32 MB ceiling before any
    // worker has taken work; the next megabyte crosses it.
    const queued = Array.from({ length: 31 }, () =>
      pool.runTask(taskData(MEGABYTE)).catch((error: Error) => error),
    );
    const overflow = await pool.runTask(taskData(MEGABYTE + 1)).catch((error: Error) => error);
    expect(overflow).toBeInstanceOf(Error);
    expect((overflow as Error).message).toContain("Decode queue full");

    await StubWorker.drain();
    const outcomes = await Promise.all(queued);
    expect(outcomes.every((outcome) => !(outcome instanceof Error))).toBe(true);
    pool.terminate();
  });

  test("a task whose worker never replies is rejected by the watchdog and the slot recovers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      StubWorker.stallTasks = true;
      const pool = makePool();
      const stalled = pool.runTask(taskData(1024)).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(21_000);
      const outcome = await stalled;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain("timed out");

      // The expired slot was replaced while stalled; a task submitted to
      // the working replacement completes.
      StubWorker.stallTasks = false;
      const after = pool.runTask(taskData(1024));
      await StubWorker.drain();
      expect(await after).toBeInstanceOf(ArrayBuffer);
      pool.terminate();
    } finally {
      StubWorker.stallTasks = false;
      vi.useRealTimers();
    }
  });

  test("a worker that fires onerror rejects its active task at once and the pool recovers", async () => {
    const pool = makePool();
    const first = pool.runTask(taskData(1024)).catch((error: Error) => error);
    await new Promise((resolve) => setTimeout(resolve, 0));
    StubWorker.parked[0].worker.dispatch("error", new Error("boom"));

    const outcome = await first;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain("worker failed");

    // The failed slot was replaced with a fresh (stub) worker; a new task
    // completes normally.
    const second = pool.runTask(taskData(1024));
    await StubWorker.drain();
    expect(await second).toBeInstanceOf(ArrayBuffer);
    pool.terminate();
  });

  test("when every worker fails, decodes fall back to the main thread and resolve", async () => {
    // Every construction fires onerror at once, so every slot exhausts its
    // restart budget and the pool switches to main-thread decoding.
    StubWorker.failAll = true;
    StubWorker.neverReady = true;
    const pool = new WorkerPool("stub-worker", 2, {
      decode: async (data) => data.buffer,
    });
    try {
      const decoded = await pool.runTask(taskData(1024));
      expect(decoded).toBeInstanceOf(ArrayBuffer);
    } finally {
      StubWorker.failAll = false;
      StubWorker.neverReady = false;
      pool.terminate();
    }
  });

  test("a broken first slot tries a fresh slot before falling back", async () => {
    // Only slot 0 is started until tasks queue, so its restart breaker can trip
    // while the rest of the pool has never been touched. That must not send
    // decoding to the main thread: a fresh slot is started instead.
    const fallbackDecoded: WorkerTaskData[] = [];
    const pool = new WorkerPool("stub-worker", 4, {
      decode: async (data) => {
        fallbackDecoded.push(data);
        return new ArrayBuffer(3);
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(StubWorker.instances.length).toBe(1);

      // Slot 0 exhausts its restart budget before any other slot exists.
      StubWorker.failNextConstructions = 3;
      StubWorker.instances[0].dispatch("error", new Error("boom"));
      await new Promise((resolve) => setTimeout(resolve, 10));

      const task = pool.runTask(taskData(1024));
      await StubWorker.drain();
      expect(await task).toBeInstanceOf(ArrayBuffer);
      expect(fallbackDecoded).toEqual([]);
    } finally {
      StubWorker.failNextConstructions = 0;
      pool.terminate();
    }
  });

  test("one permanently failing slot never sends decoding to the main thread", async () => {
    const fallbackDecoded: WorkerTaskData[] = [];
    const pool = new WorkerPool("stub-worker", 4, {
      decode: async (data) => {
        fallbackDecoded.push(data);
        return new ArrayBuffer(3);
      },
    });
    try {
      // The pool starts one worker and grows to its ceiling when tasks queue:
      // four tasks queued in the same tick spawn all four slots.
      const warmup = Array.from({ length: 4 }, () => pool.runTask(taskData(1024)));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(StubWorker.instances.length).toBe(4);
      await StubWorker.drain();
      await Promise.all(warmup);

      // Doom slot 0's worker; its two replacement attempts also die on
      // construction, exhausting the slot's restart budget. The other
      // three slots stay ready and healthy.
      StubWorker.failNextConstructions = 2;
      StubWorker.instances[0].dispatch("error", new Error("boom"));
      await new Promise((resolve) => setTimeout(resolve, 10));

      // New tasks still decode on the healthy workers: the stub's results
      // are 8 bytes; the fallback would return the 3-byte marker.
      const tasks = Array.from({ length: 4 }, () => pool.runTask(taskData(1024)));
      await StubWorker.drain();
      const results = await Promise.all(tasks);
      expect(results.every((result) => result.byteLength === 8)).toBe(true);
      expect(fallbackDecoded).toEqual([]);

      // The dead slot's workers were terminated, not left running.
      expect(StubWorker.instances[0].terminated).toBe(true);
    } finally {
      StubWorker.failNextConstructions = 0;
      pool.terminate();
    }
  });

  test("a queued task whose signal aborted is evicted before a new task is rejected", async () => {
    const pool = makePool();
    // Fill the queue with cancelled work: 34 MB of aborted tiles beyond the
    // two dispatched.
    const cancelledControllers = Array.from({ length: 34 }, () => {
      const controller = new AbortController();
      controller.abort();
      return controller;
    });
    const cancelled = cancelledControllers.map((controller) =>
      pool.runTask(taskData(MEGABYTE), controller.signal).then(
        () => "completed" as const,
        (error: unknown) => (error as DOMException).name,
      ),
    );
    // The queue is over budget with aborted work. A live, wanted read (no
    // signal — channel stats, viv's background raster) must be accepted:
    // evicting the aborted tiles makes room before anything is rejected.
    // Rejection happens synchronously inside runTask, so a microtask tick
    // settles it; completion needs a worker, which follows.
    const live = pool.runTask(taskData(MEGABYTE));
    let liveRejected = false;
    void live.catch(() => {
      liveRejected = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(liveRejected).toBe(false);

    // Release the workers (two dispatched tasks are parked on them, two of
    // the aborted ones), then settle everything.
    await StubWorker.drain();
    const evicted = await Promise.all(cancelled);
    // The two aborted tasks already dispatched decode wastefully (a real
    // worker finishes them); the queued ones are evicted with AbortError.
    // Every cancelled task settles one way or the other, and the live task
    // wins the room they held.
    expect(evicted.every((outcome) => outcome === "completed" || outcome === "AbortError")).toBe(
      true,
    );
    expect(evicted.some((outcome) => outcome === "AbortError")).toBe(true);
    await live;
    pool.terminate();
  });
});
