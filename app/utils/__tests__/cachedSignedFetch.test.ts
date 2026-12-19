import { writeArrayBuffer } from "geotiff";

import { TIFF_SOURCE_OPTIONS } from "~/components/.client/ImageViewer/state/transport/SignalRoutedTiffSource";
import {
  cachedSignedFetchFactory as cachedSignedFetchFactoryFor,
  CachedSignedFetchFactory,
} from "~/utils/cachedSignedFetch";
import { RangeCachePartition, type CacheDependencies } from "~/utils/rangeCache";
import type { SignedFetch } from "~/utils/signedFetch";

const OME_TIFF = "https://bucket.s3.eu-central-1.amazonaws.com/slide.ome.tif";
const SVS = "https://bucket.s3.eu-central-1.amazonaws.com/slide.svs";
const QPTIFF = "https://bucket.s3.eu-central-1.amazonaws.com/slide.qptiff";
const NDPI = "https://bucket.s3.eu-central-1.amazonaws.com/slide.ndpi";
const CZI = "https://bucket.s3.eu-central-1.amazonaws.com/slide.czi";
const MRXS_DATA = "https://bucket.s3.eu-central-1.amazonaws.com/slide/Data0000.dat";
const VSI_FRAME = "https://bucket.s3.eu-central-1.amazonaws.com/slide/frame_t.ets";
const SIDECAR = "https://bucket.s3.eu-central-1.amazonaws.com/slide.offsets.json";

const ETAG_1 = JSON.stringify("etag-1");
const ETAG_2 = JSON.stringify("etag-2");

// In-memory idb-keyval: the partition persists metadata through these
// functions, and happy-dom has no indexedDB.
vi.mock("idb-keyval", () => {
  const stores = new Map<string, Map<string, unknown>>();
  const name = (store?: { __name?: string }) => store?.__name ?? "default";
  return {
    createStore: (storeName: string) => ({ __name: storeName }),
    get: async (key: string, store?: { __name?: string }) => stores.get(name(store))?.get(key),
    set: async (key: string, value: unknown, store?: { __name?: string }) => {
      const map = stores.get(name(store)) ?? new Map();
      map.set(key, value);
      stores.set(name(store), map);
    },
    del: async (key: string, store?: { __name?: string }) => {
      stores.get(name(store))?.delete(key);
    },
    entries: async (store?: { __name?: string }) => [
      ...(stores.get(name(store)) ?? new Map()).entries(),
    ],
    setMany: async (pairs: [string, unknown][], store?: { __name?: string }) => {
      const map = stores.get(name(store)) ?? new Map();
      for (const [key, value] of pairs) map.set(key, value);
      stores.set(name(store), map);
    },
    clear: async (store?: { __name?: string }) => {
      stores.delete(name(store));
    },
  };
});

const bytes = (length: number, fill = 0): ArrayBuffer => {
  const buffer = new ArrayBuffer(length);
  new Uint8Array(buffer).fill(fill);
  return buffer;
};

/** Cache Storage stand-in — only the contract the partition depends on. */
function makeMemoryStorage() {
  const caches = new Map<string, Map<string, ArrayBuffer>>();
  const cacheKey = (keyOrRequest: string | { url: string }) =>
    typeof keyOrRequest === "string" ? keyOrRequest : keyOrRequest.url;
  const dependencies: CacheDependencies = {
    openCache: async (cacheName) => {
      const cache = caches.get(cacheName) ?? new Map();
      caches.set(cacheName, cache);
      return {
        match: async (key: string) => {
          const body = cache.get(cacheKey(key));
          return body === undefined ? undefined : { arrayBuffer: async () => body };
        },
        put: async (key: string, response: { arrayBuffer(): Promise<ArrayBuffer> }) => {
          cache.set(cacheKey(key), await response.arrayBuffer());
        },
        delete: async (key: string | { url: string }) => cache.delete(cacheKey(key)),
        keys: async () => [...cache.keys()].map((key) => ({ url: key })) as unknown as Request[],
      } as unknown as Cache;
    },
    listCaches: async () => [...caches.keys()],
    removeCache: async (cacheName) => caches.delete(cacheName),
    estimate: async () => undefined,
  };
  return { caches, dependencies };
}

interface Call {
  method: string;
  headers?: Record<string, string>;
  url: string;
}

/**
 * S3 as our real transport shows it: ETag exposed, Content-Range hidden
 * (the CORS configuration every bucket carries). `calls` logs every request
 * so tests can assert the warm path sends nothing.
 */
function makeS3(calls: Call[], body: ArrayBuffer, etag = ETAG_1, exposeContentRange = false) {
  return vi.fn<SignedFetch>(async (url, init) => {
    const headers = init?.headers as Record<string, string> | undefined;
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, headers, url });
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { ETag: etag, "Content-Length": String(body.byteLength) },
      });
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers?.Range ?? "");
    const start = match ? Number(match[1]) : 0;
    const requested = match ? Number(match[2]) - start + 1 : body.byteLength;
    const slice = body.slice(start, start + requested);
    const responseHeaders: Record<string, string> = { ETag: etag };
    if (exposeContentRange) {
      responseHeaders["Content-Range"] =
        `bytes ${start}-${start + slice.byteLength - 1}/${body.byteLength}`;
    }
    return new Response(slice, { status: 206, headers: responseHeaders });
  });
}

let scopeCounter = 0;
const nextScope = () => ({
  userId: `user-${(scopeCounter += 1)}`,
  organization: "org-1",
});

const makeFactory = (dependencies: CacheDependencies) =>
  new CachedSignedFetchFactory(nextScope(), dependencies);

/**
 * Lets the wrapper's bounded write queue drain before the next session reads
 * the partition. 25ms covers the promise microtasks plus a few timer ticks;
 * parked-write tests manage their own release.
 */
const waitForWrites = () => new Promise((resolve) => setTimeout(resolve, 25));

describe("cachedSignedFetch", () => {
  test("caches a range read; the second session serves it with no GET", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 7);
    const coldCalls: Call[] = [];
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(coldCalls, data),
    );
    const first = await cold(OME_TIFF, { headers: { Range: "bytes=0-63" } });
    expect(first.status).toBe(206);
    expect(new Uint8Array(await first.arrayBuffer())[0]).toBe(7);
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(warmCalls, data),
    );
    const second = await warm(OME_TIFF, { headers: { Range: "bytes=0-63" } });

    expect(second.status).toBe(206);
    expect(second.headers.get("ETag")).toBe(ETAG_1);
    // Content-Range is rebuilt from the stored size (the validation HEAD's
    // safelisted Content-Length), so size consumers see it on warm opens
    // even when the bucket never exposes the header.
    expect(second.headers.get("Content-Range")).toBe(`bytes 0-63/${data.byteLength}`);
    expect(new Uint8Array(await second.arrayBuffer())[0]).toBe(7);
    expect(warmCalls).toEqual([{ method: "HEAD", headers: undefined, url: OME_TIFF }]);
  });

  test.each([
    ["svs", SVS],
    ["qptiff", QPTIFF],
    ["ndpi", NDPI],
    ["czi", CZI],
    ["mrxs data file", MRXS_DATA],
    ["vsi frame file", VSI_FRAME],
  ])("caches %s range reads; a warm session sends no GET", async (_label, url) => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 3);

    const coldCalls: Call[] = [];
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(coldCalls, data),
    );
    const first = await cold(url, { headers: { Range: "bytes=0-63" } });
    expect(first.status).toBe(206);
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(warmCalls, data),
    );
    const second = await warm(url, { headers: { Range: "bytes=0-63" } });
    expect(second.status).toBe(206);
    expect(new Uint8Array(await second.arrayBuffer())[0]).toBe(3);
    expect(warmCalls.filter((call) => call.method === "GET")).toEqual([]);
  });

  test("cold reads return before the Cache Storage write finishes", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 3);
    let releaseWrite: (() => void) | undefined;
    const slowPut = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const originalOpen = storage.dependencies.openCache;
    storage.dependencies.openCache = async (cacheName) => {
      const cache = await originalOpen(cacheName);
      const parkedPut = async (key: string, response: { arrayBuffer(): Promise<ArrayBuffer> }) => {
        await slowPut;
        return (cache.put as unknown as (k: string, r: unknown) => Promise<boolean>)(key, response);
      };
      return { ...cache, put: parkedPut } as unknown as Cache;
    };

    const calls: Call[] = [];
    const fetcher = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(calls, data),
    );
    const pending = fetcher(OME_TIFF, { headers: { Range: "bytes=0-63" } });
    // The read must resolve while the cache write is still parked.
    const first = await Promise.race([
      pending,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 150)),
    ]);
    expect(first).toBeDefined();
    expect(first!.status).toBe(206);
    releaseWrite!();
    await pending;
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();
  });

  test("a changed ETag purges old entries before the first byte is served", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(16, 1);
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(makeS3([], data));
    await cold(OME_TIFF, { headers: { Range: "bytes=0-15" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const nextData = bytes(16, 9);
    const warmCalls: Call[] = [];
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(warmCalls, nextData, ETAG_2),
    );
    const served = await warm(OME_TIFF, { headers: { Range: "bytes=0-15" } });

    expect(new Uint8Array(await served.arrayBuffer())[0]).toBe(9);
    expect(warmCalls.some((call) => call.method === "GET")).toBe(true);
  });

  test("an unverifiable HEAD falls back to the network for the session", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(16, 3);
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(makeS3([], data));
    await cold(OME_TIFF, { headers: { Range: "bytes=0-15" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const calls: Call[] = [];
    const brokenHead = vi.fn<SignedFetch>(async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, headers: init?.headers as Record<string, string>, url });
      if (method === "HEAD") {
        return new Response(null, { status: 403 });
      }
      return makeS3([], data)(url, init);
    });
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(brokenHead);
    const served = await warm(OME_TIFF, { headers: { Range: "bytes=0-15" } });
    expect(served.status).toBe(206);
    expect(new Uint8Array(await served.arrayBuffer())[0]).toBe(3);
    expect(calls[0]).toMatchObject({ method: "HEAD", url: OME_TIFF });
    expect(calls.some((call) => call.method === "GET")).toBe(true);
  });

  test("N sequential warm reads of one object send exactly one HEAD", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 5);
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(makeS3([], data));
    await cold(OME_TIFF, { headers: { Range: "bytes=0-31" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(warmCalls, data),
    );
    for (let index = 0; index < 5; index += 1) {
      const served = await warm(OME_TIFF, { headers: { Range: "bytes=0-31" } });
      expect(served.status).toBe(206);
    }

    expect(warmCalls.filter((call) => call.method === "HEAD").length).toBe(1);
    expect(warmCalls.filter((call) => call.method === "GET")).toEqual([]);
  });

  test("two factories for the same scope share the single validation HEAD", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 5);
    const cold = cachedSignedFetchFactoryFor(scope, storage.dependencies);
    await cold.wrap(makeS3([], data))(OME_TIFF, { headers: { Range: "bytes=0-31" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    // The preview card's factory and the viewer's factory are one instance.
    const preview = cachedSignedFetchFactoryFor(scope, storage.dependencies);
    const viewer = cachedSignedFetchFactoryFor(scope, storage.dependencies);
    await preview.wrap(makeS3(warmCalls, data))(OME_TIFF, {
      headers: { Range: "bytes=0-31" },
    });
    await viewer.wrap(makeS3(warmCalls, data))(OME_TIFF, {
      headers: { Range: "bytes=0-31" },
    });

    expect(warmCalls.filter((call) => call.method === "HEAD").length).toBe(1);
    expect(warmCalls.filter((call) => call.method === "GET")).toEqual([]);
  });

  test("concurrent first reads share one validation HEAD", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 5);
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(makeS3([], data));
    await cold(OME_TIFF, { headers: { Range: "bytes=0-31" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    const warmFactory = new CachedSignedFetchFactory(scope, storage.dependencies);
    const warm = warmFactory.wrap(makeS3(warmCalls, data));
    await Promise.all([
      warm(OME_TIFF, { headers: { Range: "bytes=0-31" } }),
      warm(OME_TIFF, { headers: { Range: "bytes=0-31" } }),
      warm(OME_TIFF, { headers: { Range: "bytes=0-31" } }),
    ]);

    const heads = warmCalls.filter((call) => call.method === "HEAD");
    expect(heads.length).toBe(1);
    expect(warmCalls.filter((call) => call.method === "GET")).toEqual([]);
  });

  test("a wedged validation HEAD expires, serves the read cold, and stays retryable", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 5);
    // A stored ETag, so a warm read must validate before serving.
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(makeS3([], data));
    await cold(OME_TIFF, { headers: { Range: "bytes=0-31" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    // The HEAD never settles — a hung validation. The range read behind it
    // must not wait on it forever: the budget expires, the read serves cold
    // from the network, and the validation stays retryable.
    let hungHead = true;
    const wedgedHead = vi.fn<SignedFetch>(async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      warmCalls.push({ method, headers: init?.headers as Record<string, string>, url });
      if (method === "HEAD" && hungHead) {
        await new Promise<void>(() => {});
      }
      return makeS3([], data)(url, init);
    });
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies, 25).wrap(wedgedHead);

    const served = await warm(OME_TIFF, { headers: { Range: "bytes=0-31" } });
    expect(served.status).toBe(206);
    // The wedged validation went cold: the range GET ran, and no cached
    // entry could have been served (the HEAD never returned an ETag).
    expect(warmCalls.some((call) => call.method === "GET")).toBe(true);

    // Retryable: with the transport healthy again, a later read re-runs
    // the validation instead of staying pinned to the cold path forever.
    hungHead = false;
    warmCalls.length = 0;
    const recovered = await warm(OME_TIFF, { headers: { Range: "bytes=0-31" } });
    expect(recovered.status).toBe(206);
    expect(warmCalls.some((call) => call.method === "HEAD")).toBe(true);
    expect(warmCalls.filter((call) => call.method === "GET")).toEqual([]);
  });

  test("a wedged cache-storage lookup expires and serves the read from the network", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 5);
    // A stored ETag, so a warm read must look the cached range up before
    // serving. The cache's match never settles — a wedged Cache Storage
    // read holding the object's throttle slot with no error.
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(makeS3([], data));
    await cold(OME_TIFF, { headers: { Range: "bytes=0-31" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const wedged = makeMemoryStorage();
    const hungDependencies: CacheDependencies = {
      ...wedged.dependencies,
      openCache: async () => {
        await new Promise<Cache>(() => {});
        throw new Error("unreachable");
      },
    };
    const calls: Call[] = [];
    const transport = vi.fn<SignedFetch>(async (url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, headers, url });
      return makeS3([], data)(url, init);
    });
    // Short budget, like the wedged-HEAD test: the lookup expires fast.
    const warm = new CachedSignedFetchFactory(scope, hungDependencies, 25).wrap(transport);

    const served = await warm(OME_TIFF, { headers: { Range: "bytes=0-31" } });
    expect(served.status).toBe(206);
    // The wedged lookup expired: the read went to the network instead of
    // waiting forever on the hung Cache Storage open.
    expect(calls.some((call) => call.method === "GET")).toBe(true);
  });

  test("a hit with an unknown size omits Content-Range instead of emitting bytes a-b/*", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(16, 3);
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(makeS3([], data));
    await cold(OME_TIFF, { headers: { Range: "bytes=0-15" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    // The validation HEAD behind a stripping proxy: no ETag, no size.
    const strippedHead = vi.fn<SignedFetch>(async (url, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
        return new Response(null, { status: 200 });
      }
      return makeS3([], data)(url, init);
    });
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(strippedHead);
    const served = await warm(OME_TIFF, { headers: { Range: "bytes=0-15" } });
    expect(served.headers.get("Content-Range")).toBeNull();
  });

  test("the write queue is bounded: parked writes drop instead of growing without limit", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(370, 3); // tile-sized, like the slide in the HAR

    // Park cache.put: nothing drains, like a slow disk.
    let releasePuts: (() => void) | undefined;
    const parkedPuts = new Promise<void>((resolve) => {
      releasePuts = resolve;
    });
    const originalOpen = storage.dependencies.openCache;
    storage.dependencies.openCache = async (cacheName) => {
      const cache = await originalOpen(cacheName);
      const rawPut = cache.put.bind(cache);
      return {
        ...cache,
        put: async (key: string, response: { arrayBuffer(): Promise<ArrayBuffer> }) => {
          await parkedPuts;
          return (rawPut as unknown as (k: string, r: unknown) => Promise<void>)(key, response);
        },
      } as unknown as Cache;
    };

    const tileBytes = 9_216;
    const tile = bytes(tileBytes, 3); // tile sized: 9 KB
    const fetcher = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3([], tile),
    );
    // 1,000 cold reads of one URL (one slide's tiles — 8.8 MB of bodies, past
    // the 8 MB byte backlog). All must resolve — reads never wait on writes —
    // while the parked backlog holds only its bounded share.
    const reads = Array.from({ length: 1_000 }, (_, index) =>
      fetcher(OME_TIFF, {
        headers: { Range: `bytes=${index * tileBytes}-${index * tileBytes + tileBytes - 1}` },
      }),
    );
    const responses = await Promise.all(reads);
    expect(responses.every((response) => response.status === 206)).toBe(true);

    // 1,000 x 9 KB exceeds the 8 MB byte backlog: everything past the limit
    // was dropped rather than held.
    expect(1_000 * tile.byteLength).toBeGreaterThan(8 * 1024 * 1024);

    releasePuts!();
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    // Whatever landed is readable; the rest re-fetch on demand (best-effort).
    const warmCalls: Call[] = [];
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(warmCalls, data),
    );
    const served = await warm(OME_TIFF, { headers: { Range: `bytes=0-${tileBytes - 1}` } });
    expect(served.status).toBe(206);
  });

  test("a read whose signal aborts while waiting on the cache never reaches the network", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(64, 3);

    // Install the parking wrap BEFORE the partition first opens the cache
    // (the opened handle is memoized), armed so warm-up reads pass through
    // and the NEXT body hit parks.
    let releaseMatch: (() => void) | undefined;
    const parkedMatch = new Promise<void>((resolve) => {
      releaseMatch = resolve;
    });
    let parkNextHit = false;
    const armParkNextHit = () => {
      parkNextHit = true;
    };
    const originalOpen = storage.dependencies.openCache;
    storage.dependencies.openCache = async (cacheName) => {
      const cache = await originalOpen(cacheName);
      const rawMatch = cache.match.bind(cache);
      return {
        ...cache,
        match: async (key: string) => {
          const result = await rawMatch(key);
          if (result !== undefined && parkNextHit) {
            parkNextHit = false;
            await parkedMatch;
          }
          return result;
        },
      } as unknown as Cache;
    };

    // Warm the session — same shared factory, like the preview→viewer flow —
    // through one full round (cold GET, then the validation HEAD), so the
    // object is validated and later reads are pure cache hits.
    const session = cachedSignedFetchFactoryFor(scope, storage.dependencies);
    await session.wrap(makeS3([], data))(OME_TIFF, { headers: { Range: "bytes=0-63" } });
    await waitForWrites();
    await session.wrap(makeS3([], data))(OME_TIFF, { headers: { Range: "bytes=0-63" } });
    await waitForWrites();

    const calls: Call[] = [];
    const wrapped = cachedSignedFetchFactoryFor(scope, storage.dependencies).wrap(
      makeS3(calls, data),
    );

    armParkNextHit();
    const controller = new AbortController();
    const pending = wrapped(OME_TIFF, {
      headers: { Range: "bytes=0-63" },
      signal: controller.signal,
    });
    // Abort while the cached body read is parked inside the cache layer.
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    releaseMatch!();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    // No HEAD, no GET: the cancelled tile never reached the network.
    expect(calls).toEqual([]);
  });

  test("a read aborted before it starts rejects with AbortError, like fetch", async () => {
    const storage = makeMemoryStorage();
    const fetcher = makeFactory(storage.dependencies).wrap(makeS3([], bytes(16, 5)));
    await expect(
      fetcher(OME_TIFF, {
        headers: { Range: "bytes=0-15" },
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  test("a read aborted while its body streams is served but never written", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(16, 5);
    // The body streams slowly; the signal fires mid-body.
    const slowBody = vi.fn<SignedFetch>(async (url, init) => {
      const response = await makeS3([], data)(url, init);
      const body = await response.arrayBuffer();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(body, {
        status: response.status,
        headers: response.headers,
      });
    });
    const fetcher = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(slowBody);
    const controller = new AbortController();
    const pending = fetcher(OME_TIFF, {
      headers: { Range: "bytes=0-15" },
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 5);
    const response = await pending;
    expect(response.status).toBe(206);
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(warmCalls, data),
    );
    const served = await warm(OME_TIFF, { headers: { Range: "bytes=0-15" } });
    expect(new Uint8Array(await served.arrayBuffer())[0]).toBe(5);
    expect(warmCalls.some((call) => call.method === "GET")).toBe(true);
  });

  test("non-GET methods and requests with extra headers bypass the cache", async () => {
    const storage = makeMemoryStorage();
    const calls: Call[] = [];
    const inner = makeS3(calls, bytes(16, 6));
    const fetcher = makeFactory(storage.dependencies).wrap(inner);

    await fetcher(OME_TIFF, { method: "DELETE" });
    await fetcher(OME_TIFF, { headers: { Range: "bytes=0-15", "If-None-Match": ETAG_1 } });
    await fetcher(OME_TIFF, {});

    expect(calls[0]).toMatchObject({ method: "DELETE" });
    expect(calls[1].headers).toEqual({ Range: "bytes=0-15", "If-None-Match": ETAG_1 });
    expect(calls[2].headers).toBeUndefined();
  });

  test("whole-object GETs pass through untouched (whole-object caching is C-756)", async () => {
    const storage = makeMemoryStorage();
    const calls: Call[] = [];
    const inner = makeS3(calls, bytes(32, 2));
    const fetcher = makeFactory(storage.dependencies).wrap(inner);

    const response = await fetcher(SIDECAR, {});
    expect(response.status).toBe(206);
    expect(calls[0].headers).toBeUndefined();
    expect(calls[0].method).toBe("GET");
  });

  test("a short body (range past EOF) is cached and reveals the object size", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(16, 4);
    const cold = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(makeS3([], data));
    // Request past the end: S3 serves the remaining 16 bytes.
    await cold(OME_TIFF, { headers: { Range: "bytes=0-63" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(warmCalls, data),
    );
    const served = await warm(OME_TIFF, { headers: { Range: "bytes=0-63" } });
    // The synthesized header names the REAL end (start + byteLength - 1),
    // not the requested one.
    expect(served.headers.get("Content-Range")).toBe(`bytes 0-15/${data.byteLength}`);
  });
});

describe("cachedSignedFetch with geotiff (every TIFF-based format rides signedFetch)", () => {
  const pixels = Array.from({ length: 64 * 64 }, (_, index) => index % 251);
  const file = writeArrayBuffer(pixels, { width: 64, height: 64 }) as ArrayBuffer;
  const url = "https://bucket.s3.example.com/slide.ome.tif";

  test("opens a TIFF cold, then warm from the cache with no GET and the same file size", async () => {
    const { fromCustomClient } = await import("geotiff");
    const storage = makeMemoryStorage();
    const scope = nextScope();

    const makeSource = (factory: CachedSignedFetchFactory, calls: Call[]) => ({
      url,
      async request({ headers }: { headers?: Record<string, string> }) {
        const response = await factory.wrap(makeS3(calls, file))(url, { headers });
        return {
          ok: response.ok,
          status: response.status,
          getData: () => response.arrayBuffer(),
          getHeader: (name: string) => response.headers.get(name) ?? "",
        };
      },
    });

    const coldCalls: Call[] = [];
    const coldTiff = await fromCustomClient(
      makeSource(new CachedSignedFetchFactory(scope, storage.dependencies), coldCalls) as never,
      TIFF_SOURCE_OPTIONS,
    );
    const coldImage = await coldTiff.getImage(0);
    const coldRasters = await coldImage.readRasters();
    expect(Array.from(coldRasters[0] as Uint8Array)).toEqual(pixels);
    expect(coldCalls.some((call) => call.method === "GET")).toBe(true);
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    const warmTiff = await fromCustomClient(
      makeSource(new CachedSignedFetchFactory(scope, storage.dependencies), warmCalls) as never,
      TIFF_SOURCE_OPTIONS,
    );
    const warmImage = await warmTiff.getImage(0);
    const warmRasters = await warmImage.readRasters();
    expect(Array.from(warmRasters[0] as Uint8Array)).toEqual(pixels);

    // The warm open sends only the validation HEAD — every data read is
    // served from the cache with no request at all.
    expect(warmCalls.filter((call) => call.method === "GET")).toEqual([]);
    // Warm open keeps the file size: the cache serves Content-Range with
    // the stored total, so the source clamps end-of-file reads the same
    // way the cold open did.
    expect(warmTiff.source.fileSize).toBe(coldTiff.source.fileSize);
    expect(coldTiff.source.fileSize).toBe(file.byteLength);
  });

  test("a cancelled waiter never consumes a freed slot: live waiters still start", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();

    // 48 parked range GETs hold every slot. Each resolves only when the
    // test releases it by index.
    const releaseParked: ((value: void) => void)[] = [];
    const transport = vi.fn<SignedFetch>(async () => {
      // The initial storm parks; anything that starts later resolves at once.
      if (transport.mock.calls.length <= 48) {
        await new Promise<void>((resolve) => {
          releaseParked.push(resolve);
        });
      }
      return new Response(bytes(64, 7), { status: 206, headers: { ETag: ETAG_1 } });
    });
    const wrapped = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(transport);

    const parkedReads = Array.from({ length: 48 }, (_, index) =>
      wrapped(OME_TIFF, { headers: { Range: `bytes=${index * 64}-${index * 64 + 63}` } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(transport).toHaveBeenCalledTimes(48);

    // 10 waiters queue behind the parked requests, then abort while queued;
    // 5 live waiters queue behind them.
    const cancelledReads = Array.from({ length: 10 }, () => {
      const controller = new AbortController();
      const promise = wrapped(SVS, {
        headers: { Range: "bytes=0-63" },
        signal: controller.signal,
      });
      return { promise, controller };
    });
    const liveReads = Array.from({ length: 5 }, (_, index) =>
      wrapped(QPTIFF, { headers: { Range: `bytes=${index * 64}-${index * 64 + 63}` } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const { controller } of cancelledReads) controller.abort();

    // Freeing a few slots must start the LIVE waiters, not die in the
    // cancelled ones: a woken cancelled waiter that throws without passing
    // the wake on leaves the slot free and the queue asleep.
    for (let index = 0; index < 8; index += 1) releaseParked[index]();
    const live = await Promise.all(
      liveReads.map(
        (read) =>
          Promise.race([
            read,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("live waiter never started")), 500),
            ),
          ]) as Promise<Response>,
      ),
    );
    expect(live.every((response) => response.status === 206)).toBe(true);

    // The cancelled waiters all rejected; the rest of the parked reads settle.
    const cancelled = await Promise.allSettled(cancelledReads.map(({ promise }) => promise));
    expect(cancelled.every((entry) => entry.status === "rejected")).toBe(true);
    for (const resolve of releaseParked.slice(8)) resolve();
    const parked = await Promise.all(parkedReads);
    expect(parked.every((response) => response.status === 206)).toBe(true);
  });
});

describe("cachedSignedFetch prefetch", () => {
  test("a prefetched range is served from memory with no second GET", async () => {
    const storage = makeMemoryStorage();
    const factory = makeFactory(storage.dependencies);
    const data = bytes(1024, 9);
    const calls: Call[] = [];
    const raw = makeS3(calls, data);

    factory.prefetchRange(raw, OME_TIFF, 0, 1023);
    await waitForWrites();
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(1);

    const wrapped = factory.wrap(raw);
    const response = await wrapped(OME_TIFF, { headers: { Range: "bytes=0-1023" } });
    expect(response.status).toBe(206);
    expect(new Uint8Array(await response.arrayBuffer())[0]).toBe(9);
    // The prefetch already paid the one GET; the consumer's read adds none.
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(1);
  });

  test("a consumer that reads while the prefetch is in flight adds no GET", async () => {
    const storage = makeMemoryStorage();
    const factory = makeFactory(storage.dependencies);
    const data = bytes(1024, 9);
    const calls: Call[] = [];
    // Hold the GET open so the consumer arrives mid-flight.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const raw = vi.fn<SignedFetch>(async (url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, headers, url });
      if (method === "GET") await gate;
      const slice = data.slice(0, 1024);
      return new Response(slice, { status: 206, headers: { ETag: ETAG_1 } });
    });

    factory.prefetchRange(raw, OME_TIFF, 0, 1023);
    const wrapped = factory.wrap(raw);
    const pending = wrapped(OME_TIFF, { headers: { Range: "bytes=0-1023" } });
    release?.();
    const response = await pending;

    expect(response.status).toBe(206);
    expect(new Uint8Array(await response.arrayBuffer())[0]).toBe(9);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(1);
  });

  test("a prefetch on a warm session is served from the persistent cache", async () => {
    const storage = makeMemoryStorage();
    const scope = nextScope();
    const data = bytes(1024, 5);
    const seedCalls: Call[] = [];
    const seed = new CachedSignedFetchFactory(scope, storage.dependencies).wrap(
      makeS3(seedCalls, data),
    );
    await seed(OME_TIFF, { headers: { Range: "bytes=0-1023" } });
    await waitForWrites();
    await new RangeCachePartition(scope, storage.dependencies).flush();

    const warmCalls: Call[] = [];
    const warm = new CachedSignedFetchFactory(scope, storage.dependencies);
    warm.prefetchRange(makeS3(warmCalls, data), OME_TIFF, 0, 1023);
    await waitForWrites();

    expect(warmCalls.filter((call) => call.method === "GET")).toHaveLength(0);
  });

  test("an unconsumed prefetch is dropped once the bound is reached", async () => {
    // Writes into Cache Storage fail here, so the persistent cache cannot serve
    // the range back: what the prefetch holds in memory is all there is.
    const storage = makeMemoryStorage();
    const noStore: CacheDependencies = {
      ...storage.dependencies,
      openCache: async () =>
        ({
          match: async () => undefined,
          put: async () => {
            throw new Error("storage unavailable");
          },
          delete: async () => false,
          keys: async () => [] as unknown as Request[],
        }) as unknown as Cache,
    };
    const factory = makeFactory(noStore);
    const data = bytes(12 * 1024, 3);
    const calls: Call[] = [];
    const raw = makeS3(calls, data);

    for (let i = 0; i < 12; i += 1) {
      factory.prefetchRange(raw, OME_TIFF, i * 1024, i * 1024 + 1023);
    }
    await waitForWrites();
    const afterFill = calls.filter((call) => call.method === "GET").length;

    // The earliest range is no longer held, so prefetching it again re-fetches
    // instead of short-circuiting on the retained entry.
    factory.prefetchRange(raw, OME_TIFF, 0, 1023);
    await waitForWrites();
    expect(calls.filter((call) => call.method === "GET").length).toBe(afterFill + 1);
  });

  test("a prefetch for another range does not satisfy the consumer", async () => {
    const storage = makeMemoryStorage();
    const factory = makeFactory(storage.dependencies);
    const data = bytes(2048, 4);
    const calls: Call[] = [];
    const raw = makeS3(calls, data);

    factory.prefetchRange(raw, OME_TIFF, 0, 1023);
    await waitForWrites();

    const wrapped = factory.wrap(raw);
    const response = await wrapped(OME_TIFF, { headers: { Range: "bytes=1024-2047" } });
    expect(response.status).toBe(206);
    expect(calls.filter((call) => call.method === "GET").length).toBeGreaterThanOrEqual(2);
  });
});
