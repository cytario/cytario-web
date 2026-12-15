import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { isRetryableError, isUrlExpiredError, RetryExhaustedError, withRetries } from "../retry";

const httpError = (status: number, body = "") =>
  Object.assign(new Error(`http ${status}`), { status, body });

describe("retry classification", () => {
  test("retries HTTP 429", () => {
    expect(isRetryableError(httpError(429))).toBe(true);
  });

  test("retries HTTP 5xx", () => {
    expect(isRetryableError(httpError(500))).toBe(true);
    expect(isRetryableError(httpError(502))).toBe(true);
    expect(isRetryableError(httpError(503))).toBe(true);
  });

  test("does not retry other 4xx", () => {
    expect(isRetryableError(httpError(400))).toBe(false);
    expect(isRetryableError(httpError(403))).toBe(false);
    expect(isRetryableError(httpError(404))).toBe(false);
  });

  test("retries network TypeError", () => {
    expect(isRetryableError(new TypeError("Failed to fetch"))).toBe(true);
  });

  test("does not retry unknown errors", () => {
    expect(isRetryableError(new Error("anything"))).toBe(false);
    expect(isRetryableError(undefined)).toBe(false);
  });

  test("detects the S3 URL-expired signature on 403", () => {
    expect(
      isUrlExpiredError(
        httpError(
          403,
          "<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>",
        ),
      ),
    ).toBe(true);
    expect(isUrlExpiredError(httpError(403, "plain denial"))).toBe(false);
    expect(isUrlExpiredError(httpError(400, "Request has expired"))).toBe(false);
  });

  test("detects the embedded STS token's own expiry (ExpiredToken)", () => {
    expect(
      isUrlExpiredError(
        httpError(
          400,
          "<Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>",
        ),
      ),
    ).toBe(true);
    expect(
      isUrlExpiredError(
        httpError(
          403,
          "<Error><Code>ExpiredTokenException</Code><Message>Token expired</Message></Error>",
        ),
      ),
    ).toBe(true);
    expect(isUrlExpiredError(httpError(400, "plain bad request"))).toBe(false);
  });
});

describe("withRetries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("returns the first success without sleeping", async () => {
    const fn = vi.fn(async () => "ok");
    const result = await withRetries(fn, { sleep: vi.fn() });
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test("retries a 429 then succeeds with exponential schedule", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const fn = async () => {
      calls += 1;
      if (calls === 1) throw httpError(429);
      return "ok";
    };
    const pending = withRetries(fn, {
      baseDelayMs: 500,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const result = await pending;
    expect(result).toBe("ok");
    expect(sleeps).toEqual([500]);
  });

  test("doubles the delay per attempt and caps it", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const fn = async () => {
      calls += 1;
      if (calls <= 4) throw httpError(503);
      return "ok";
    };
    await withRetries(fn, {
      baseDelayMs: 500,
      maxDelayMs: 2000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([500, 1000, 2000, 2000]);
  });

  test("throws immediately on a non-retryable error", async () => {
    const fn = vi.fn(async () => {
      throw httpError(400);
    });
    const sleeps = vi.fn();
    await expect(withRetries(fn, { sleep: sleeps })).rejects.toMatchObject({ status: 400 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleeps).not.toHaveBeenCalled();
  });

  test("wraps the last error in RetryExhaustedError after attempts are exhausted", async () => {
    const fn = vi.fn(async () => {
      throw httpError(503);
    });
    const error = await withRetries(fn, { attempts: 3, sleep: vi.fn() }).catch(
      (thrown: unknown) => thrown,
    );
    expect(fn).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(RetryExhaustedError);
    expect((error as RetryExhaustedError).lastError).toMatchObject({ status: 503 });
    expect((error as RetryExhaustedError).message).not.toBe("");
  });

  test("abort signal stops the retry loop", async () => {
    const controller = new AbortController();
    controller.abort();
    const fn = vi.fn(async () => "ok");
    await expect(withRetries(fn, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fn).not.toHaveBeenCalled();
  });
});
