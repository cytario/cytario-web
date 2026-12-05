import { describe, expect, test } from "vitest";

import { __createSemaphoreForTest, uploadSemaphore, UPLOAD_CONCURRENCY } from "../semaphore";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("semaphore", () => {
  test("never holds more than the permit count in flight", async () => {
    const semaphore = __createSemaphoreForTest(3);
    const inFlight = { current: 0, peak: 0 };
    const gates = Array.from({ length: 8 }, () => deferred<void>());

    const done = Promise.all(
      gates.map((gate, index) =>
        semaphore.withPermit(async () => {
          inFlight.current += 1;
          inFlight.peak = Math.max(inFlight.peak, inFlight.current);
          await gate.promise;
          inFlight.current -= 1;
          return index;
        }),
      ),
    );

    for (const gate of gates) {
      await Promise.resolve();
      await Promise.resolve();
      gate.resolve();
    }

    const results = await done;
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(inFlight.peak).toBeLessThanOrEqual(3);
    expect(inFlight.peak).toBeGreaterThan(0);
  });

  test("releases the permit exactly once on error", async () => {
    const semaphore = __createSemaphoreForTest(1);
    await expect(
      semaphore.withPermit(async () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");

    const next = semaphore.withPermit(async () => "second");
    await Promise.resolve();
    await Promise.resolve();
    expect(await next).toBe("second");
  });

  test("waiters are served in FIFO order", async () => {
    const semaphore = __createSemaphoreForTest(1);
    const order: string[] = [];

    const first = semaphore.acquire().then(() => order.push("first"));
    const second = semaphore.acquire().then(() => order.push("second"));
    const third = semaphore.acquire().then(() => order.push("third"));

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["first"]);

    semaphore.release();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["first", "second"]);

    semaphore.release();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["first", "second", "third"]);

    await Promise.all([first, second, third]);
  });

  test("acquire resolves immediately while permits remain", async () => {
    const semaphore = __createSemaphoreForTest(2);
    await semaphore.acquire();
    await semaphore.acquire();
    let queued = false;
    const pending = semaphore.acquire().then(() => {
      queued = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(queued).toBe(false);
    semaphore.release();
    await pending;
    expect(queued).toBe(true);
  });

  test("release clamps to the instance's initial permit count", async () => {
    const semaphore = __createSemaphoreForTest(2);
    semaphore.release();
    semaphore.release();
    semaphore.release();
    let resolvedCount = 0;
    const mark = () => {
      resolvedCount += 1;
    };
    const first = semaphore.acquire().then(mark);
    const second = semaphore.acquire().then(mark);
    const third = semaphore.acquire().then(mark);
    await Promise.resolve();
    await Promise.resolve();
    expect(resolvedCount).toBe(2);
    semaphore.release();
    await Promise.all([first, second, third]);
    expect(resolvedCount).toBe(3);
  });

  test("the shared module semaphore bounds in-flight work at its permit count", async () => {
    const inFlight = { current: 0, peak: 0 };
    const gates = Array.from({ length: UPLOAD_CONCURRENCY * 2 }, () => deferred<void>());

    const done = Promise.all(
      gates.map((gate) =>
        uploadSemaphore.withPermit(async () => {
          inFlight.current += 1;
          inFlight.peak = Math.max(inFlight.peak, inFlight.current);
          await gate.promise;
          inFlight.current -= 1;
        }),
      ),
    );

    for (const gate of gates) {
      await Promise.resolve();
      await Promise.resolve();
      gate.resolve();
    }

    await done;
    expect(inFlight.peak).toBeLessThanOrEqual(UPLOAD_CONCURRENCY);
    expect(inFlight.peak).toBeGreaterThan(0);
  });
});
