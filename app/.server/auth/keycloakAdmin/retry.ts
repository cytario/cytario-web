const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRY_BASE_DELAY_MS = 250;
const MAX_ATTEMPTS = 3;

interface ErrorWithStatus {
  status?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isTransientStatus(status: number): boolean {
  return TRANSIENT_STATUSES.has(status);
}

/** Carries an HTTP status without assuming a specific API client, so callers
 * that don't share an error class can still fail transiently. */
export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpStatusError";
  }
}

/** True for transient upstream states worth another attempt: rate limiting,
 * server-side errors, and network-level fetch rejections. */
export function isTransientFailure(error: unknown): boolean {
  const status = (error as ErrorWithStatus)?.status;
  if (typeof status === "number") return isTransientStatus(status);
  // fetch rejects with TypeError on network-level failures (DNS, reset, timeout)
  return error instanceof TypeError;
}

/** Retries an operation whose failures carry a transient HTTP status (or are
 * network-level fetch rejections) up to MAX_ATTEMPTS with exponential backoff.
 * Non-transient errors, and the final attempt's error, propagate unchanged. */
export async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === MAX_ATTEMPTS || !isTransientFailure(error)) throw error;
      await sleep(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
    }
  }
  throw lastError;
}
