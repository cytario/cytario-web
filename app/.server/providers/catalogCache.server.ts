import { cytarioConfig } from "~/config";

/** Burst window: a successful lookup is shared this long before the next call re-reads its source — short so catalog changes show within seconds. */
export const CATALOG_BURST_WINDOW_MS = 2_000;

const CATALOG_CACHE_MAX_ENTRIES = 100;

/** The two ways a catalog may be fetched: a user's bearer token, or the service secret. */
export type CatalogAuthMode = "user" | "service";

interface CatalogCacheEntry<T> {
  success?: { value: T; expiresAt: number };
  failure?: { error: unknown; expiresAt: number };
  inflight?: Promise<T>;
}

export interface CatalogCache<T> {
  get(organization: string, accessToken?: string): Promise<T>;
  getForService(organization: string): Promise<T>;
  clear(): void;
}

/**
 * Fetch-through cache for whole-org catalogs: always refetches on demand, coalesces concurrent callers onto one in-flight promise, serves a success only within the burst window, and memoizes failures for `providers.catalogFailureBackoffMs`.
 * `buildCacheKey` must already separate the auth modes, and `retryFailure` exempts a token-tied refusal from memoization — the caller can influence it.
 */
export function createCatalogCache<T>(
  fetchCatalog: (organization: string, mode: CatalogAuthMode, accessToken?: string) => Promise<T>,
  buildCacheKey: (organization: string, mode: CatalogAuthMode) => string,
  retryFailure?: (error: unknown) => boolean,
): CatalogCache<T> {
  const cache = new Map<string, CatalogCacheEntry<T>>();

  function evictOldestIfFull(): void {
    if (cache.size >= CATALOG_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
  }

  async function lookup(
    organization: string,
    mode: CatalogAuthMode,
    accessToken?: string,
  ): Promise<T> {
    const cacheKey = buildCacheKey(organization, mode);
    const now = Date.now();

    const cached = cache.get(cacheKey);
    if (cached) {
      if (cached.success && cached.success.expiresAt > now) return cached.success.value;
      if (cached.inflight) return cached.inflight;
      if (cached.failure && cached.failure.expiresAt > now) throw cached.failure.error;
      cache.delete(cacheKey);
    }

    const entry: CatalogCacheEntry<T> = {};
    const promise = fetchCatalog(organization, mode, accessToken).then(
      (value) => {
        entry.success = { value, expiresAt: Date.now() + CATALOG_BURST_WINDOW_MS };
        entry.inflight = undefined;
        return value;
      },
      (error: unknown) => {
        if (retryFailure?.(error) !== true) {
          entry.failure = {
            error,
            expiresAt: Date.now() + cytarioConfig.providers.catalogFailureBackoffMs,
          };
        }
        entry.inflight = undefined;
        throw error;
      },
    );
    entry.inflight = promise;

    evictOldestIfFull();
    cache.set(cacheKey, entry);
    return promise;
  }

  function get(organization: string, accessToken?: string): Promise<T> {
    return lookup(organization, "user", accessToken);
  }

  function getForService(organization: string): Promise<T> {
    return lookup(organization, "service");
  }

  function clear(): void {
    cache.clear();
  }

  return { get, getForService, clear };
}
