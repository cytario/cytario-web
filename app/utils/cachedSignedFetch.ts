import {
  RangeCachePartition,
  rangeCachePartition,
  type CacheDependencies,
} from "~/utils/rangeCache";
import type { SignedFetch } from "~/utils/signedFetch";

/**
 * Wraps the signed fetch handed to a format handler's `load` with the
 * app-owned range cache. Every image format reads its object data through
 * `signedFetch` with a `Range` header — the built-in OME-TIFF/OME-Zarr
 * transports and every format plugin's reader — so wrapping here caches
 * tiles, chunks and header/IFD blocks for all of them without any handler
 * change. The wrap is applied to the load path only: sidecar syncs
 * (annotations, view settings) read files that change within a session and
 * keep the plain fetch.
 *
 * A hit returns a real `Response` (status 206) whose `Content-Range` and
 * `ETag` headers are rebuilt from the stored object record. The header is
 * only ever emitted with a concrete total — geotiff's parser throws on
 * `bytes a-b/*` — and a warm open without a known size simply omits it,
 * exactly as a cold open on a bucket that exposes no `Content-Range` does.
 *
 * Each object's ETag is validated once per page session with a signed HEAD
 * before its first cached byte is served (single-flight: concurrent and
 * later reads share one HEAD); a mismatch purges that object's entries
 * before anything is served. Image data is immutable per object version, so
 * a match holds for the session.
 *
 * Cache writes run on a bounded shared queue: a small concurrent pool
 * across ALL objects (a slide is one URL — a per-URL chain would serialize
 * every tile write of the slide), and new writes are dropped once the
 * backlog crosses its limit. The cache is best-effort; a dropped write only
 * costs a later miss. Cancellation is honored at every await: a read whose
 * signal fired while it waited in the cache layer never reaches the network.
 */

const parseRange = (value: string): { start: number; end: number } | null => {
  const match = /^bytes=(\d+)-(\d+)$/.exec(value);
  return match ? { start: Number(match[1]), end: Number(match[2]) } : null;
};

const parseContentRange = (
  value: string,
): { start: number; end: number; size: number | null } | null => {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(value);
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    size: match[3] === "*" ? null : Number(match[3]),
  };
};

const warnOnce = (() => {
  const warned = new Set<string>();
  return (scope: string, error: unknown) => {
    if (warned.has(scope)) return;
    warned.add(scope);
    console.warn(`[cachedSignedFetch] ${scope} failed:`, error);
  };
})();

const abortError = (): DOMException =>
  new DOMException("The range-cache wrapper aborted the request.", "AbortError");

/** Concurrent Cache Storage writes across all objects. */
const WRITE_CONCURRENCY = 16;

/**
 * At most this many S3 requests in flight at once. Chrome refuses
 * request storms with ERR_INSUFFICIENT_RESOURCES at a few thousand; a
 * stripped level's merged reads plus tile reads stay well under this.
 * Queued requests honour cancellation: one whose signal fires leaves
 * the queue without ever being sent.
 */
const MAX_IN_FLIGHT_REQUESTS = 48;
/**
 * Budget for the session-shared validation HEAD. It carries no caller
 * signal and every range read of the object awaits it, so an unbounded
 * hang would wedge the object's whole tile pipeline without an error —
 * the request is issued but nothing settles. Expiry takes the cold path
 * (validation is retryable on a later read) instead of waiting forever.
 */
export const ETAG_HEAD_TIMEOUT_MS = 15_000;
/**
 * Backlog limit: queued entries beyond this are dropped (best-effort cache).
 * A cold slide open queues several hundred small tile writes in a burst; the
 * cap must sit above that so an ordinary load never drops, while still
 * bounding the held buffers if a background write path stalls.
 */
const WRITE_BACKLOG_ENTRIES = 4_000;
/** Backlog limit in bytes: a queued tile's ArrayBuffer is held until written. */
const WRITE_BACKLOG_BYTES = 64 * 1024 * 1024;

/** A plain, single-header Range request — the shape every format reader sends. */
const parsePlainRange = (init: RequestInit | undefined): { start: number; end: number } | null => {
  if ((init?.method ?? "GET").toUpperCase() !== "GET") return null;
  const headers = init?.headers as Record<string, string> | undefined;
  if (!headers || typeof headers !== "object") return null;
  const entries = Object.entries(headers);
  if (entries.length !== 1) return null;
  const [name, value] = entries[0];
  if (name.toLowerCase() !== "range" || typeof value !== "string") return null;
  return parseRange(value);
};

/** Identity of one prefetched range: the object plus the exact byte span. */
const prefetchKey = (url: string, start: number, end: number): string =>
  `${url}\u0000${start}-${end}`;

/**
 * How many prefetched ranges are retained at once. A prefetch that is never
 * consumed (the viewer unmounts first, or the loader reads a different span)
 * must not pin its bytes for the session.
 */
const MAX_PREFETCH_ENTRIES = 8;

/** Bytes fetched ahead of the loader's own read, with the metadata to serve them. */
interface PrefetchedRange {
  data: ArrayBuffer;
  etag: string;
  size: number | null;
}

/**
 * One wrapper per (user, org), shared by every load of the page session —
 * the directory previews and the full viewer validate each object once,
 * not once per component. Constructed directly by tests.
 */
interface QueuedWrite {
  url: string;
  etag: string;
  start: number;
  end: number;
  data: ArrayBuffer;
}

export class CachedSignedFetchFactory {
  private readonly partition: RangeCachePartition;
  /** Per URL: the session's validation outcome (one HEAD, shared by all reads). */
  private readonly etags = new Map<string, Promise<string | null>>();
  /** The last ETag/size record written per object; setEtag queues only when
   * it changes, not per tile — the control queue is never dropped. */
  private readonly recordedObjects = new Map<string, { etag: string; size: number | null }>();
  /** Bounded write queue, shared across all objects. */
  private readonly writeQueue: QueuedWrite[] = [];
  private writeBacklogBytes = 0;
  private writeInFlight = 0;
  /**
   * A page unload destroys the in-memory queue, losing pending writes (a
   * warm reload then re-fetches them). Draining at unload cannot be awaited,
   * but starting every queued put maximizes what Cache Storage completes.
   */
  private readonly onPageHide = () => this.drainQueueForUnload();
  /** Test seam for the validation HEAD budget — production uses the constant. */
  private readonly etagHeadTimeoutMs: number;

  constructor(
    scope: { userId: string; organization: string },
    dependencies?: ConstructorParameters<typeof RangeCachePartition>[1],
    etagHeadTimeoutMs: number = ETAG_HEAD_TIMEOUT_MS,
  ) {
    this.partition = rangeCachePartition(scope, dependencies);
    this.etagHeadTimeoutMs = etagHeadTimeoutMs;
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.onPageHide);
    }
  }

  wrap(signedFetch: SignedFetch): SignedFetch {
    return (url, init) => this.throttledFetch(signedFetch, url, init);
  }

  /**
   * Ranges fetched ahead of their consumer, keyed by object+span. Each entry is
   * the in-flight resolution, so a consumer that arrives while the prefetch is
   * still running awaits the same request instead of issuing a second one.
   * Insertion order is eviction order (a small bound, not an LRU).
   */
  private readonly prefetched = new Map<string, Promise<PrefetchedRange | null>>();

  /**
   * Fetch one range ahead of its consumer — the viewer chunk is still loading
   * when the route already knows the object URL, so the TIFF header read does
   * not have to wait for it. The request takes the normal cached path (ETag
   * validation, then Cache Storage, then network), so a warm session serves the
   * prefetch from storage; the bytes stay in memory for the first consumer of
   * that exact range, which awaits the in-flight request rather than issuing a
   * second one.
   */
  prefetchRange(signedFetch: SignedFetch, url: string, start: number, end: number): void {
    const key = prefetchKey(url, start, end);
    if (this.prefetched.has(key)) return;
    const pending = this.readPrefetched(signedFetch, url, start, end).catch(() => null);
    this.prefetched.set(key, pending);
    while (this.prefetched.size > MAX_PREFETCH_ENTRIES) {
      const oldest = this.prefetched.keys().next().value;
      if (oldest === undefined) break;
      this.prefetched.delete(oldest);
    }
  }

  /**
   * The normal cached read behind `prefetchRange` - same ETag validation and
   * Cache Storage lookup, so a warm session serves the prefetch from storage
   * instead of the network. Tagged so `fetch` does not consume its own entry.
   */
  private readPrefetched(
    signedFetch: SignedFetch,
    url: string,
    start: number,
    end: number,
  ): Promise<PrefetchedRange | null> {
    return this.throttledFetch(
      signedFetch,
      url,
      { headers: { Range: `bytes=${start}-${end}` } },
      true,
    ).then(async (response) => {
      if (!response.ok || response.status !== 206) return null;
      const etag = response.headers.get("ETag");
      const data = await response.arrayBuffer();
      if (!etag || data.byteLength === 0) return null;
      const contentRange = parseContentRange(response.headers.get("Content-Range") ?? "");
      return { data, etag, size: contentRange?.size ?? null };
    });
  }

  private inFlight = 0;
  /** Waiters woken with a slot reserved but not yet started. */
  private reserved = 0;
  private readonly waiting: { release: () => void; onAbort: () => void; granted: boolean }[] = [];

  /**
   * Bounds concurrent S3 requests: a request storm makes the browser refuse
   * connections outright (surfacing as misleading fetch TypeErrors), so
   * beyond the limit a request waits for a slot — leaving the queue at once
   * if its signal fires while it waits. A cancelled waiter never consumes a
   * wake: it dequeues itself, and every freed slot is passed on while the
   * limit allows.
   */
  private async throttledFetch(
    signedFetch: SignedFetch,
    url: string,
    init?: RequestInit,
    isPrefetch = false,
  ): Promise<Response> {
    for (;;) {
      while (this.inFlight + this.reserved >= MAX_IN_FLIGHT_REQUESTS) {
        const signal = init?.signal;
        if (signal?.aborted) throw abortError();

        let waiter!: { release: () => void; onAbort: () => void; granted: boolean };
        const slot = new Promise<void>((resolve) => {
          waiter = {
            release: resolve,
            granted: false,
            onAbort: () => {
              const index = this.waiting.indexOf(waiter);
              if (index >= 0) this.waiting.splice(index, 1);
              // A queued waiter holds no reservation: wake it to throw. A
              // granted one settles its reservation when it wakes.
              if (!waiter.granted) waiter.release();
            },
          };
        });
        this.waiting.push(waiter);
        signal?.addEventListener("abort", waiter.onAbort, { once: true });
        try {
          await slot;
        } finally {
          signal?.removeEventListener("abort", waiter.onAbort);
        }
        if (waiter.granted) this.reserved -= 1;
        if (signal?.aborted) {
          this.pumpWaiting();
          throw abortError();
        }
      }
      this.inFlight += 1;
      try {
        return await this.fetch(signedFetch, url, init, isPrefetch);
      } finally {
        this.inFlight -= 1;
        this.pumpWaiting();
      }
    }
  }

  /** Grants free slots to queued waiters, one reservation per waiter. */
  private pumpWaiting(): void {
    while (this.inFlight + this.reserved < MAX_IN_FLIGHT_REQUESTS && this.waiting.length > 0) {
      const waiter = this.waiting.shift()!;
      waiter.granted = true;
      this.reserved += 1;
      waiter.release();
    }
  }

  /**
   * The prefetched bytes for a range, awaited if the prefetch is still in
   * flight, and consumed so a second read goes to the cache.
   */
  private async takePrefetched(
    url: string,
    start: number,
    end: number,
  ): Promise<PrefetchedRange | null> {
    const key = prefetchKey(url, start, end);
    const pending = this.prefetched.get(key);
    if (!pending) return null;
    this.prefetched.delete(key);
    return pending;
  }

  private async fetch(
    signedFetch: SignedFetch,
    url: string,
    init?: RequestInit,
    isPrefetch = false,
  ): Promise<Response> {
    const range = parsePlainRange(init);
    if (!range) return signedFetch(url, init);
    // A tile the caller cancelled while it waited in the cache layer must
    // never reach the network.
    if (init?.signal?.aborted) throw abortError();

    if (!isPrefetch) {
      const prefetched = await this.takePrefetched(url, range.start, range.end);
      if (prefetched) {
        return syntheticRangeResponse(
          prefetched.etag,
          range.start,
          prefetched.data,
          prefetched.size,
        );
      }
      if (init?.signal?.aborted) throw abortError();
    }

    const etag = await this.resolveEtag(signedFetch, url);
    if (init?.signal?.aborted) throw abortError();
    if (etag) {
      // The cache lookup holds a throttle slot; a wedged IndexedDB/Cache
      // Storage read would park every read of the object with no error
      // and no request ever issued — the same zero-fetch signature a
      // hung validation HEAD produces. Bounded the same way: on expiry the
      // read takes the network path instead of waiting forever.
      const cached = await this.withBudget(
        () => this.partition.read(url, etag, range.start, range.end),
        undefined,
      );
      if (init?.signal?.aborted) throw abortError();
      if (cached) {
        const size = await this.withBudget(() => this.partition.getObjectSize(url), undefined);
        return syntheticRangeResponse(etag, range.start, cached, size);
      }
    }

    const response = await signedFetch(url, init);
    if (!response.ok || response.status !== 206) return response;

    const data = await response.arrayBuffer();
    // The caller went away while the body streamed; a fetched body is still
    // served (the consumer exists), but it is not worth caching.
    const signalAborted = init?.signal?.aborted === true;
    const responseEtag = response.headers.get("ETag");
    const requested = range.end - range.start + 1;
    if (data.byteLength === 0 || data.byteLength > requested || !responseEtag) {
      return new Response(data, response);
    }

    // A short body is a range that ran past the end of the file: the size is
    // start + byteLength, and the real end is start + byteLength - 1.
    const actualEnd = range.start + data.byteLength - 1;
    const contentRange = parseContentRange(response.headers.get("Content-Range") ?? "");
    const size =
      data.byteLength < requested ? range.start + data.byteLength : (contentRange?.size ?? null);

    // The entry is stored under the REQUESTED range — tile ranges are
    // deterministic, so the same key comes back on every load — while the
    // header below reports the actual end a past-EOF read served.
    if (!signalAborted) {
      this.enqueueWrite({ url, etag: responseEtag, start: range.start, end: range.end, data });
      const recorded = this.recordedObjects.get(url);
      const recordChanged =
        recorded === undefined ||
        recorded.etag !== responseEtag ||
        (size !== null && recorded.size !== size);
      if (recordChanged) {
        const etagForRecord = responseEtag;
        const sizeForRecord = size;
        this.enqueueControl(async () => {
          this.recordedObjects.set(url, { etag: etagForRecord, size: sizeForRecord });
          await this.partition.setEtag(url, etagForRecord, sizeForRecord ?? undefined);
        });
      }
    }

    const headers = new Headers(response.headers);
    if (!headers.has("Content-Range") && size !== null) {
      headers.set("Content-Range", `bytes ${range.start}-${actualEnd}/${size}`);
    }
    return new Response(data, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  /**
   * Queues a body write on the bounded shared queue. Beyond the backlog
   * limits the write is dropped — the cache is best-effort, and holding
   * megabytes of tile buffers to write them later is the failure mode.
   */
  private enqueueWrite(entry: QueuedWrite): void {
    if (
      this.writeQueue.length >= WRITE_BACKLOG_ENTRIES ||
      this.writeBacklogBytes + entry.data.byteLength > WRITE_BACKLOG_BYTES
    ) {
      return;
    }
    this.writeBacklogBytes += entry.data.byteLength;
    this.writeQueue.push(entry);
    this.pumpWrites();
  }

  /** Control operations (ETag records) are tiny and never dropped. */
  private enqueueControl(operation: () => Promise<void>): void {
    this.controlQueue.push(operation);
    this.pumpWrites();
  }
  private readonly controlQueue: (() => Promise<void>)[] = [];

  /** Runs queued writes with a small concurrency across all objects. */
  private pumpWrites(): void {
    while (this.writeInFlight < WRITE_CONCURRENCY) {
      const control = this.controlQueue.shift();
      if (control) {
        this.runWrite(control());
        continue;
      }
      const entry = this.writeQueue.shift();
      if (!entry) return;
      this.writeBacklogBytes -= entry.data.byteLength;
      const write = this.partition
        .write(entry.url, entry.etag, entry.start, entry.end, entry.data)
        .catch((error) => warnOnce(`cache write ${entry.url}`, error));
      this.runWrite(write);
    }
  }

  /** Starts every queued write at once; used when the page is unloading. */
  private drainQueueForUnload(): void {
    while (this.writeQueue.length > 0) {
      const entry = this.writeQueue.shift()!;
      this.writeBacklogBytes -= entry.data.byteLength;
      void this.partition
        .write(entry.url, entry.etag, entry.start, entry.end, entry.data)
        .catch(() => undefined);
    }
    while (this.controlQueue.length > 0) {
      void this.controlQueue.shift()!().catch(() => undefined);
    }
  }

  private runWrite(promise: Promise<void>): void {
    this.writeInFlight += 1;
    void promise.finally(() => {
      this.writeInFlight -= 1;
      this.pumpWrites();
    });
  }

  /**
   * The ETag this session trusts for the object, resolved by one signed HEAD
   * (whose safelisted `Content-Length` also records the size) when a stored
   * ETag exists. A resolved validation is kept for the page session, so every
   * read of the object — concurrent or later, preview or viewer — shares one
   * HEAD. An unvalidated resolution (a first-ever open, whose background
   * write has not stored an ETag yet) is NOT kept: the next read re-resolves,
   * and once the stored ETag appears it takes exactly one HEAD. Only a
   * rejected validation is dropped, so a failed HEAD can be retried.
   */
  private resolveEtag(signedFetch: SignedFetch, url: string): Promise<string | null> {
    const existing = this.etags.get(url);
    if (existing) return existing;
    const resolution = this.validateEtag(signedFetch, url);
    const etag = resolution.then((validated) => validated.etag);
    // An unvalidated resolution (a first-ever open — its background write has
    // not stored an ETag yet) is dropped: the next read re-resolves, and once
    // the stored ETag appears it takes exactly one HEAD. A validated outcome
    // (a HEAD ran, whether or not it yielded an ETag) stays for the session.
    // A rejection is dropped either way, so a failed HEAD can be retried.
    void resolution
      .then((validated) => {
        if (!validated.headRan && this.etags.get(url) === etag) this.etags.delete(url);
      })
      .catch(() => {
        if (this.etags.get(url) === etag) this.etags.delete(url);
      });
    this.etags.set(url, etag);
    return etag;
  }

  private async validateEtag(
    signedFetch: SignedFetch,
    url: string,
  ): Promise<{ headRan: boolean; etag: string | null }> {
    // The stored-ETag lookup is an IndexedDB read the whole session shares;
    // a wedged one parks every read of the object behind it. An undefined
    // outcome is exactly the never-opened case: no validation, cold path.
    const stored = await this.withBudget(() => this.partition.getEtag(url), undefined);
    if (!stored) return { headRan: false, etag: null };

    // The HEAD is shared by the whole session and observed by no caller
    // signal, so it alone bounds itself: on expiry the object takes the
    // cold path and the resolution is dropped (retryable), never pinned
    // — a wedged validation would hold every read of the object forever.
    const head = await this.fetchHead(signedFetch, url);
    if (head === "expired") return { headRan: false, etag: null };
    const headEtag = head?.ok ? head.headers.get("ETag") : null;
    const contentLength = head?.headers.get("Content-Length") ?? null;
    const headSize = contentLength !== null ? Number(contentLength) : undefined;
    const size = headSize !== undefined && Number.isFinite(headSize) ? headSize : undefined;

    if (headEtag) {
      // A changed object never serves cached ranges: the new ETag's record
      // replaces the old one, dropping the old ETag's entries.
      await this.partition.setEtag(url, headEtag, size);
      return { headRan: true, etag: headEtag };
    }
    // An unverifiable HEAD (opaque response, missing ETag) must not serve
    // possibly-stale bytes: this session takes the cold path for the object.
    return { headRan: true, etag: null };
  }

  /** One HEAD, bounded: resolves null on any failure, "expired" on timeout. */
  private async fetchHead(
    signedFetch: SignedFetch,
    url: string,
  ): Promise<Response | null | "expired"> {
    const controller = new AbortController();
    // The budget races the transport as well as aborting it: a hang below
    // fetch (a wedged promise chain) never observes the signal, so the
    // expiry must settle the validation on its own.
    let budget: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      budget = setTimeout(() => {
        controller.abort();
        resolve("expired");
      }, this.etagHeadTimeoutMs);
    });
    const head = signedFetch(url, { method: "HEAD", signal: controller.signal }).catch(() => null);
    const outcome = await Promise.race([head, expired]);
    if (budget !== undefined) clearTimeout(budget);
    return outcome;
  }

  /**
   * Runs a cache-layer lookup under the same budget as the validation HEAD.
   * The lookup has no signal to abort (IndexedDB and Cache Storage offer
   * none), so an expired lookup resolves the `fallback` instead — the
   * caller treats it as an empty outcome and takes its uncached path, never
   * waiting forever on storage that wedged.
   */
  private async withBudget<T>(lookup: () => Promise<T>, fallback: T): Promise<T> {
    let budget: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<T>((resolve) => {
      budget = setTimeout(() => resolve(fallback), this.etagHeadTimeoutMs);
    });
    const outcome = await Promise.race([lookup(), expired]);
    if (budget !== undefined) clearTimeout(budget);
    return outcome;
  }
}

const sharedFactories = new Map<string, CachedSignedFetchFactory>();

/**
 * The page-session factory for a (user, org) scope. Every mount site —
 * preview cards, the objects route — shares one instance, so per-object
 * ETag validation (one HEAD per session) is shared across them.
 */
export const cachedSignedFetchFactory = (
  scope: { userId: string; organization: string },
  dependencies?: ConstructorParameters<typeof RangeCachePartition>[1],
): CachedSignedFetchFactory => {
  const key = `${scope.userId} ${scope.organization}`;
  let factory = sharedFactories.get(key);
  if (!factory || factoryDependencies.get(factory) !== dependencies) {
    factory = new CachedSignedFetchFactory(scope, dependencies);
    sharedFactories.set(key, factory);
    factoryDependencies.set(factory, dependencies);
  }
  return factory;
};

const factoryDependencies = new WeakMap<
  CachedSignedFetchFactory,
  CacheDependencies | null | undefined
>();

const syntheticRangeResponse = (
  etag: string,
  start: number,
  data: ArrayBuffer,
  size: number | null | undefined,
): Response => {
  const headers = new Headers({
    "Content-Length": String(data.byteLength),
    ETag: etag,
  });
  // Only a concrete total is ever emitted: geotiff's parser throws on
  // `bytes a-b/*`, and consumers treat an absent header exactly as they do
  // a cold open on a bucket that exposes nothing.
  if (size != null) {
    headers.set("Content-Range", `bytes ${start}-${start + data.byteLength - 1}/${size}`);
  }
  return new Response(data, { status: 206, headers });
};
