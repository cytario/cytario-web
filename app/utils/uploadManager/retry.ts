export interface TransportError extends Error {
  status?: number;
  body?: string;
}

export class RetryExhaustedError extends Error {
  constructor(
    readonly attempts: number,
    readonly lastError: unknown,
  ) {
    super(`Failed after ${attempts} attempts`);
    this.name = "RetryExhaustedError";
  }
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_ATTEMPTS = 10;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isNetworkError = (error: unknown): boolean => error instanceof TypeError;

const httpStatus = (error: unknown): number | undefined => {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
};

const errorBody = (error: unknown): string | undefined => {
  if (typeof error === "object" && error !== null && "body" in error) {
    const body = (error as { body?: unknown }).body;
    return typeof body === "string" ? body : undefined;
  }
  return undefined;
};

/**
 * S3's expiring-end-of-session rejections. A part URL fails past its
 * X-Amz-Date window ("Request has expired"), or when the STS session token
 * embedded in it dies first ("ExpiredToken" / "ExpiredTokenException") — the
 * dominant timing once a credential is partway through its hour. Both are
 * re-begin-worthy: the recovery is identical, fresh URLs from a rotated
 * credential.
 */
export function isUrlExpiredError(error: unknown): boolean {
  const body = errorBody(error) ?? "";
  if (httpStatus(error) === 403 && body.includes("Request has expired")) return true;
  return httpStatus(error) !== undefined && body.includes("ExpiredToken");
}

export function isRetryableError(error: unknown): boolean {
  if (isNetworkError(error)) return true;
  const status = httpStatus(error);
  if (status === undefined) return false;
  if (status === 429) return true;
  if (status >= 500 && status <= 599) return true;
  return false;
}

/**
 * Exponential backoff around one transport attempt: HTTP 429, 5xx, and
 * network failures retry; every other 4xx (auth, validation, signature
 * denial) surfaces immediately — the server will reject it again.
 */
export async function withRetries<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const doSleep = options.sleep ?? sleep;

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      if (!isRetryableError(error)) throw error;
      if (attempt === attempts - 1) throw new RetryExhaustedError(attempts, lastError);
      const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
      await doSleep(delay);
    }
  }
  throw new RetryExhaustedError(attempts, lastError);
}
