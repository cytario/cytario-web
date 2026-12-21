export interface WorkerTaskData {
  buffer: ArrayBuffer;
  maxUncompressedSize: number;
  decoderId: string;
}

export interface WorkerTaskEvent {
  taskId: string;
  result: ArrayBuffer;
  error: Error;
}

interface WorkerTask {
  taskId: string;
  data: WorkerTaskData;
  signal?: AbortSignal;
  resolve: (result: ArrayBuffer) => void;
  reject: (error: Error) => void;
}

/** A decode that cannot be attributed to a worker (never started, or failed). */
export interface DecodeFallback {
  decode: (data: WorkerTaskData) => Promise<ArrayBuffer>;
}

/**
 * Queued decode input bounded by BYTES, not task count. A warm cache serves
 * a stripped slide's entire level in one burst — a 1,080-row level is ~1,000
 * strips of a few hundred bytes each — so a count cap rejects wanted work the
 * moment network pacing disappears. Bytes bound what the queue actually
 * pins; a whole warm level is a few hundred KB and always fits, while a pan
 * storm of 512 px tiles still hits the ceiling.
 */
const MAX_QUEUED_BYTES = 32 * 1024 * 1024;

/** A task active longer than this is rejected and its worker replaced. */
const TASK_TIMEOUT_MS = 20_000;

/** How often stalled tasks are checked; independent of the timeout itself. */
const WATCHDOG_INTERVAL_MS = 5_000;

/** Worker restarts allowed per slot per interval. */
const MAX_RESTARTS_PER_SLOT = 3;
const RESTART_WINDOW_MS = 60_000;

/** How long a new worker gets to announce readiness. */
const READY_TIMEOUT_MS = 5_000;

/** Delay before a circuit-broken slot is retried; the restart window will have expired by then. */
const SLOT_RETRY_DELAY_MS = RESTART_WINDOW_MS + 5_000;

export class WorkerPool {
  private workers: Worker[] = [];
  private taskQueue: WorkerTask[] = [];
  private activeTasks: Map<string, WorkerTask> = new Map();
  private workerQueue: Worker[] = [];
  private queuedBytes = 0;
  /** The task each active worker is running, for failure recovery. */
  private workerTask = new Map<Worker, WorkerTask>();
  private taskStartedAt = new Map<Worker, number>();
  private workerSlot = new Map<Worker, number>();
  private workerPath?: string;
  /** Restart timestamps per worker slot, for the restart circuit breaker. */
  private restarts: number[][] = [];
  private readyWorkers = new Set<Worker>();
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private terminated = false;
  /** Main-thread decode used when no worker can start or stay alive. */
  private fallback?: DecodeFallback;
  private usedFallback = false;
  /** Timers retrying circuit-broken slots; a pending retry counts as a starting worker. */
  private restartTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** Guards the fresh-slot attempt in `maybeFallback` against re-entry. */
  private tryingFreshSlot = false;
  /** Upper bound on workers; the pool grows towards it as tasks queue up. */
  private readonly maxSize: number;

  constructor(workerPath: string, poolSize: number = 4, fallback?: DecodeFallback) {
    this.fallback = fallback;
    this.workerPath = workerPath;
    this.maxSize = Math.max(1, poolSize);
    for (let slot = 0; slot < poolSize; slot += 1) this.restarts.push([]);
    // One worker starts eagerly so the first tile has somewhere to run the
    // moment it arrives; the rest are spawned on demand by `processQueue`, so
    // a cold open does not parse N worker scripts before its first decode.
    this.startWorker(workerPath, 0);
    this.watchdog = setInterval(() => this.expireStalledTasks(), WATCHDOG_INTERVAL_MS);
  }

  /** Start another worker when tasks are waiting and there is room to grow. */
  private growIfNeeded(): void {
    if (this.terminated || this.taskQueue.length === 0) return;
    if (this.workerQueue.length > 0) return;
    if (this.workers.length + this.restartTimers.size >= this.maxSize) return;
    let slot = 0;
    while (this.slotTaken(slot) && slot < this.maxSize) slot += 1;
    if (slot >= this.maxSize) return;
    this.startWorker(this.workerPath ?? "", slot);
  }

  private slotTaken(slot: number): boolean {
    for (const worker of this.workers) {
      if (this.workerSlot.get(worker) === slot) return true;
    }
    return this.restartTimers.has(slot);
  }

  private startWorker(workerPath: string, slot: number): void {
    const now = Date.now();
    this.restarts[slot] = (this.restarts[slot] ?? []).filter(
      (time) => now - time < RESTART_WINDOW_MS,
    );
    if (this.restarts[slot].length >= MAX_RESTARTS_PER_SLOT) {
      this.scheduleSlotRetry(workerPath, slot);
      this.maybeFallback();
      return;
    }
    this.restarts[slot].push(now);

    let worker: Worker;
    try {
      worker = new Worker(workerPath, { type: "module" });
    } catch {
      this.maybeFallback();
      return;
    }
    this.workers.push(worker);
    this.workerSlot.set(worker, slot);

    // A slot only becomes available once its script loaded and answered.
    const readyTimer = setTimeout(() => {
      if (!this.readyWorkers.has(worker) && !this.terminated) {
        this.failWorker(worker, new Error("Decoder worker did not start"), workerPath, slot);
      }
    }, READY_TIMEOUT_MS);

    worker.addEventListener("message", (event: MessageEvent) => {
      if (event.data?.ready) {
        clearTimeout(readyTimer);
        this.readyWorkers.add(worker);
        // A worker that came back ends main-thread decoding for new tasks.
        this.usedFallback = false;
        this.workerQueue.push(worker);
        this.processQueue();
        return;
      }
      const { taskId, result, error } = event.data as WorkerTaskEvent;
      const task = this.activeTasks.get(taskId);
      if (task) {
        if (error) {
          task.reject(error);
        } else {
          task.resolve(result);
        }
        this.activeTasks.delete(taskId);
      }
      this.releaseWorker(worker);
      this.processQueue();
    });
    worker.addEventListener("messageerror", () => {
      clearTimeout(readyTimer);
      this.failWorker(worker, new Error("Decoder worker message failed"), workerPath, slot);
    });
    worker.addEventListener("error", () => {
      clearTimeout(readyTimer);
      this.failWorker(worker, new Error("Decoder worker failed"), workerPath, slot);
    });
  }

  private scheduleSlotRetry(workerPath: string, slot: number): void {
    if (this.terminated || this.restartTimers.has(slot)) return;
    const timer = setTimeout(() => {
      this.restartTimers.delete(slot);
      if (!this.terminated) this.startWorker(workerPath, slot);
    }, SLOT_RETRY_DELAY_MS);
    this.restartTimers.set(slot, timer);
  }

  private releaseWorker(worker: Worker): void {
    this.workerTask.delete(worker);
    this.taskStartedAt.delete(worker);
    if (this.readyWorkers.has(worker) && !this.terminated) {
      this.workerQueue.push(worker);
    }
  }

  /** Rejects a worker's active task, replaces the worker, keeps the pool alive. */
  private failWorker(worker: Worker, cause: Error, workerPath: string, slot: number): void {
    const task = this.workerTask.get(worker);
    if (task) {
      this.activeTasks.delete(task.taskId);
      task.reject(new Error(`Failed to decode block: ${cause.message}`));
    }
    this.readyWorkers.delete(worker);
    const queueIndex = this.workerQueue.indexOf(worker);
    if (queueIndex !== -1) this.workerQueue.splice(queueIndex, 1);
    this.workers = this.workers.filter((candidate) => candidate !== worker);
    this.workerTask.delete(worker);
    this.taskStartedAt.delete(worker);
    this.workerSlot.delete(worker);
    try {
      worker.terminate();
    } catch {
      // A worker that never loaded cannot be terminated further.
    }
    if (!this.terminated) this.startWorker(workerPath, slot);
  }

  private expireStalledTasks(): void {
    const now = Date.now();
    for (const [worker, startedAt] of [...this.taskStartedAt]) {
      if (now - startedAt < TASK_TIMEOUT_MS) continue;
      this.failWorker(
        worker,
        new Error("Decoder worker timed out"),
        this.workerPath ?? "",
        this.workerSlot.get(worker) ?? 0,
      );
    }
  }

  /**
   * No worker slot can be trusted: decode on the main thread from now on.
   * Engages only when no worker is ready and none is still starting — one
   * dead slot among healthy ones never sends decoding to the main thread.
   * A retried slot that announces readiness later re-arms worker decoding.
   * Workers still holding tasks are terminated before those tasks re-run,
   * so nothing decodes twice.
   */
  private maybeFallback(): void {
    if (this.terminated || !this.fallback || this.usedFallback) return;
    if (this.readyWorkers.size > 0) return;
    if (this.workers.some((worker) => !this.readyWorkers.has(worker))) return;
    // The pool grows on demand, so a single broken slot must not send decoding
    // to the main thread while other slots were never even started: try a fresh
    // slot first and fall back only when no slot can be made to work.
    if (!this.tryingFreshSlot) {
      const starting = this.workers.length + this.restartTimers.size;
      if (starting < this.maxSize) {
        let slot = 0;
        while (this.slotTaken(slot) && slot < this.maxSize) slot += 1;
        if (slot < this.maxSize) {
          this.tryingFreshSlot = true;
          try {
            this.startWorker(this.workerPath ?? "", slot);
          } finally {
            this.tryingFreshSlot = false;
          }
          if (this.workers.length > 0) return;
        }
      }
    }
    this.usedFallback = true;

    const workers = [...this.workers];
    this.workers = [];
    for (const worker of workers) {
      this.workerTask.delete(worker);
      this.taskStartedAt.delete(worker);
      this.workerSlot.delete(worker);
      try {
        worker.terminate();
      } catch {
        // A worker that never loaded cannot be terminated further.
      }
    }

    const queued = this.taskQueue;
    this.taskQueue = [];
    this.queuedBytes = 0;
    const pending = new Map(this.activeTasks);
    this.activeTasks.clear();
    for (const task of queued) {
      void this.decodeOnMain(task);
    }
    for (const task of pending.values()) {
      void this.decodeOnMain(task);
    }
  }

  private async decodeOnMain(task: WorkerTask): Promise<void> {
    if (!this.fallback) {
      task.reject(new Error("Failed to decode block: no decoder worker available"));
      return;
    }
    try {
      task.resolve(await this.fallback.decode(task.data));
    } catch (error) {
      task.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private processQueue() {
    if (this.terminated) return;
    // Tasks are waiting while every worker is busy: grow towards the ceiling.
    this.growIfNeeded();
    while (this.taskQueue.length > 0 && this.workerQueue.length > 0) {
      // Skip tasks the caller cancelled while queued: a fast zoom leaves
      // hundreds of stale decodes ahead of the tiles in view.
      const task = this.taskQueue.shift()!;
      this.queuedBytes -= task.data.buffer.byteLength;
      if (task.signal?.aborted) {
        task.reject(new DOMException("The decode task was cancelled.", "AbortError"));
        continue;
      }
      const worker = this.workerQueue.shift()!;
      this.activeTasks.set(task.taskId, task);
      this.workerTask.set(worker, task);
      this.taskStartedAt.set(worker, Date.now());
      worker.postMessage({ taskId: task.taskId, ...task.data });
    }
  }

  /**
   * Frees queued bytes held by tasks whose caller already cancelled. Run
   * before rejecting new work: a cancelled tile is worth nothing, while the
   * new task may be a channel-stats or background read with no signal at all
   * — those are wanted for the view and must never be dropped for room a
   * cancelled task is wasting.
   */
  private evictAborted(): void {
    for (let index = this.taskQueue.length - 1; index >= 0; index -= 1) {
      const task = this.taskQueue[index];
      if (task.signal?.aborted) {
        this.taskQueue.splice(index, 1);
        this.queuedBytes -= task.data.buffer.byteLength;
        task.reject(new DOMException("The decode task was cancelled.", "AbortError"));
      }
    }
  }

  public runTask(data: WorkerTaskData, signal?: AbortSignal): Promise<ArrayBuffer> {
    const taskId = Math.random().toString(36).substring(2);

    return new Promise((resolve, reject) => {
      if (this.terminated) {
        reject(new Error("Decode pool is terminated"));
        return;
      }
      if (this.usedFallback && this.fallback) {
        void this.decodeOnMain({ taskId, data, signal, resolve, reject });
        return;
      }
      if (this.queuedBytes + data.buffer.byteLength > MAX_QUEUED_BYTES) {
        this.evictAborted();
      }
      if (this.queuedBytes + data.buffer.byteLength > MAX_QUEUED_BYTES) {
        reject(new Error("Decode queue full — tile skipped"));
        return;
      }
      const task: WorkerTask = { taskId, data, signal, resolve, reject };
      this.taskQueue.push(task);
      this.queuedBytes += data.buffer.byteLength;
      this.processQueue();
    });
  }

  public terminate() {
    this.terminated = true;
    if (this.watchdog !== undefined) clearInterval(this.watchdog);
    for (const timer of this.restartTimers.values()) clearTimeout(timer);
    this.restartTimers.clear();
    this.workers.forEach((worker) => worker.terminate());
    this.workers = [];
    this.workerQueue = [];
    this.taskQueue = [];
    this.queuedBytes = 0;
    this.activeTasks.clear();
    this.workerTask.clear();
    this.taskStartedAt.clear();
    this.workerSlot.clear();
    this.readyWorkers.clear();
  }
}
