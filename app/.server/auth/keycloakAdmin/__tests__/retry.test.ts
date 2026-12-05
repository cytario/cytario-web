import { describe, expect, test, vi } from "vitest";

const { HttpStatusError, isTransientFailure, withRetry } = await import("../retry");

describe("withRetry", () => {
  test("returns the first success without delay", async () => {
    const operation = vi.fn().mockResolvedValue("ok");

    await expect(withRetry(operation)).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(1);
  });

  test("retries a transient status error and succeeds on the next attempt", async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new HttpStatusError(429, "rate limited"))
      .mockResolvedValueOnce("ok");

    await expect(withRetry(operation)).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  test("gives up after three attempts and propagates the last error", async () => {
    const operation = vi.fn().mockRejectedValue(new HttpStatusError(503, "unavailable"));

    await expect(withRetry(operation)).rejects.toThrow("unavailable");
    expect(operation).toHaveBeenCalledTimes(3);
  });

  test("propagates a non-transient error immediately without retry", async () => {
    const operation = vi.fn().mockRejectedValue(new HttpStatusError(404, "missing"));

    await expect(withRetry(operation)).rejects.toThrow("missing");
    expect(operation).toHaveBeenCalledTimes(1);
  });

  test("retries network-level TypeError rejections", async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce("ok");

    await expect(withRetry(operation)).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  test("stops retrying once an attempt succeeds mid-sequence", async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new HttpStatusError(500, "server error"))
      .mockRejectedValueOnce(new HttpStatusError(429, "rate limited"))
      .mockResolvedValueOnce("ok");

    await expect(withRetry(operation)).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(3);
  });
});

describe("isTransientFailure", () => {
  test.each([429, 500, 502, 503, 504])("treats %d as transient", (status) => {
    expect(isTransientFailure(new HttpStatusError(status, "boom"))).toBe(true);
  });

  test.each([400, 401, 403, 404, 409])("treats %d as permanent", (status) => {
    expect(isTransientFailure(new HttpStatusError(status, "boom"))).toBe(false);
  });

  test("treats a TypeError as transient", () => {
    expect(isTransientFailure(new TypeError("fetch failed"))).toBe(true);
  });

  test("treats an error without a status as permanent", () => {
    expect(isTransientFailure(new Error("boom"))).toBe(false);
  });
});
